// Compiles one function's MIR, with its generic arguments filled in, to wasm.
//
// logic/semantics/denotation/src in the Rattle repo says what each statement means. A fault there
// is undefined behavior, so here it can do anything.
//
// An integer of 32 bits or fewer is an i32, extended by its own sign. `usize` and pointers are
// i64, since Rattle resolves their size to 64 bits before it writes MIR.

import { Emitter, further, shapeOf, type Address, type Kept, type Part, type Value } from "./emit.ts";
import { TABLE, type Linker } from "./link.ts";
import type { Fn, Node, Place, Ty } from "./mir.ts";
import { ASSIGNS, splitVariables } from "./split.ts";
import { OtherTable, Unsupported, unsupported, type Concrete, type Env } from "./types.ts";
import { hasVectorOp, STACK_LIMIT, STACK_TOP, THREAD_LOCALS, type AtomicOp, type FunctionType, type Op, type ValType } from "./wasm.ts";

type Number_ =
  | { kind: "int"; width: number; signed: boolean; val: "i32" | "i64" }
  | { kind: "float"; val: "f32" | "f64" };


function numberOf(ty: Concrete): Number_ {
  const int = (width: number, signed: boolean): Number_ => ({ kind: "int", width, signed, val: width > 32 ? "i64" : "i32" });
  if (ty.k !== "scalar") return unsupported(`arithmetic on ${ty.k} types`);
  switch (ty.scalar) {
    case "Bool": return int(1, false);
    case "Usize": case "RawPointer": case "NonNull": return int(64, false);
    case "Isize": return int(64, true);
    case "F32": case "F32?": return { kind: "float", val: "f32" };
    case "F64": case "F64?": return { kind: "float", val: "f64" };
    case "Unit": return unsupported("arithmetic on ()");
  }
  return int(Number(ty.scalar.slice(1)), ty.scalar[0] === "I");
}

/** Whether a local appears anywhere in this part of the MIR. */
function mentions(node: any, local: number): boolean {
  if (Array.isArray(node)) return node.some((it) => mentions(it, local));
  if (!node || typeof node !== "object") return false;
  if (node.k === "Copy") return node[0] === local;
  return Object.values(node).some((it) => typeof it === "object" && mentions(it, local));
}

/** An operation on integers that are known, or on one that settles it alone. */
function foldBinary(op: Node, type: { width: number; signed: boolean }, a: bigint | null, b: bigint | null): bigint | null {
  if (op.k === "BitAnd" && (a === 0n || b === 0n)) return 0n;
  if (type.width === 1 && op.k === "BitOr" && (a === 1n || b === 1n)) return 1n;
  if (a === null || b === null) return null;
  const signed = (it: bigint) => (type.signed ? BigInt.asIntN(type.width, it) : it);
  const [x, y] = [signed(a), signed(b)];
  const is = (test: boolean) => (test ? 1n : 0n);
  switch (op.k) {
    case "Eq": return is(x === y);
    case "Ne": return is(x !== y);
    case "Lt": return is(x < y);
    case "Le": return is(x <= y);
    case "Gt": return is(x > y);
    case "Ge": return is(x >= y);
    case "BitAnd": return a & b;
    case "BitOr": return a | b;
    case "BitXor": return a ^ b;
  }
  if (op[0] === "Saturating") return null;
  switch (op.k) {
    case "Add": return BigInt.asUintN(type.width, x + y);
    case "Sub": return BigInt.asUintN(type.width, x - y);
    case "Mul": return BigInt.asUintN(type.width, x * y);
  }
  return null;
}

/** The locals that this part of the MIR reads or assigns. */
function mentioned(node: any, all = new Set<number>()): Set<number> {
  if (Array.isArray(node)) node.forEach((it) => mentioned(it, all));
  else if (node && typeof node === "object") {
    if (node.k === "Copy" || ASSIGNS.has(node.k)) all.add(node[0]);
    Object.values(node).forEach((it) => typeof it === "object" && mentioned(it, all));
  }
  return all;
}

const MOST_STATEMENTS = 8, MOST_IN_LOOP = 60, MOST_NESTED = 10, MOST_INLINED = 3000, MOST_ROOM = 128, MOST_DROPPED = 400_000;
const sizes = new WeakMap<Fn, number>();
/** What usually takes no code, since a variable can stand for it. */
const FREE = new Set(["Operand", "ChooseBits", "RoundingCast", "AddressOf", "Extract", "Construct", "VariantOf", "SizeOf", "AlignOf", "ConstValue", "IsSame", "StaticPointer"]);
/** How many statements of a function take code, or `Infinity` if its body can't be put in place of a call. */
function sizeOf(fn: Fn): number {
  const count = (body: Node[]): number => body.reduce((sum, s) => {
    switch (s.k) {
      case "WithWitness": case "Label": return Infinity;
      case "Loop": return sum + 1 + count(s[0]);
      case "Block": return sum + count(s[0]);
      case "WithStorage": return sum + count(s[2]);
      case "Assign": return sum + (FREE.has(s[1].k) ? 0 : 1);
      case "ReadConstant": return sum;
      case "Cond": return sum + 1 + count(s[1]) + count(s[2]);
      case "Switch": return sum + 1 + s[1].reduce((n: number, it: any) => n + count(it.body), count(s[2]));
    }
    return sum + 1;
  }, 0);
  let size = sizes.get(fn);
  if (size === undefined) sizes.set(fn, (size = fn.entry.k === "Start" ? count(fn.body) : Infinity));
  return size;
}

/** Something needs the address of a variable that was kept in locals. */
class NeedsAddress extends Error {
  of: Kept;
  constructor(of: Kept) {
    super("a variable's address is needed");
    this.of = of;
  }
}

const returns = new WeakMap<Fn, number>();
/** How many `Return`s a function has. */
function returnsOf(fn: Fn): number {
  const count = (node: any): number => {
    if (Array.isArray(node)) return node.reduce((sum, it) => sum + count(it), 0);
    if (!node || typeof node !== "object") return 0;
    return node.k === "Return" ? 1 : Object.values(node).reduce((sum: number, it) => sum + count(it), 0);
  };
  let found = returns.get(fn);
  if (found === undefined) returns.set(fn, (found = count(fn.body)));
  return found;
}

/** Whether a function only leaves at its very end, so that nothing has to jump there. */
function isStraight(fn: Fn): boolean {
  const last = (body: Node[]): boolean => {
    const s = body.at(-1);
    return s?.k === "Return" || s?.k === "WithStorage" && last(s[2]);
  };
  return returnsOf(fn) === 1 && last(fn.body);
}

/** Pushes one of the `v128`s that a vector takes. */
type PushPart = (part: number) => void;
const shapeFor = (type: Number_, size: number) => `${type.kind === "float" ? "f" : "i"}${8 * size}x${16 / size}`;

type Home = { locals: number[] } | { address: Address };
/** A function whose body stands in place of a call. */
type Inlined = {
  id: string;
  outer: Inlined | null;
  depth: number;
  /** How many wasm labels are around the block that a `Return` leaves. */
  labels: number;
  /** Where the result goes, or `null` while it may still be left where it is. */
  target: Home | null;
  fallback?: Home;
  isStraight: boolean;
  /** The result, if it stays where it is. */
  result?: Value;
  /** The number that every `Return` so far gives, or `null` if they differ or it isn't known. */
  gives?: bigint | null;
  slots: { at: Address; size: number; align: number }[];
};

export class FunctionCompiler extends Emitter {
  fn: Fn;
  env: Env;
  /** The types of the parameters and variables, with those of the tables that are open here. */
  private types: Ty[];
  private termCount: number;
  /** Whether this is in code for one of the witnesses that a table may hold. */
  private opened = false;
  /** Where a result waits while its operands are still in its place. */
  private scratch = new Map<Concrete, Address>();
  /** Where each `WithStorage` keeps its value. A coroutine has several copies of some. */
  private storage = new Map<Node, Map<Concrete, Address>>();
  private homes = new Map<number, Home>();
  private inlined: Inlined | null = null;
  private inlinedStatements = 0;
  /** How many loops are around this point, also those around a call that this stands in place of. */
  private loops = 0;
  /** Whether this point only leads to an abort. */
  private isCold = false;
  private spareSlots: Inlined["slots"] = [];
  /** The variables that something assigns, and those that more than one statement does. */
  private assigned = new Set<number>();
  private reassigned = new Set<number>();
  /**
   * What a variable that is assigned once stands for, if that takes no code: a constant, another such
   * variable, or parts of some. It is assigned before each use, so all of these are still the same there.
   */
  private standsFor = new Map<number, Value>();
  /** The variables that turned out to need an address, by the calls and the statement that they are in. */
  private inMemoryOnly = new Set<string>();
  /** How many bytes of code were dropped to find those. A huge function stops trying at some point. */
  private dropped = 0;
  /** The calls that led here, of those that a body stands in place of. */
  private path = "";
  private numbers = new Map<Node | Node[], number>();
  /** In code that is copied for each witness, only the variables from here on belong to one copy. */
  private ownFrom = 0;
  private outPointer = -1;
  /** The wasm labels around this point. `Exit` counts only those of MIR's blocks and loops. */
  private labels: boolean[] = [];
  private frameSize = 0;
  private frameAlign = 16;
  private frame = -1;
  private oldTop = -1;
  /** While a vector operation runs a scalar one, the lane that vectors stand for. */
  private lane: { index: number; count: number } | null = null;

  constructor(link: Linker, fn: Fn, args: Concrete[]) {
    super(link);
    splitVariables(fn);
    this.fn = fn;
    this.env = link.program.env(fn.generics.terms, args);
    this.types = [...fn.parameters, ...fn.variables];
    this.termCount = fn.generics.parameterCount + fn.generics.terms.length;
  }
  concrete(ty: Ty): Concrete {
    return this.program.concrete(ty, this.env);
  }
  typeOf(local: number): Concrete {
    return this.concrete(this.types[local]);
  }

  compile() {
    const { fn, code, program } = this;
    const result = this.concrete(fn.result);
    this.parameterCount = this.link.signature(fn, this.args()).parameters.length;
    let next = program.flat(result) ? 0 : (this.outPointer = 0) + 1;
    this.findAssigned(fn.body);
    const copied: [number, Address][] = [];
    fn.parameters.forEach((ty, i) => {
      const flat = program.flat(this.concrete(ty));
      if (flat) return this.homes.set(i, { locals: flat.leaves.map(() => next++) });
      const local = next++;
      const address: Address = { push: () => code.get(local), offset: 0 };
      if (this.assigned.has(i)) copied.push([i, address]);
      else this.homes.set(i, { address });
    });
    for (const [i, from] of copied) this.copy(this.homeAddress(i), from, program.layout(this.typeOf(i)).size);

    this.body(fn.entry.k === "Start" ? fn.body : this.resumed());
    // A body always leaves by a `Return`, so this is never reached.
    code.op("unreachable");
    code.op("end");
    return { locals: this.extra, code: () => [...this.prologue(), ...code.finish()] };
  }
  private args(): Concrete[] {
    return Array.from({ length: this.fn.generics.parameterCount }, (_, i) => this.env.get(i));
  }

  private findAssigned(body: Node[]) {
    for (const s of body) {
      if (ASSIGNS.has(s.k)) {
        if (this.assigned.has(s[0]) || s[0] < this.fn.parameters.length) this.reassigned.add(s[0]);
        this.assigned.add(s[0]);
      }
      if (s.k === "WithStorage") this.findAssigned(s[2]);
      else if (s.k === "Cond") [s[1], s[2]].forEach((it) => this.findAssigned(it));
      else if (s.k === "Switch") [...s[1].map((it: any) => it.body), s[2]].forEach((it) => this.findAssigned(it));
      else if (s.k === "Block" || s.k === "Loop") this.findAssigned(s[0]);
      else if (s.k === "WithWitness") this.findAssigned(s[4]);
    }
  }

  // ---- The frame: the function's part of the stack in memory

  private slot(size: number, align: number): Address {
    if (!this.inlined) return this.newSlot(size, align);
    // A caller that is deep in a recursion shouldn't hold this too, so it stays a call.
    if (size > MOST_ROOM) unsupported("too much room to be inlined");
    const spare = this.spareSlots.findIndex((it) => it.size >= size && it.align >= align && it.size <= 4 * size + 64);
    const slot = spare < 0 ? { at: this.newSlot(size, align), size, align } : this.spareSlots.splice(spare, 1)[0];
    this.inlined.slots.push(slot);
    return slot.at;
  }
  private newSlot(size: number, align: number): Address {
    if (this.frame < 0) {
      this.frame = this.newLocal("i32");
      this.oldTop = this.newLocal("i32");
    }
    const offset = Math.ceil(this.frameSize / align) * align;
    this.frameSize = offset + size;
    this.frameAlign = Math.max(this.frameAlign, align);
    return { push: () => this.code.get(this.frame), offset };
  }
  private slotFor(ty: Concrete): Address {
    const { size, align } = this.program.layout(ty);
    return this.slot(size, align);
  }
  private prologue(): number[] {
    if (this.frame < 0) return [];
    const at = new Emitter(this.link);
    const { stackOverflow } = this.link;
    if (stackOverflow) {
      at.code.global("get", STACK_TOP);
      at.code.global("get", STACK_LIMIT);
      at.code.op("i32.sub");
      at.i32(this.frameSize + this.frameAlign);
      at.code.op("i32.lt_u");
      at.if(() => {
        at.i32(1);
        at.code.call(stackOverflow);
        at.code.op("unreachable");
      });
    }
    at.code.global("get", STACK_TOP);
    at.code.tee(this.oldTop);
    at.i32(this.frameSize);
    at.code.op("i32.sub");
    at.i32(-this.frameAlign);
    at.code.op("i32.and");
    at.code.tee(this.frame);
    at.code.global("set", STACK_TOP);
    return at.code.finish();
  }

  // ---- Locals and operands

  private home(local: number): { locals: number[] } | { address: Address } {
    let home = this.homes.get(local);
    if (!home) {
      const ty = this.typeOf(local);
      const flat = this.program.flat(ty);
      home = flat ? { locals: flat.leaves.map((it) => this.newLocal(it)) } : { address: this.slotFor(ty) };
      this.homes.set(local, home);
    }
    return home;
  }
  private homeAddress(local: number): Address {
    return (this.home(local) as { address: Address }).address;
  }
  private setHome(local: number) {
    this.setAll((this.home(local) as { locals: number[] }).locals);
  }

  value(o: Node): Value {
    if (o.k === "Copy") {
      const ty = this.typeOf(o[0]);
      const known = this.standsFor.get(o[0]);
      const home = known ? null : this.home(o[0]);
      const whole = !home ? known! : "locals" in home ? this.inLocals(ty, this.program.flat(ty)!, home.locals) : this.inMemory(ty, home.address);
      return this.lane && ty.k === "simd" && ty.count === this.lane.count ? this.fieldOf(whole, 0, this.lane.index) : whole;
    }
    const ty = this.concrete(o[0]);
    const flat = this.program.flat(ty);
    // The only constant of a type that isn't a scalar is an uninitialized one.
    if (!flat) return { ty, flat, push: () => {}, pushAll: () => {}, address: this.slotFor(ty) };
    return this.constant(ty, o[1]);
  }
  private constant(ty: Concrete, all: bigint): Value {
    const flat = this.program.flat(ty)!;
    const bits = (i: number) => BigInt.asUintN(64, all >> BigInt(64 * i));
    const push = (i: number) => {
      let own = bits(i);
      if (flat.leaves[i] === "i32") {
        const type = ty.k === "scalar" ? numberOf(ty) : null;
        if (type?.kind === "int" && type.signed) own = BigInt.asIntN(type.width, own);
      }
      this.code.constant(flat.leaves[i], own);
    };
    return { ty, flat, push, pushAll: () => flat.leaves.forEach((_, i) => push(i)), address: null, bits };
  }
  /** An integer of up to 64 bits that is known here, without its sign. */
  private known(value: Value): bigint | null {
    if (value.ty.k !== "scalar" || value.flat?.leaves.length !== 1) return null;
    const type = numberOf(value.ty);
    const bits = type.kind === "int" ? value.bits?.(0) : undefined;
    return bits === undefined ? null : BigInt.asUintN(type.kind === "int" ? type.width : 64, bits);
  }
  /** Whether what this operand says stays true for as long as anything may use it. */
  private isSteady(o: Node): boolean {
    return o.k !== "Copy" || !this.reassigned.has(o[0]);
  }
  /** What an expression gives, if that takes no code. */
  private withoutCode(v: Node, ty: Concrete): Value | null {
    const steady = (o: Node): Value | null => {
      if (!this.isSteady(o)) return null;
      const value = this.value(o);
      return value.flat && value.address ? null : value;
    };
    const word = (n: number | bigint) => this.constant(ty, BigInt(n));
    const renamed = (value: Value | null) => value && { ...value, ty };
    switch (v.k) {
      case "Operand": return steady(v[0]);
      case "Extract": {
        const from = steady(v[0]);
        const field = from && this.fieldOf(from, v[1], v[2]);
        return field && !(field.flat && field.address) ? field : null;
      }
      case "Construct": {
        const flat = this.program.flat(ty);
        if (!flat || flat.leaves.length === 0) return null;
        const from: [Value, number][] = [];
        for (const [i, o] of (v[2] as Node[]).entries()) {
          const value = steady(o);
          if (!value?.flat) return null;
          (flat.fields[v[1]][i] ?? []).forEach((leaf, n) => (from[leaf] = [value, n]));
        }
        const hasTag = this.program.variantCount(ty) > 1;
        const push = (leaf: number) => {
          if (hasTag && !leaf) this.i32(v[1]);
          else if (from[leaf]) from[leaf][0].push(from[leaf][1]);
          else this.code.constant(flat.leaves[leaf], 0n);
        };
        const bits = (leaf: number) => (hasTag && !leaf ? BigInt(v[1]) : from[leaf] ? from[leaf][0].bits?.(from[leaf][1]) : 0n);
        const points = (leaf: number) => from[leaf]?.[0].points?.(from[leaf][1]);
        return { ty, flat, push, pushAll: () => flat.leaves.forEach((_, i) => push(i)), address: null, bits, points };
      }
      case "VariantOf": {
        const from = steady(v[0]);
        if (!from) return null;
        if (this.program.variantCount(from.ty) <= 1) return word(0);
        const tag = from.flat ? from.bits?.(0) : undefined;
        return tag === undefined ? null : word(tag);
      }
      // A NaN's bits, and whether there may be one, mean nothing in wasm.
      case "ChooseBits": return renamed(steady(v[1]));
      case "RoundingCast": {
        const from = numberOf(this.concrete(v[1])), to = numberOf(this.concrete(v[2]));
        return from.kind === "float" && to.kind === "float" && from.val === to.val ? renamed(steady(v[3])) : null;
      }
      case "AddressOf": {
        const part = this.part(v[0]);
        return part && this.pointer(ty, part);
      }
      case "SizeOf": return word(this.program.layout(this.concrete(v[0])).size);
      case "AlignOf": return word(this.program.layout(this.concrete(v[0])).align);
      case "SizeFrom": case "AlignFrom":
        return v[0].k === "Known" ? word(this.program.layout(this.env.get(v[0][0]))[v.k === "SizeFrom" ? "size" : "align"]) : null;
      case "ConstValue": return word(this.env.get(v[0]).value);
      case "IsSame": return v[0].k === "Known" && v[1].k === "Known" ? word(this.env.get(v[0][0]) === this.env.get(v[1][0]) ? 1 : 0) : null;
      case "Unary": {
        const a = v[0].k === "Not" ? this.known(this.value(v[2])) : null;
        const type = a === null ? null : numberOf(this.concrete(v[1]));
        return type?.kind === "int" ? word(BigInt.asUintN(type.width, ~a!)) : null;
      }
      case "Binary": {
        const type = numberOf(this.concrete(v[1]));
        if (type.kind !== "int" || type.width > 64) return null;
        const a = this.known(this.value(v[2])), b = this.known(this.value(v[3]));
        const found = foldBinary(v[0], type, a, b);
        return found === null ? null : word(found);
      }
      case "Cast": case "TruncatingCast": {
        const from = numberOf(this.concrete(v[0])), to = numberOf(this.concrete(v[1]));
        if (from.kind !== "int" || to.kind !== "int" || from.width > 64 || to.width > 64) return null;
        const a = this.known(this.value(v[2]));
        return a === null ? null : word(BigInt.asUintN(to.width, from.signed ? BigInt.asIntN(from.width, a) : a));
      }
    }
    return null;
  }
  operand(o: Node) {
    const value = this.value(o);
    if (value.flat) value.pushAll();
    else this.pushAddress(value.address!);
  }
  /** Pushes a pointer or a word as an i32. */
  private word(o: Node) {
    if (o.k !== "Copy") return this.i32(Number(BigInt.asIntN(32, o[1])));
    this.operand(o);
    if (this.value(o).flat!.leaves[0] === "i64") this.code.op("i32.wrap_i64");
  }

  // ---- Variables that have an address in MIR, and are kept in locals

  private pointer(ty: Concrete, part: Part): Value {
    const push = () => {
      throw new NeedsAddress(part.of);
    };
    return { ty, flat: this.program.flat(ty), push, pushAll: push, address: null, points: (leaf) => (leaf ? undefined : part) };
  }
  /** Which part of such a variable a place is, or `null` if it is in memory. */
  private part(p: Place): Part | null {
    if (p.pointer.k !== "Copy") return null;
    let at = this.standsFor.get(p.pointer[0])?.points?.(0);
    if (!at) return null;
    const { program } = this;
    const fail = (): never => {
      throw new NeedsAddress(at!.of);
    };
    const field = (from: Part, variant: number, index: number): Part => {
      const leaves = program.flat(from.ty)!.fields[variant]?.[index] ?? fail();
      const part: Part = { of: from.of, ty: program.field(from.ty, variant, index).ty, locals: leaves.map((it) => from.locals[it]) };
      if (from.ty.k === "array") part.within = { array: from, index };
      return part;
    };
    /** The same place as another type: a first field, or a struct of only this. */
    const as = (from: Part, ty: Concrete): Part => {
      for (let it = from; ; it = field(it, 0, 0)) {
        if (it.ty === ty) return it;
        if (!["named", "array"].includes(it.ty.k) || program.variantCount(it.ty) !== 1 || it.ty.k === "array" && !it.ty.count) break;
        if (it.ty.k === "named" && (!program.layout(it.ty).variants[0].length || program.field(it.ty, 0, 0).offset !== 0)) break;
      }
      let inner = ty;
      while (inner !== from.ty) {
        if (inner.k !== "named" || program.variantCount(inner) !== 1 || program.layout(inner).variants[0].length !== 1) return fail();
        inner = program.field(inner, 0, 0).ty;
      }
      return { ...from, ty };
    };
    const move = (o: Node) => {
      const known = this.known(this.value(o));
      return known === null ? fail() : Number(BigInt.asIntN(64, known));
    };
    at = as(at, this.concrete(p.ty));
    for (const step of p.projections) {
      if (step.k === "Field") at = field(at, step[0], step[1]);
      else if (step.k === "Element") {
        const index = move(step[0]);
        at = at.ty.k === "array" && index >= 0 && index < at.ty.count ? field(at, 0, index) : fail();
      } else if (step.k === "Further") {
        const by = move(step[0]);
        if (!by) continue;
        const { within }: Part = at;
        const index: number = (within?.index ?? 0) + by;
        at = within && within.array.ty.of === at.ty && index >= 0 && index < within.array.ty.count ? field(within.array, 0, index) : fail();
      }
    }
    return at;
  }
  /** Compiles the body of a variable that has an address, with it in locals if nothing needs that. */
  private inKept(s: Node): boolean | null {
    const { program } = this;
    let ty = this.concrete(s[1]);
    if (ty.k === "uninit") ty = ty.of!;
    const flat = program.flat(ty);
    if (!this.numbers.has(s)) this.numbers.set(s, this.numbers.size);
    const key = `${this.path}/${this.numbers.get(s)}`;
    if (!flat || this.lane || s[0] < this.ownFrom || this.reassigned.has(s[0]) || this.dropped > MOST_DROPPED || this.inMemoryOnly.has(key)) return null;
    const back = this.state(), from = this.code.bytes.length;
    const kept: Kept = { key };
    this.standsFor.set(s[0], this.pointer(this.typeOf(s[0]), { of: kept, ty, locals: flat.leaves.map((it) => this.newLocal(it)) }));
    try {
      return this.body(s[2]);
    } catch (error) {
      if (!(error instanceof NeedsAddress) || error.of !== kept) throw error;
      this.inMemoryOnly.add(key);
      this.dropped += this.code.bytes.length - from;
      back();
      return null;
    }
  }
  /** Gives a function that takes all back to how it is now. */
  private state(): () => void {
    const code = this.code.mark(), labels = this.labels.length, types = this.types.length, extra = this.extra.length;
    const { env, termCount, opened, ownFrom, loops, isCold, inlinedStatements, frame, oldTop, frameSize, frameAlign } = this;
    const homes = new Map(this.homes), standsFor = new Map(this.standsFor), scratch = new Map(this.scratch);
    const storage = new Map([...this.storage].map(([node, slots]) => [node, new Map(slots)]));
    const spareSlots = [...this.spareSlots];
    const own = this.inlined, gives = own?.gives, slots = own?.slots.length ?? 0;
    const temps = this.temps();
    return () => {
      this.code.backTo(code);
      this.labels.length = labels;
      this.types.length = types;
      this.extra.length = extra;
      Object.assign(this, {
        env, termCount, opened, ownFrom, loops, isCold, inlinedStatements, frame, oldTop, frameSize, frameAlign, homes, standsFor, scratch, storage, spareSlots,
      });
      if (own) {
        own.gives = gives;
        own.slots.length = slots;
      }
      temps();
    };
  }

  // ---- Places

  /** Pushes a place's address in this type, but for the offset that it returns. */
  private place(p: Place, as: "i32" | "i64"): { ty: Concrete; offset: number } {
    const { code, program } = this;
    let ty = this.concrete(p.ty), offset = 0;
    if (as === "i32") this.word(p.pointer);
    else this.operand(p.pointer);
    const move = (o: Node, size: number) => {
      if (o.k !== "Copy") {
        offset += Number(this.signedConstant(o)) * size;
        return;
      }
      const known = this.known(this.value(o));
      // An index is a word, and a huge one is a step back.
      if (known !== null) return void (offset += Number(BigInt.asIntN(64, known)) * size);
      if (as === "i32") this.word(o);
      else this.operand(o);
      if (size !== 1) {
        code.constant(as, BigInt(size));
        code.op(`${as}.mul`);
      }
      code.op(`${as}.add`);
    };
    for (const step of p.projections) {
      if (step.k === "Field") {
        const field = program.field(ty, step[0], step[1]);
        offset += field.offset;
        ty = field.ty;
      } else if (step.k === "Element") {
        move(step[0], program.layout(ty.of!).size);
        ty = ty.of!;
      } else if (step.k === "Further") move(step[0], program.layout(ty).size);
    }
    if (as === "i64" || offset < 0 || offset >= 2 ** 31) {
      if (offset) {
        code.constant(as, BigInt(offset));
        code.op(`${as}.add`);
      }
      offset = 0;
    }
    return { ty, offset };
  }
  private signedConstant(o: Node): bigint {
    const type = numberOf(this.concrete(o[0]));
    return type.kind === "int" && type.signed ? BigInt.asIntN(type.width, o[1]) : o[1];
  }
  private placeAddress(p: Place): { ty: Concrete; at: Address } {
    const isPlain = p.projections.every((it) => it.k === "Field" || it.k === "Unaligned" || it[0].k !== "Copy");
    if (isPlain) {
      // Pushing it again costs nothing, so it needs no local.
      const from = this.code.mark();
      const { ty, offset } = this.place(p, "i32");
      this.code.backTo(from);
      return { ty, at: { push: () => void this.place(p, "i32"), offset } };
    }
    const { ty, offset } = this.place(p, "i32");
    return { ty, at: { ...this.hold(), offset } };
  }

  // ---- Tables of methods

  private table(arg: Node): Address {
    if (arg.k === "Known") {
      const at = this.link.witnessTable(this.env.get(arg[0]));
      return { push: () => this.i32(at), offset: 0 };
    }
    const own: Address = { push: () => this.word(arg[0]), offset: 0 };
    if (arg.k === "FromTable") return own;
    return { push: () => { own.push(); this.code.load("i64", 8, TABLE.part(arg[1])); this.code.op("i32.wrap_i64"); }, offset: 0 };
  }
  private knownArgs(args: Node[]): Concrete[] {
    return args.map((it) => (it.k === "Known" ? this.env.get(it[0]) : unsupported("a generic argument from a table")));
  }
  /** The function that is meant, if it is known here. */
  private callee(ref: Node) {
    if (ref.k === "Function") return { id: ref[0], args: this.knownArgs(ref[1]) };
    if (ref.k !== "Method" || ref[0].k !== "Known") return null;
    const { id, args } = this.program.method(this.env.get(ref[0][0]), ref[1], ref[2]);
    return { id, args: [...args, ...this.knownArgs(ref[3])] };
  }
  /** Pushes a pointer to a function that is known only as this runs. */
  private pushCallee(ref: Node) {
    if (ref.k === "Indirect" || ref.k === "IndirectC") return this.operand(ref[0]);
    if (ref[3].length) return unsupported("a generic method of a dyn");
    const table = this.table(ref[0]);
    table.push();
    this.code.load("i64", 8, TABLE.method(ref[2]));
  }

  // ---- Statements

  /** Returns whether it surely leaves, so that what follows is never reached. */
  body(statements: Node[]): boolean {
    const wasCold = this.isCold;
    const last = statements.at(-1)?.k;
    if (last === "Abort" || last === "Unreachable") this.isCold = true;
    for (const s of statements) {
      if (this.scoped(() => this.statement(s)) || ["Exit", "Return", "Unreachable", "Abort"].includes(s.k)) {
        this.isCold = wasCold;
        return true;
      }
    }
    this.isCold = wasCold;
    return false;
  }

  private nested(open: "block" | "loop" | "if", isMir: boolean, inner: () => void) {
    this.code.open(open);
    this.labels.push(isMir);
    inner();
    this.labels.pop();
    this.code.op("end");
  }

  private statement(s: Node): boolean | void {
    const { code } = this;
    // Code that is copied gets here again, and may find no such shortcut this time.
    if (ASSIGNS.has(s.k)) this.standsFor.delete(s[0]);
    switch (s.k) {
      case "Assign": {
        if (!this.lane && s[0] >= this.ownFrom && !this.reassigned.has(s[0])) {
          const ty = this.typeOf(s[0]);
          const value = this.withoutCode(s[1], ty);
          // Where a table is open, a type can differ from its value's, and calls are checked by it.
          if (value?.ty === ty) return void this.standsFor.set(s[0], value);
        }
        return this.assign(s[0], (to) => this.rvalue(s[1], this.typeOf(s[0]), to), s[1]);
      }
      case "Store": {
        const part = this.part(s[0]);
        if (part) {
          const value = this.value(s[1]);
          if (value.ty !== part.ty) throw new NeedsAddress(part.of);
          value.pushAll();
          return this.setAll(part.locals);
        }
        const { at } = this.placeAddress(s[0]);
        return this.put(this.value(s[1]), at);
      }
      case "Vector": return this.vector(s[0], s[1]);
      case "Bulk": return this.bulk(s[0], s[1], s[2]);
      case "Call": return this.call(s[0], s[1], s[2]);
      case "ReadConstant": {
        const ty = this.typeOf(s[0]);
        if (s[1].k === "Known") {
          const found = this.program.constantOf(this.env.get(s[1][0]), s[3]);
          if ("value" in found) {
            if (s[0] >= this.ownFrom && !this.reassigned.has(s[0])) return void this.standsFor.set(s[0], this.constant(ty, found.value));
            code.constant("i64", found.value);
            return this.setHome(s[0]);
          }
          const at = this.link.static(found.static);
          return this.assign(s[0], (to) => this.give(this.inMemory(ty, { push: () => this.i32(0), offset: at }), to), null);
        }
        this.table(s[1]).push();
        code.load("i64", 8, TABLE.constant(s[3]));
        code.op("i32.wrap_i64");
        const at = this.hold();
        return this.assign(s[0], (to) => this.give(this.inMemory(ty, at), to), null);
      }
      case "WithStorage": {
        const leaves = this.inKept(s);
        if (leaves !== null) return leaves;
        const ty = this.concrete(s[1]);
        if (!this.storage.has(s)) this.storage.set(s, new Map());
        const slots = this.storage.get(s)!;
        if (!slots.has(ty)) slots.set(ty, this.slotFor(ty));
        this.pushAddress(slots.get(ty)!);
        code.op("i64.extend_i32_u");
        this.setHome(s[0]);
        return this.body(s[2]);
      }
      case "WithWitness":
        return this.eachWitness({ push: () => this.word(s[0]), offset: 0 }, s[1], (witness) => this.open(witness, s[2], s[3], s[4]));
      case "Cond": {
        const on = this.known(this.value(s[0]));
        if (on !== null) return this.body(on ? s[1] : s[2]);
        if (this.select(s)) return;
        this.operand(s[0]);
        return this.nested("if", false, () => {
          this.body(s[1]);
          if (s[2].length) {
            code.op("else");
            this.body(s[2]);
          }
        });
      }
      case "Switch": return this.switch(s[0], s[1], s[2]);
      case "Block": return this.nested("block", true, () => this.body(s[0]));
      case "Loop":
        // What one turn leaves in a variable, the next may read. So each gets its own place before the
        // loop, and not one that a function inlined in the loop has given up and will use again.
        if (this.inlined) for (const local of mentioned(s[0])) this.home(local);
        // Reaching the end of a loop goes round again, and in wasm it doesn't.
        this.loops++;
        this.nested("loop", true, () => {
          this.body(s[0]);
          code.br(0);
        });
        this.loops--;
        return;
      case "Exit": return code.br(this.depthOf(s[0]));
      case "Return": {
        const value = this.value(s[0]);
        if (this.inlined) {
          const { labels, gives } = this.inlined;
          const leave = () => this.inlined!.isStraight ? undefined : code.br(this.labels.length - labels - 1);
          if (!this.inlined.target) {
            if (this.isSteady(s[0]) && !(value.flat && value.address) && value.ty === this.concrete(this.fn.result)) {
              this.inlined.result = value;
              return leave();
            }
            this.inlined.target = this.inlined.fallback ?? (value.flat ? { locals: value.flat.leaves.map((it) => this.newLocal(it)) } : { address: this.newSlot(this.program.layout(value.ty).size, this.program.layout(value.ty).align) });
          }
          const { target } = this.inlined;
          const known = this.known(value);
          this.inlined.gives = gives === undefined || gives === known ? known : null;
          if ("address" in target) this.copy(target.address, value.address!, this.program.layout(value.ty).size);
          else {
            value.pushAll();
            this.setAll(target.locals);
          }
          return leave();
        }
        if (value.flat) value.pushAll();
        else this.copy({ push: () => code.get(this.outPointer), offset: 0 }, value.address!, this.program.layout(value.ty).size);
        // Whether there is a frame isn't known until the end.
        code.insertLater(() => {
          if (this.frame < 0) return [];
          const at = new Emitter(this.link);
          at.code.get(this.oldTop);
          at.code.global("set", STACK_TOP);
          return at.code.finish();
        });
        return code.op("return");
      }
      case "Abort":
        this.i32(["UserAbort", "StackOverflow", "HeapOverflow", "TypeOverflow", "TableOverflow"].indexOf(s[0]));
        code.call(this.link.import("rattle", "abort", { parameters: ["i32"], results: [] }));
        return code.op("unreachable");
      case "Unreachable": return code.op("unreachable");
      case "Label": return;
    }
    unsupported(`the statement ${s.k}`);
  }

  /** Picks between two values that are at hand without a branch, as for a `min`. Returns whether it did. */
  private select(s: Node): boolean {
    const [then, otherwise] = [s[1], s[2]];
    if (this.lane || then.length !== 1 || otherwise.length !== 1) return false;
    const [a, b] = [then[0], otherwise[0]];
    if (a.k !== "Assign" || b.k !== "Assign" || a[0] !== b[0]) return false;
    const ty = this.typeOf(a[0]);
    if (this.program.flat(ty)?.leaves.length !== 1) return false;
    const values = [a, b].map((it) => this.withoutCode(it[1], ty) ?? (it[1].k === "Operand" ? this.value(it[1][0]) : null));
    if (values.some((it) => !it || it.address || it.points?.(0) || it.ty !== ty)) return false;
    values.forEach((it) => it!.pushAll());
    this.operand(s[0]);
    this.code.op("select");
    this.setHome(a[0]);
    return true;
  }

  /** Runs `inner` for the witness that a table holds, with a copy of it for each that there could be. */
  private eachWitness(table: Address, trait: string, inner: (witness: Concrete) => void) {
    const { ownFrom } = this;
    this.ownFrom = this.types.length;
    this.nested("block", false, () => {
      for (const witness of this.link.candidates(trait)) {
        this.pushAddress(table);
        this.i32(this.link.witnessTable(witness));
        this.code.op("i32.eq");
        this.nested("if", false, () => {
          if (this.fits(() => inner(witness))) this.code.br(1);
          else this.code.op("unreachable");
        });
      }
      this.code.op("unreachable");
    });
    this.ownFrom = ownFrom;
  }
  /**
   * A table says neither its trait's arguments nor, for a `dyn`, which trait it is about, so some of
   * the witnesses can never be there. Those show when types don't match, and their code is dropped.
   */
  private fits(compile: () => void): boolean {
    const { env, termCount, opened, ownFrom } = this;
    const code = this.code.mark(), labels = this.labels.length, types = this.types.length;
    this.opened = true;
    try {
      this.scoped(compile);
      return true;
    } catch (error) {
      if (!(error instanceof OtherTable)) throw error;
      this.code.backTo(code);
      this.labels.length = labels;
      this.dropLocals(types);
      Object.assign(this, { env, termCount, ownFrom });
      return false;
    } finally {
      this.opened = opened;
    }
  }
  private dropLocals(from: number) {
    this.types.length = from;
    for (const local of [...this.homes.keys()]) if (local >= from) this.homes.delete(local);
    for (const local of [...this.standsFor.keys()]) if (local >= from) this.standsFor.delete(local);
  }
  /** Compiles a body that has a witness as one more generic argument, and more terms and variables. */
  private open(witness: Concrete, terms: Node[], variables: Ty[], body: Node[]) {
    const { env, termCount, ownFrom } = this;
    const known = new Map<number, Concrete>();
    this.env = {
      get: (index) => {
        if (index < termCount) return env.get(index);
        if (index === termCount) return witness;
        let term = known.get(index);
        if (!term) known.set(index, (term = this.program.term(terms[index - termCount - 1], this.env)));
        return term;
      },
    };
    this.termCount = termCount + 1 + terms.length;
    const from = this.types.length;
    this.types.push(...variables);
    this.ownFrom = from;
    this.body(body);
    this.ownFrom = ownFrom;
    this.dropLocals(from);
    this.env = env;
    this.termCount = termCount;
  }

  /** Runs `make`, which either pushes the value or writes it to the address that it is given. */
  private assign(target: number, make: (to: Address | null) => void, uses: any) {
    if (this.program.flat(this.typeOf(target))) {
      make(null);
      return this.setHome(target);
    }
    const home = this.homeAddress(target);
    if (!mentions(uses, target)) return make(home);
    const ty = this.typeOf(target);
    let scratch = this.scratch.get(ty);
    if (!scratch) this.scratch.set(ty, (scratch = this.slotFor(ty)));
    make(scratch);
    this.copy(home, scratch, this.program.layout(this.typeOf(target)).size);
  }
  private give(value: Value, to: Address | null) {
    if (to) this.put(value, to);
    else value.pushAll();
  }

  private depthOf(exit: number): number {
    for (let depth = 0; depth < this.labels.length; depth++) {
      if (this.labels[this.labels.length - 1 - depth] && exit-- === 0) return depth;
    }
    throw new Error("an exit leaves more blocks than there are");
  }

  private switch(of: Node, arms: { keys: bigint[]; body: Node[] }[], otherwise: Node[]): boolean | void {
    const { code } = this;
    const value = this.value(of);
    const type = numberOf(value.ty);
    const on = this.known(value);
    if (on !== null && type.kind === "int") {
      return this.body(arms.find((it) => it.keys.some((key) => BigInt.asUintN(type.width, key) === on))?.body ?? otherwise);
    }
    const keys = arms.flatMap((it) => it.keys);
    const highest = keys.reduce((a, b) => (b > a ? b : a), 0n);
    if (type.val === "i32" && keys.length > 3 && highest < BigInt(4 * keys.length + 8)) {
      // One block for each body, and the innermost holds the jump.
      const bodies = [...arms.map((it) => it.body), otherwise];
      this.nested("block", false, () => {
        const enter = (i: number) => {
          if (i < 0) {
            const depths = Array.from({ length: Number(highest) + 1 }, (_, key) => {
              const arm = arms.findIndex((it) => it.keys.includes(BigInt(key)));
              return arm < 0 ? arms.length : arm;
            });
            value.pushAll();
            // A small signed integer is extended by its sign, and a key isn't.
            if (type.kind === "int" && type.signed && type.width < 32) {
              this.i32(2 ** type.width - 1);
              code.op("i32.and");
            }
            return code.brTable(depths, arms.length);
          }
          this.nested("block", false, () => enter(i - 1));
          this.body(bodies[i]);
          code.br(i === bodies.length - 1 ? 0 : bodies.length - 1 - i);
        };
        enter(bodies.length - 1);
      });
      return;
    }
    const arm = (i: number) => {
      if (i === arms.length) return void this.body(otherwise);
      arms[i].keys.forEach((key, n) => {
        value.flat!.leaves.forEach((leaf, part) => {
          let bits = BigInt.asUintN(64, key >> BigInt(64 * part));
          if (type.kind === "int" && type.signed && type.width < 64) bits = BigInt.asIntN(type.width, bits);
          value.push(part);
          code.constant(leaf, bits);
          code.op(`${leaf}.eq` as Op);
          if (part) code.op("i32.and");
        });
        if (n) code.op("i32.or");
      });
      if (!arms[i].keys.length) this.i32(0);
      this.nested("if", false, () => {
        this.body(arms[i].body);
        code.op("else");
        arm(i + 1);
      });
    };
    arm(0);
  }

  private call(target: number, ref: Node, args: Node[]) {
    const { code } = this;
    const callee = this.callee(ref);
    if (callee && !this.program.functions.has(callee.id)) {
      this.link.callForeign(this, this.fn, () => args.forEach((it) => this.operand(it)));
      return this.setHome(target);
    }
    if (ref.k === "Method" && ref[0].k !== "Known" && ref[3].length) {
      return this.eachWitness(this.table(ref[0]), ref[1], (witness) => {
        const { id, args: own } = this.program.method(witness, ref[1], ref[2]);
        this.callKnown(target, id, [...own, ...this.knownArgs(ref[3])], args);
      });
    }
    if (callee) return this.callKnown(target, callee.id, callee.args, args);
    const result = this.typeOf(target);
    const flat = this.program.flat(result);
    if (!flat) this.pushAddress(this.homeAddress(target));
    for (const it of args) this.operand(it);
    this.pushCallee(ref);
    code.op("i32.wrap_i64");
    code.callIndirect(this.link.typeIndex(this.link.typeOfCall(args.map((it) => this.value(it).ty), result)));
    if (flat) this.setHome(target);
  }
  private callKnown(target: number, id: string, generics: Concrete[], args: Node[]) {
    if (this.opened) this.link.checkCall(id, generics, args.map((it) => this.value(it).ty), this.typeOf(target));
    if (this.inline(target, id, generics, args)) return;
    const flat = this.program.flat(this.typeOf(target));
    if (!flat) this.pushAddress(this.homeAddress(target));
    for (const it of args) this.operand(it);
    this.code.call(this.link.function(id, generics));
    if (flat) this.setHome(target);
  }

  /** Puts a small function's body in place of a call to it, and returns whether it did. */
  private inline(target: number, id: string, generics: Concrete[], args: Node[]): boolean {
    const { code, program } = this;
    const fn = program.functions.get(id)?.get();
    const size = fn ? sizeOf(fn) : Infinity;
    if (fn) splitVariables(fn);
    const { inlined: outer, loops } = this;
    if (!fn || this.isCold || size > (this.loops ? MOST_IN_LOOP : MOST_STATEMENTS) || this.lane || this.inlinedStatements + size > MOST_INLINED) return false;
    if ((outer?.depth ?? 0) >= MOST_NESTED) return false;
    for (let it = outer; it; it = it.outer) if (it.id === id) return false;

    // All that belongs to the caller is found first, since afterward `home` is about the new body.
    const { fn: ownFn, env, types, termCount, scratch, storage, homes, assigned, reassigned, standsFor, ownFrom, path } = this;
    const saved = { path, fn: ownFn, env, types, termCount, scratch, storage, homes, assigned, reassigned, standsFor, ownFrom, inlined: outer, inlinedStatements: this.inlinedStatements };
    const result = this.typeOf(target);
    // With one `Return`, the result can stay where it is, if nothing that it is made of changes later.
    const canStay = target >= ownFrom && !reassigned.has(target) && returnsOf(fn) === 1 && args.every((it) => this.isSteady(it));
    const place = canStay ? null : this.home(target);
    const given = args.map((it) => this.value(it));
    const from = code.mark(), labels = this.labels.length;
    const inlined: Inlined = { id, outer, depth: (outer?.depth ?? 0) + 1, labels, target: place, fallback: homes.get(target), isStraight: isStraight(fn), slots: [] };
    const release = () => {
      const { result } = inlined;
      if (result && !(result.flat && result.flat.leaves.every((_, i) => result.bits?.(i) !== undefined))) {
        // What the result is made of is needed for as long as it is.
        outer?.slots.push(...inlined.slots);
        return;
      }
      this.spareSlots.push(...inlined.slots);
    };
    Object.assign(this, {
      fn, env: program.env(fn.generics.terms, generics), types: [...fn.parameters, ...fn.variables],
      termCount: fn.generics.parameterCount + fn.generics.terms.length,
      scratch: new Map(), storage: new Map(), homes: new Map(), assigned: new Set(), reassigned: new Set(), standsFor: new Map(), ownFrom: 0, inlined, inlinedStatements: this.inlinedStatements + size,
    });
    if (!this.numbers.has(args)) this.numbers.set(args, this.numbers.size);
    this.path = `${path}/${this.numbers.get(args)}`;
    try {
      this.findAssigned(fn.body);
      given.forEach((value, i) => {
        const own = args[i].k === "Copy" ? homes.get(args[i][0]) : null;
        // The caller changes nothing meanwhile, so what the body only reads can stay where it is.
        if (!this.assigned.has(i) && !(value.flat && value.address) && value.ty === this.typeOf(i)) return this.standsFor.set(i, value);
        if (!this.assigned.has(i) && own) return this.homes.set(i, own);
        if (value.flat) {
          value.pushAll();
          this.setHome(i);
        } else this.copy(this.homeAddress(i), value.address!, program.layout(value.ty).size);
      });
      if (inlined.isStraight) this.body(fn.body);
      else this.nested("block", false, () => this.body(fn.body));
      if (inlined.result) {
        if (fn.body[0].k === "Return") code.backTo(from);
        else saved.inlinedStatements = this.inlinedStatements;
        if (inlined.result.ty === result) standsFor.set(target, inlined.result);
        else unsupported("a result of another type");
        return true;
      }
      if (canStay && inlined.target) homes.set(target, inlined.target);
      if (typeof inlined.gives === "bigint" && target >= ownFrom && !reassigned.has(target)) {
        // The body may do more than that, unless it is only a `Return`.
        if (fn.body[0].k === "Return") code.backTo(from);
        else saved.inlinedStatements = this.inlinedStatements;
        standsFor.set(target, this.constant(result, inlined.gives));
      } else saved.inlinedStatements = this.inlinedStatements;
      return true;
    } catch (error) {
      // A call to it says what it lacks, and only stops the program if it is reached.
      if (!(error instanceof Unsupported)) throw error;
      code.backTo(from);
      this.labels.length = labels;
      return false;
    } finally {
      Object.assign(this, saved, { loops, isCold: false });
      release();
    }
  }

  private bulk(target: number, op: string, [a, b, size]: Node[]) {
    if (op === "CompareBytes") {
      for (const it of [a, b, size]) this.operand(it);
      this.code.call(this.link.runtime("compare"));
      return this.setHome(target);
    }
    this.word(a);
    this.word(b);
    this.word(size);
    if (op === "FillBytes") this.code.memoryFill();
    else this.code.memoryCopy();
  }

  // ---- Coroutines, as Coroutine.antt gives them

  private resumed(): Node[] {
    const [tag, local, count] = [this.fn.entry[0], this.fn.entry[1], this.fn.entry[2]];
    const abort: Node = { k: "Abort", 0: "UserAbort" };
    const fromLabel = (number: number, body: Node[]): Node[] | null => {
      for (let i = 0; i < body.length; i++) {
        const part = inside(number, body[i]);
        if (part) return [...part, ...body.slice(i + 1)];
      }
      return null;
    };
    const inside = (number: number, s: Node): Node[] | null => {
      switch (s.k) {
        case "Label": return s[0] === number ? [] : null;
        case "Block": {
          const part = fromLabel(number, s[0]);
          return part && [{ k: "Block", 0: part }];
        }
        case "Loop": {
          const part = fromLabel(number, s[0]);
          return part && [{ k: "Block", 0: part }, s];
        }
        case "Cond": return fromLabel(number, s[1]) ?? fromLabel(number, s[2]);
        case "Switch":
          for (const { body } of [...s[1], { body: s[2] }]) {
            const part = fromLabel(number, body);
            if (part) return part;
          }
      }
      return null;
    };
    const arms = Array.from({ length: count }, (_, i) => ({ keys: [BigInt(i)], body: fromLabel(i, this.fn.body) ?? [abort] }));
    return [
      { k: "Assign", 0: local, 1: { k: "Load", 0: tag } },
      { k: "Switch", 0: { k: "Copy", 0: local }, 1: arms, 2: [abort] },
    ];
  }

  // ---- Expressions

  /** Pushes a value of this type, or writes it to `to` if the type is kept in memory. */
  private rvalue(v: Node, ty: Concrete, to: Address | null) {
    const { code, program } = this;
    const word = (n: number | bigint) => code.constant("i64", BigInt(n));
    switch (v.k) {
      case "Operand": return this.give(this.value(v[0]), to);
      // Gives a NaN its bits. In wasm it has some already.
      case "ChooseBits": return this.operand(v[1]);
      case "Unary": return this.unary(v[0], this.concrete(v[1]), this.value(v[2]));
      case "Binary": return this.binary(v[0], this.concrete(v[1]), this.value(v[2]), this.value(v[3]));
      case "MulAdd": {
        const { val } = numberOf(this.concrete(v[1]));
        for (const it of [v[2], v[3], v[4]]) {
          this.operand(it);
          code.op(val === "f32" ? "i32.reinterpret_f32" : "i64.reinterpret_f64");
        }
        this.runtime(val === "f32" ? "fused::mul_add_32" : "fused::mul_add");
        return code.op(val === "f32" ? "f32.reinterpret_i32" : "f64.reinterpret_i64");
      }
      case "Cast": case "TruncatingCast": case "SaturatingCast": case "RoundingCast": {
        const [from, into, value] = v.k === "RoundingCast" ? [v[1], v[2], v[3]] : [v[0], v[1], v[2]];
        return this.cast(v.k, this.concrete(from), this.concrete(into), this.value(value));
      }
      case "BitCast": {
        const from = numberOf(this.concrete(v[0])).val, into = numberOf(this.concrete(v[1])).val;
        this.operand(v[2]);
        if (from !== into) code.op(`${into}.reinterpret_${from}` as Op);
        return;
      }
      case "Construct": return this.construct(ty, v[1], v[2].map((it: Node) => this.value(it)), to);
      case "Extract": return this.give(this.fieldOf(this.value(v[0]), v[1], v[2]), to);
      case "VariantOf": {
        const value = this.value(v[0]);
        if (program.variantCount(value.ty) <= 1) return this.i32(0);
        return value.flat ? value.push(0) : this.loadVariant(value.ty, value.address!);
      }
      case "Load": {
        const part = this.part(v[0]);
        if (part) return part.locals.forEach((it) => code.get(it));
        const { ty: own, at } = this.placeAddress(v[0]);
        return this.give(this.inMemory(own, at), to);
      }
      case "AddressOf": return void this.place(v[0], "i64");
      case "VariantAt": {
        const part = this.part(v[0]);
        if (part) return program.variantCount(part.ty) <= 1 ? this.i32(0) : code.get(part.locals[0]);
        const { ty: own, at } = this.placeAddress(v[0]);
        return program.variantCount(own) <= 1 ? this.i32(0) : this.loadVariant(own, at);
      }
      case "SizeOf": return word(program.layout(this.concrete(v[0])).size);
      case "AlignOf": return word(program.layout(this.concrete(v[0])).align);
      case "SizeFrom": case "AlignFrom": {
        const which = v.k === "SizeFrom" ? "size" : "align";
        if (v[0].k === "Known") return word(program.layout(this.env.get(v[0][0]))[which]);
        this.table(v[0]).push();
        return code.load("i64", 8, TABLE[which]);
      }
      case "ConstValue": return word(this.env.get(v[0]).value);
      case "IsSame":
        if (v[0].k === "Known" && v[1].k === "Known") return this.i32(this.env.get(v[0][0]) === this.env.get(v[1][0]) ? 1 : 0);
        this.table(v[0]).push();
        this.table(v[1]).push();
        return code.op("i32.eq");
      case "FunctionPointer": {
        const callee = this.callee(v[0]);
        return callee ? word(this.link.functionPointer(callee.id, callee.args)) : this.pushCallee(v[0]);
      }
      case "CFunctionPointer": return word(this.link.functionPointer(v[0], []));
      case "TablePointer": return word(this.link.witnessTable(this.env.get(v[0])));
      case "ThreadLocalPointer":
        if (!this.link.shared) return word(this.link.static(v[0]));
        code.global("get", THREAD_LOCALS);
        this.i32(this.link.threadLocal(v[0]));
        code.op("i32.add");
        return code.op("i64.extend_i32_u");
      case "StaticPointer": return word(this.link.static(v[0]));
      case "Intrinsic": return this.intrinsic(v[0], v[1], ty, to);
    }
    unsupported(`the expression ${v.k}`);
  }

  private construct(ty: Concrete, variant: number, fields: Value[], to: Address | null) {
    const { program, code } = this;
    const flat = program.flat(ty);
    if (!flat) {
      fields.forEach((it, i) => this.put(it, further(to!, program.field(ty, variant, i).offset)));
      if (ty.k === "named") this.storeTag(program.layout(ty), variant, to!);
      return;
    }
    // In the order of the leaves, so that they are all on the stack before any is set.
    const from: (() => void)[] = [];
    fields.forEach((field, i) => {
      const leaves = flat.fields[variant][i] ?? [];
      if (field.address && leaves.length > 1) {
        const locals = field.flat!.leaves.map((it) => this.temp(it));
        field.pushAll();
        this.setAll(locals);
        leaves.forEach((leaf, n) => (from[leaf] = () => code.get(locals[n])));
      } else leaves.forEach((leaf, n) => (from[leaf] = () => field.push(n)));
    });
    if (program.variantCount(ty) > 1) from[0] = () => this.i32(variant);
    flat.leaves.forEach((leaf, i) => (from[i] ? from[i]() : code.constant(leaf, 0n)));
  }

  // ---- Numbers

  private runtime(name: string) {
    this.code.call(this.link.runtime(name));
  }
  /** Brings an i32 that has bits above its type's width back into range. */
  private wrap(type: { width: number; signed: boolean }) {
    const { width, signed } = type;
    if (width >= 32) return;
    if (!signed) {
      this.i32(2 ** width - 1);
      this.code.op("i32.and");
    } else this.code.op(width === 8 ? "i32.extend8_s" : "i32.extend16_s");
  }
  /** Pushes a value, and leaves it in locals too. */
  private keep(type: ValType): number {
    const local = this.temp(type);
    this.code.set(local);
    return local;
  }

  private cast(how: string, fromTy: Concrete, toTy: Concrete, value: Value) {
    const { code } = this;
    const from = numberOf(fromTy), to = numberOf(toTy);
    if (from.kind === "float" && to.kind === "float") {
      value.pushAll();
      if (from.val !== to.val) code.op(to.val === "f32" ? "f32.demote_f64" : "f64.promote_f32");
      return;
    }
    if (from.kind === "int" && to.kind === "float") {
      value.pushAll();
      if (from.width === 128) return this.floatFromWide(to.val, from.signed, value);
      return code.op(`${to.val}.convert_${from.val}_${from.signed ? "s" : "u"}` as Op);
    }
    if (from.kind === "float" && to.kind === "int") {
      value.pushAll();
      if (to.width === 128) {
        if (from.val === "f32") code.op("f64.promote_f32");
        code.op("i64.reinterpret_f64");
        return this.runtime(to.signed ? "signed_from_float" : "from_float");
      }
      code.truncSat(to.val, from.val, to.signed);
      if (how === "SaturatingCast" && to.width < 32) this.clampSmall(to);
      return;
    }
    if (from.kind !== "int" || to.kind !== "int") return;
    if (how === "SaturatingCast") return this.clamp(from, to, value);
    if (from.width === 128) {
      value.push(0);
      if (to.width === 128) return value.push(1);
      if (to.val === "i32") code.op("i32.wrap_i64");
      return this.wrap(to);
    }
    value.pushAll();
    if (from.val === "i32" && to.val === "i64") code.op(from.signed ? "i64.extend_i32_s" : "i64.extend_i32_u");
    if (from.val === "i64" && to.val === "i32") code.op("i32.wrap_i64");
    if (how === "TruncatingCast" && to.width < from.width || to.signed !== from.signed && to.width < 32) this.wrap(to);
    if (to.width === 128) {
      const low = this.keep("i64");
      code.get(low);
      if (from.signed) {
        code.get(low);
        code.constant("i64", 63n);
        code.op("i64.shr_s");
      } else code.constant("i64", 0n);
    }
  }
  /** Takes a 128-bit integer's halves. */
  private floatFromWide(val: "f32" | "f64", signed: boolean, value: Value) {
    const { code } = this;
    this.runtime(signed ? "signed_float_parts" : "float_parts");
    const by = this.keep("i64"), top = this.keep("i64");
    // Only the top 64 bits count, with one more for whether any was dropped. The rest is the exponent.
    code.get(top);
    if (val === "f64") {
      code.op("f64.convert_i64_u");
      code.op("i64.reinterpret_f64");
      code.get(by);
      code.constant("i64", 52n);
      code.op("i64.shl");
      code.op("i64.add");
      code.op("f64.reinterpret_i64");
    } else {
      code.op("f32.convert_i64_u");
      code.op("i32.reinterpret_f32");
      code.get(by);
      code.op("i32.wrap_i64");
      this.i32(23);
      code.op("i32.shl");
      code.op("i32.add");
      code.op("f32.reinterpret_i32");
    }
    if (!signed) return;
    value.push(1);
    if (val === "f32") code.op("f32.convert_i64_s");
    else code.op("f64.convert_i64_s");
    code.op(`${val}.copysign` as Op);
  }
  /** A saturating cast between integers. */
  private clamp(from: { width: number; signed: boolean; val: "i32" | "i64" }, to: { width: number; signed: boolean; val: "i32" | "i64" }, value: Value) {
    const { code } = this;
    if (from.width === 128 || to.width === 128) return unsupported("a saturating cast of a 128-bit integer");
    const least = to.signed ? -(1n << BigInt(to.width - 1)) : 0n;
    const most = to.signed ? (1n << BigInt(to.width - 1)) - 1n : (1n << BigInt(to.width)) - 1n;
    value.pushAll();
    if (from.val === "i32") code.op(from.signed ? "i64.extend_i32_s" : "i64.extend_i32_u");
    const stop = (limit: bigint, test: "gt" | "lt") => {
      const it = this.keep("i64");
      code.get(it);
      code.constant("i64", limit);
      code.get(it);
      code.constant("i64", limit);
      code.op(`i64.${test}_${from.signed ? "s" : "u"}` as Op);
      code.op("select");
    };
    if (from.signed) stop(least, "gt");
    if (!from.signed || most < 1n << 63n) stop(most, "lt");
    if (to.val === "i32") code.op("i32.wrap_i64");
  }
  /** Takes an i32, and stops it at the ends of a smaller type. */
  private clampSmall(type: { width: number; signed: boolean }) {
    const least = type.signed ? -(2 ** (type.width - 1)) : 0;
    const most = type.signed ? 2 ** (type.width - 1) - 1 : 2 ** type.width - 1;
    const suffix = type.signed ? "s" : "u";
    for (const [limit, test] of [[least, "gt"], [most, "lt"]] as const) {
      const it = this.keep("i32");
      this.code.get(it);
      this.i32(limit);
      this.code.get(it);
      this.i32(limit);
      this.code.op(`i32.${test}_${suffix}` as Op);
      this.code.op("select");
    }
  }

  private unary(op: Node, ty: Concrete, a: Value) {
    const { code } = this;
    const type = numberOf(ty);
    const { val } = type;
    if (type.kind === "float") {
      if (op.k === "ToWhole" && op[1] === "TiesAway") {
        // The largest number below a half, since adding a half can round up to the next whole one.
        a.pushAll();
        code.constant(val, val === "f32" ? 0x3effffffn : 0x3fdfffffffffffffn);
        a.pushAll();
        code.op(`${val}.copysign` as Op);
        code.op(`${val}.add`);
        return code.op(`${val}.trunc` as Op);
      }
      a.pushAll();
      if (op.k === "IsNan") {
        a.pushAll();
        return code.op(`${val}.ne`);
      }
      if (op.k === "Canonical") return;
      const whole: Record<string, string> = { TowardZero: "trunc", TowardNegative: "floor", TowardPositive: "ceil", TiesEven: "nearest" };
      const name = op.k === "ToWhole" ? whole[op[1]] : ({ Neg: "neg", Abs: "abs", Sqrt: "sqrt" } as Record<string, string>)[op.k];
      return name ? code.op(`${val}.${name}` as Op) : unsupported(`${op.k} on a float`);
    }
    if (type.width === 128) return this.unaryWide(op, type.signed, a);
    const { width, val: int } = type;
    switch (op.k) {
      case "Neg":
        code.constant(int, 0n);
        a.pushAll();
        return code.op(`${int}.sub`);
      case "Not":
        a.pushAll();
        code.constant(int, width === 1 ? 1n : -1n);
        code.op(`${int}.xor`);
        return this.wrap(type);
      case "Abs":
        code.constant(int, 0n);
        a.pushAll();
        code.op(`${int}.sub`);
        a.pushAll();
        a.pushAll();
        code.constant(int, 0n);
        code.op(`${int}.lt_s` as Op);
        code.op("select");
        this.wrap(type);
        if (op[0] === "Saturating") {
          // Only the least number's is still below zero, and flipping that gives the most.
          const it = this.keep(int);
          code.get(it);
          code.get(it);
          code.constant(int, BigInt((int === "i32" ? 32 : 64) - 1));
          code.op(`${int}.shr_s`);
          code.op(`${int}.xor`);
        }
        return;
      case "LeadingZeros": case "TrailingZeros": case "CountOnes": {
        a.pushAll();
        const mask = (1n << BigInt(width)) - 1n;
        if (op.k === "TrailingZeros") {
          // A bit above the type's own stops the count at its width.
          if (width < 32) {
            code.constant(int, mask + 1n);
            code.op("i32.or");
          }
          return code.op(`${int}.ctz`);
        }
        if (width < 32 && type.signed) {
          code.constant(int, mask);
          code.op("i32.and");
        }
        if (op.k === "CountOnes") return code.op(`${int}.popcnt`);
        code.op(`${int}.clz`);
        if (width < 32) {
          this.i32(32 - width);
          code.op("i32.sub");
        }
        return;
      }
      case "SwapBytes": case "ReverseBits": {
        a.pushAll();
        const bits = op.k === "SwapBytes" ? 8 : 1;
        if (width === 8 && bits === 8) return;
        this.reverse(int, width, bits);
        return this.wrap(type);
      }
    }
    unsupported(`${op.k} on ${width}-bit integers`);
  }
  /** Reverses the order of an integer's groups of this many bits, by swapping ever larger halves. */
  private reverse(val: "i32" | "i64", width: number, bits: number) {
    const { code } = this;
    for (let by = bits; by < width; by *= 2) {
      const it = this.keep(val);
      let mask = 0n;
      for (let i = 0; i < width; i += 2 * by) mask |= ((1n << BigInt(by)) - 1n) << BigInt(i);
      code.get(it);
      code.constant(val, BigInt(by));
      code.op(`${val}.shr_u`);
      code.constant(val, mask);
      code.op(`${val}.and`);
      code.get(it);
      code.constant(val, mask);
      code.op(`${val}.and`);
      code.constant(val, BigInt(by));
      code.op(`${val}.shl`);
      code.op(`${val}.or`);
    }
  }

  private unaryWide(op: Node, signed: boolean, a: Value) {
    const { code } = this;
    const low = () => a.push(0), high = () => a.push(1);
    const zero = () => code.constant("i64", 0n);
    switch (op.k) {
      case "Not":
        for (const part of [low, high]) {
          part();
          code.constant("i64", -1n);
          code.op("i64.xor");
        }
        return;
      case "Neg": case "Abs": {
        const negate = () => {
          zero(); low(); code.op("i64.sub");
          zero(); high(); code.op("i64.sub");
          low(); zero(); code.op("i64.ne"); code.op("i64.extend_i32_u"); code.op("i64.sub");
        };
        negate();
        if (op.k === "Neg") return;
        const h = this.keep("i64"), l = this.keep("i64");
        for (const [own, other] of [[l, low], [h, high]] as const) {
          code.get(own); other(); high(); zero(); code.op("i64.lt_s"); code.op("select");
        }
        return;
      }
      case "LeadingZeros": case "TrailingZeros": {
        const [first, second, name] = op.k === "LeadingZeros" ? [high, low, "clz"] : [low, high, "ctz"];
        second(); code.op(`i64.${name}` as Op); code.constant("i64", 64n); code.op("i64.add");
        first(); code.op(`i64.${name}` as Op);
        first(); code.op("i64.eqz"); code.op("select");
        return zero();
      }
      case "CountOnes":
        low(); code.op("i64.popcnt"); high(); code.op("i64.popcnt"); code.op("i64.add");
        return zero();
      case "SwapBytes": case "ReverseBits":
        for (const part of [high, low]) {
          part();
          this.reverse("i64", 64, op.k === "SwapBytes" ? 8 : 1);
        }
        return;
    }
    unsupported(`${op.k} on 128-bit integers`);
  }

  private binary(op: Node, ty: Concrete, a: Value, b: Value) {
    const { code } = this;
    const type = numberOf(ty);
    const { val } = type;
    if (type.kind === "int" && type.width === 128) return this.binaryWide(op, type.signed, a, b);
    const sign = type.kind === "int" ? (type.signed ? "_s" : "_u") : "";
    const both = (name: string) => {
      a.pushAll();
      b.pushAll();
      code.op(`${val}.${name}` as Op);
    };
    const mode = op[0];

    switch (op.k) {
      case "Eq": case "Ne": return both(op.k.toLowerCase());
      case "Lt": case "Le": case "Gt": case "Ge": return both(op.k.toLowerCase() + sign);
      case "ThreeWay":
        both("gt" + sign);
        both("lt" + sign);
        return code.op("i32.sub");
      case "Min": case "Max":
        // `select` takes the first if the test holds.
        b.pushAll();
        a.pushAll();
        both((op.k === "Min" ? "gt" : "lt") + sign);
        if (type.kind === "float") {
          a.pushAll();
          a.pushAll();
          code.op(`${val}.ne`);
          code.op("i32.or");
        }
        return code.op("select");
    }

    if (type.kind === "float") {
      if (op.k === "Rem") {
        a.pushAll();
        if (val === "f32") code.op("f64.promote_f32");
        code.op("i64.reinterpret_f64");
        b.pushAll();
        if (val === "f32") code.op("f64.promote_f32");
        code.op("i64.reinterpret_f64");
        this.runtime("float_rem");
        code.op("f64.reinterpret_i64");
        if (val === "f32") code.op("f32.demote_f64");
        return;
      }
      const names: Record<string, string> = { Add: "add", Sub: "sub", Mul: "mul", Div: "div", Minimum: "min", Maximum: "max", CopySign: "copysign" };
      return names[op.k] ? both(names[op.k]) : unsupported(`${op.k} on floats`);
    }

    const { width, signed, val: int } = type;
    if (mode === "Saturating") return this.saturating(op.k, type, a, b);
    switch (op.k) {
      case "Add": case "Sub": case "Mul":
        both(op.k.toLowerCase());
        // A strict operation never overflows: the prover has to show that, so it needs no wrap.
        return mode === "Wrapping" ? this.wrap(type) : undefined;
      case "Div": case "Rem":
        if (mode === "Wrapping" && signed) {
          // wasm traps on MIN / -1, where a wrapping division gives MIN. -a is right for any a.
          const isDiv = op.k === "Div";
          b.pushAll();
          code.constant(int, -1n);
          code.op(`${int}.eq`);
          const result = this.temp(int);
          this.if(() => {
            code.constant(int, 0n);
            if (isDiv) {
              a.pushAll();
              code.op(`${int}.sub`);
              this.wrap(type);
            }
            code.set(result);
          }, () => {
            both(isDiv ? "div_s" : "rem_s");
            code.set(result);
          });
          return code.get(result);
        }
        return both(op.k.toLowerCase() + sign);
      case "BitAnd": return both("and");
      case "BitOr": return both("or");
      case "BitXor": return both("xor");
      case "BitNand":
        both("and");
        code.constant(int, width === 1 ? 1n : -1n);
        code.op(`${int}.xor`);
        return this.wrap(type);
      case "Shl": case "Shr":
        a.pushAll();
        this.amount(b, int);
        // wasm takes the amount modulo 32 or 64 itself.
        if (width < 32) {
          this.i32(width - 1);
          code.op("i32.and");
        }
        code.op(`${int}.${op.k === "Shl" ? "shl" : "shr" + sign}` as Op);
        return op.k === "Shl" ? this.wrap(type) : undefined;
      case "RotateLeft": case "RotateRight": {
        const isLeft = op.k === "RotateLeft";
        if (width >= 32) {
          a.pushAll();
          this.amount(b, int);
          return code.op(`${int}.${isLeft ? "rotl" : "rotr"}`);
        }
        // Repeats the number in an i32's upper bits, and then shifts.
        const amount = this.temp("i32"), twice = this.temp("i32");
        this.amount(b, "i32");
        this.i32(width - 1);
        code.op("i32.and");
        code.set(amount);
        a.pushAll();
        this.wrap({ width, signed: false });
        code.tee(twice);
        code.get(twice);
        this.i32(width);
        code.op("i32.shl");
        code.op("i32.or");
        if (isLeft) this.i32(width);
        code.get(amount);
        if (isLeft) code.op("i32.sub");
        code.op("i32.shr_u");
        return this.wrap(type);
      }
    }
    unsupported(`the operator ${op.k}`);
  }
  /** Pushes how far to shift, which can have another type than what is shifted. */
  private amount(b: Value, val: "i32" | "i64") {
    b.push(0);
    const own = b.flat!.leaves[0];
    if (own === "i32" && val === "i64") this.code.op("i64.extend_i32_u");
    if (own === "i64" && val === "i32") this.code.op("i32.wrap_i64");
  }

  private saturating(op: string, type: { width: number; signed: boolean; val: "i32" | "i64" }, a: Value, b: Value) {
    const { code } = this;
    const { width, signed, val } = type;
    if (op !== "Add" && op !== "Sub" && op !== "Mul") return unsupported(`a saturating ${op}`);
    this.overflowing(op, type, a, b, null);
    const overflowed = this.keep("i32"), result = this.keep(val);
    const most = signed ? (1n << BigInt(width - 1)) - 1n : (1n << BigInt(width)) - 1n;
    if (signed) {
      // It overflows toward the first number's own sign, or for a product toward the sign of both.
      a.pushAll();
      if (op === "Mul") {
        b.pushAll();
        code.op(`${val}.xor`);
      }
      code.constant(val, BigInt((val === "i32" ? 32 : 64) - 1));
      code.op(`${val}.shr_s`);
      code.constant(val, most);
      code.op(`${val}.xor`);
    } else code.constant(val, op === "Sub" ? 0n : most);
    code.get(result);
    code.get(overflowed);
    code.op("select");
  }

  /** Pushes the wrapped result, and then whether it overflowed. */
  private overflowing(op: string, type: { width: number; signed: boolean; val: "i32" | "i64" }, a: Value, b: Value, carry: Value | null) {
    const { code } = this;
    const { width, signed, val } = type;
    const name = op.toLowerCase();
    const extend = signed ? "i64.extend_i32_s" : "i64.extend_i32_u";
    if (width <= 32) {
      // An i64 holds the exact result.
      a.pushAll();
      code.op(extend);
      b.pushAll();
      code.op(extend);
      code.op(`i64.${name}` as Op);
      if (carry) {
        carry.pushAll();
        code.op("i64.extend_i32_u");
        code.op(`i64.${name}` as Op);
      }
      const exact = this.keep("i64");
      code.get(exact);
      code.op("i32.wrap_i64");
      this.wrap(type);
      const result = this.temp("i32");
      code.tee(result);
      code.get(result);
      code.op(extend);
      code.get(exact);
      return code.op("i64.ne");
    }
    if (op === "Mul") {
      a.pushAll();
      b.pushAll();
      this.runtime("mul64");
      const high = this.keep("i64"), low = this.keep("i64");
      code.get(low);
      if (!signed) {
        code.get(high);
        code.constant("i64", 0n);
        return code.op("i64.ne");
      }
      this.signedHigh(high, a, b);
      code.get(low);
      code.constant("i64", 63n);
      code.op("i64.shr_s");
      return code.op("i64.ne");
    }
    const result = this.temp(val);
    a.pushAll();
    b.pushAll();
    code.op(`i64.${name}` as Op);
    if (carry) {
      carry.pushAll();
      code.op("i64.extend_i32_u");
      code.op(`i64.${name}` as Op);
    }
    code.tee(result);
    if (signed) {
      // The operands' signs say which the result should have.
      a.pushAll();
      code.get(result);
      code.op("i64.xor");
      if (op === "Add") b.pushAll();
      else a.pushAll();
      if (op === "Add") code.get(result);
      else b.pushAll();
      code.op("i64.xor");
      code.op("i64.and");
      code.constant("i64", 0n);
      return code.op("i64.lt_s");
    }
    const [x, y] = op === "Add" ? [() => code.get(result), () => a.pushAll()] : [() => a.pushAll(), () => b.pushAll()];
    x();
    y();
    code.op("i64.lt_u");
    if (carry) {
      // With a carry, a result equal to the first operand has gone all the way round too.
      x();
      y();
      code.op("i64.eq");
      carry.pushAll();
      code.op("i32.and");
      code.op("i32.or");
    }
  }
  /** Pushes a signed product's high half, from the high half of the unsigned one. */
  private signedHigh(high: number, a: Value, b: Value) {
    const { code } = this;
    code.get(high);
    for (const [x, y] of [[a, b], [b, a]]) {
      x.pushAll();
      code.constant("i64", 63n);
      code.op("i64.shr_s");
      y.pushAll();
      code.op("i64.and");
      code.op("i64.sub");
    }
  }

  /** Pushes a number's high half's sign, as all zeros or all ones. */
  private fill(signed: boolean, a: Value) {
    if (!signed) return this.code.constant("i64", 0n);
    a.push(1);
    this.code.constant("i64", 63n);
    this.code.op("i64.shr_s");
  }

  private binaryWide(op: Node, signed: boolean, a: Value, b: Value) {
    const { code } = this;
    const sign = signed ? "_s" : "_u";
    const half = (i: number, name: string) => {
      a.push(i);
      b.push(i);
      code.op(`i64.${name}` as Op);
    };
    const isLess = (x: Value, y: Value) => {
      x.push(1); y.push(1); code.op(`i64.lt${sign}`);
      x.push(1); y.push(1); code.op("i64.eq");
      x.push(0); y.push(0); code.op("i64.lt_u");
      code.op("i32.and"); code.op("i32.or");
    };
    if (op[0] === "Saturating") {
      this.wide(`Overflowing${op.k}`, [a, b]);
      const overflowed = this.keep("i32"), high = this.keep("i64"), low = this.keep("i64");
      // Its sign as all zeros or all ones, as in `saturating`.
      const toward = this.temp("i64");
      a.push(1);
      if (op.k === "Mul") { b.push(1); code.op("i64.xor"); }
      code.constant("i64", 63n);
      code.op("i64.shr_s");
      code.set(toward);
      for (const [half, most] of [[low, -1n], [high, (1n << 63n) - 1n]] as const) {
        if (signed) { code.get(toward); code.constant("i64", most); code.op("i64.xor"); }
        else code.constant("i64", op.k === "Sub" ? 0n : -1n);
        code.get(half);
        code.get(overflowed);
        code.op("select");
      }
      return;
    }
    switch (op.k) {
      case "BitAnd": half(0, "and"); return half(1, "and");
      case "BitOr": half(0, "or"); return half(1, "or");
      case "BitXor": half(0, "xor"); return half(1, "xor");
      case "Eq": half(0, "eq"); half(1, "eq"); return code.op("i32.and");
      case "Ne": half(0, "ne"); half(1, "ne"); return code.op("i32.or");
      case "Lt": return isLess(a, b);
      case "Gt": return isLess(b, a);
      case "Ge": isLess(a, b); return code.op("i32.eqz");
      case "Le": isLess(b, a); return code.op("i32.eqz");
      case "ThreeWay": isLess(b, a); isLess(a, b); return code.op("i32.sub");
      case "Min": case "Max": {
        const [x, y] = op.k === "Min" ? [b, a] : [a, b];
        isLess(x, y);
        const other = this.keep("i32");
        for (const i of [0, 1]) {
          b.push(i);
          a.push(i);
          code.get(other);
          code.op("select");
        }
        return;
      }
      case "Add": case "Sub": return this.addWide(op.k, a, b, null);
      case "Mul":
        a.pushAll();
        b.pushAll();
        return this.runtime("mul");
      case "Shl": case "Shr":
        a.pushAll();
        this.amount(b, "i32");
        this.i32(127);
        code.op("i32.and");
        if (op.k === "Shl") return this.runtime("shl");
        this.fill(signed, a);
        return this.runtime("shr");
      case "RotateLeft": case "RotateRight":
        a.pushAll();
        this.amount(b, "i32");
        return this.runtime(op.k === "RotateLeft" ? "rotate_left" : "rotate_right");
      case "Div": case "Rem":
        a.pushAll();
        b.pushAll();
        return this.runtime(`${signed ? "signed_" : ""}${op.k.toLowerCase()}`);
    }
    unsupported(`${op.k} on 128-bit integers`);
  }
  private addWide(op: "Add" | "Sub", a: Value, b: Value, carry: Value | null) {
    const { code } = this;
    const name = op === "Add" ? "i64.add" : "i64.sub";
    const low = this.temp("i64");
    a.push(0); b.push(0); code.op(name);
    if (carry) { carry.pushAll(); code.op("i64.extend_i32_u"); code.op(name); }
    code.tee(low);
    a.push(1); b.push(1); code.op(name);
    const [x, y] = op === "Add" ? [() => code.get(low), () => a.push(0)] : [() => a.push(0), () => b.push(0)];
    x(); y(); code.op("i64.lt_u");
    if (carry) { x(); y(); code.op("i64.eq"); carry.pushAll(); code.op("i32.and"); code.op("i32.or"); }
    code.op("i64.extend_i32_u");
    code.op(name);
  }

  /** The operations with two results, which go into a struct of both. */
  private wide(op: string, [a, b, ...more]: Value[]) {
    const { code } = this;
    const type = numberOf(a.ty);
    if (type.kind !== "int") return unsupported(`${op} on floats`);
    const { width, signed } = type;
    if (op.startsWith("Overflowing")) {
      const name = op.slice(11);
      if (width < 128) return this.overflowing(name, type, a, b, more[0] ?? null);
      if (name === "Mul") {
        a.pushAll();
        b.pushAll();
        return this.runtime(signed ? "signed_overflowing_mul" : "overflowing_mul");
      }
      this.addWide(name as "Add" | "Sub", a, b, more[0] ?? null);
      const high = this.keep("i64"), low = this.keep("i64");
      code.get(low);
      code.get(high);
      if (signed) {
        a.push(1); code.get(high); code.op("i64.xor");
        if (name === "Add") { b.push(1); code.get(high); } else { a.push(1); b.push(1); }
        code.op("i64.xor"); code.op("i64.and"); code.constant("i64", 0n);
        return code.op("i64.lt_s");
      }
      const result: Value = { ...a, bits: undefined, push: (i) => code.get(i ? high : low), pushAll: () => {} };
      const [x, y] = name === "Add" ? [result, a] : [a, b];
      const less = { k: "Lt" }, same = { k: "Eq" };
      this.binaryWide(less, false, x, y);
      if (more[0]) {
        this.binaryWide(same, false, x, y);
        more[0].pushAll(); code.op("i32.and"); code.op("i32.or");
      }
      return;
    }
    if (op !== "WideningMul") return unsupported(op);
    if (width < 64) {
      const extend = signed ? "i64.extend_i32_s" : "i64.extend_i32_u";
      a.pushAll(); code.op(extend); b.pushAll(); code.op(extend); code.op("i64.mul");
      for (const it of more) { it.pushAll(); code.op(extend); code.op("i64.add"); }
      const product = this.keep("i64");
      code.get(product); code.op("i32.wrap_i64"); this.wrap({ width, signed: false });
      code.get(product); code.constant("i64", BigInt(width)); code.op("i64.shr_s"); code.op("i32.wrap_i64");
      return this.wrap(type);
    }
    if (width === 128) return unsupported("a 256-bit product");
    if (more.length && signed) return unsupported("a signed product with a carry");
    a.pushAll();
    b.pushAll();
    this.runtime("mul64");
    const high = this.keep("i64"), low = this.keep("i64");
    for (const it of more) {
      code.get(low); it.pushAll(); code.op("i64.add"); code.set(low);
      code.get(high); code.get(low); it.pushAll(); code.op("i64.lt_u"); code.op("i64.extend_i32_u"); code.op("i64.add"); code.set(high);
    }
    code.get(low);
    if (signed) this.signedHigh(high, a, b);
    else code.get(high);
  }

  // ---- Intrinsics

  private intrinsic(op: Node, operands: Node[], ty: Concrete, to: Address | null) {
    const { code, program } = this;
    const values = operands.map((it) => this.value(it));
    const [a, b, c] = values;
    const access = (own: Concrete): Address => {
      this.word(operands[0]);
      void own;
      return this.hold();
    };
    switch (op.k) {
      case "Wide": return this.wide(op[0], values);
      case "Select": {
        if (to) {
          a.pushAll();
          return this.if(() => this.put(b, to), () => this.put(c, to));
        }
        const pick = [b, c].map((it) => {
          if (!it.address) return it.push;
          const locals = it.flat!.leaves.map((leaf) => this.temp(leaf));
          it.pushAll();
          this.setAll(locals);
          return (i: number) => code.get(locals[i]);
        });
        return b.flat!.leaves.forEach((_, i) => {
          pick[0](i);
          pick[1](i);
          a.pushAll();
          code.op("select");
        });
      }
      case "Repeat": {
        const array = this.concrete(op[0]);
        if (!to) return this.construct(array, 0, Array(program.flat(array)!.leaves.length ? array.count : 0).fill(a), null);
        return this.repeat(a, array.count, to);
      }
      case "BlackBox": return this.give(a, to);
      case "Transmute": {
        const isPlain = (it: Value) => it.ty.k === "scalar" && it.flat!.leaves.length === 1;
        const own = this.inMemory(ty, to ?? { push: () => {}, offset: 0 });
        const from = this.concrete(op[0]), into = this.concrete(op[1]);
        if (program.isPacked(from) && program.isPacked(into) && !a.address && program.layout(from).size === program.layout(into).size) return a.pushAll();
        if (isPlain(a) && into.k === "scalar" && program.flat(into)!.leaves[0] === a.flat!.leaves[0] && program.layout(from).size >= 4) return a.pushAll();
        void own;
        const slot = this.slot(Math.max(program.layout(from).size, program.layout(into).size), Math.max(program.layout(from).align, program.layout(into).align));
        this.put(a, slot);
        return this.give(this.inMemory(into, slot), to);
      }
      case "Prefetch": case "SpinLoop": return;
      case "Fence": return this.link.shared ? code.fence() : undefined;
      case "Wake":
        if (!this.link.shared) return;
        this.word(operands[0]);
        if (b) b.pushAll();
        else this.i32(-1);
        code.notify();
        return code.op("drop");
      case "Offset":
        a.pushAll(); b.pushAll();
        return code.op("i64.add");
      case "Distance":
        a.pushAll(); b.pushAll();
        return code.op("i64.sub");
      case "Addr": case "ExposeProvenance": case "WithExposedProvenance": return a.pushAll();
      case "WithAddr": return b.pushAll();
      case "MapPages": {
        if (this.link.shared) {
          a.pushAll();
          return code.call(this.link.import("rattle", "map_pages", { parameters: ["i64"], results: ["i64"] }));
        }
        // Pages come zeroed, and are never given back.
        const size = this.temp("i64");
        // More than wasm can address is cut to what still fails.
        a.pushAll();
        code.constant("i64", 1n << 40n);
        a.pushAll();
        code.constant("i64", 1n << 40n);
        code.op("i64.lt_u");
        code.op("select");
        code.set(size);
        code.get(size);
        code.constant("i64", 65535n);
        code.op("i64.add");
        code.constant("i64", 16n);
        code.op("i64.shr_u");
        code.op("i32.wrap_i64");
        code.memoryGrow();
        const page = this.keep("i32");
        this.i32(0);
        code.get(page);
        this.i32(16);
        code.op("i32.shl");
        code.get(page);
        this.i32(-1);
        code.op("i32.eq");
        code.op("select");
        return code.op("i64.extend_i32_u");
      }
      case "UnmapPages":
        if (!this.link.shared) return;
        a.pushAll();
        b.pushAll();
        code.call(this.link.import("rattle", "unmap_pages", { parameters: ["i64", "i64"], results: ["i64"] }));
        return code.op("drop");
      // A remap may always be refused, and so may a new thread.
      case "RemapPages": return code.constant("i64", 0n);
      case "Spawn":
        this.link.needThreads();
        if (!this.link.shared) return code.call(this.link.import("rattle", "spawn", { parameters: [], results: ["i32"] }));
        values.forEach((it) => it.pushAll());
        return code.call(this.link.import("rattle", "start_thread", { parameters: ["i64", "i64", "i64"], results: ["i32"] }));
      case "AtomicLoad": case "AtomicStore": case "Swap": case "CompareExchange": case "Fetch":
        if (this.link.shared) return this.atomic(op, operands, values, ty);
    }
    switch (op.k) {
      // With one thread, an atomic access is a plain one.
      case "AtomicLoad": return this.load(ty, access(ty));
      case "AtomicStore": return this.put(b, access(b.ty));
      case "Swap": {
        const at = access(b.ty);
        this.load(ty, at);
        const old = this.keep(program.flat(ty)!.leaves[0]);
        this.put(b, at);
        return code.get(old);
      }
      case "CompareExchange": {
        const at = access(ty);
        const val = program.flat(ty)!.leaves[0];
        this.load(ty, at);
        const old = this.keep(val);
        code.get(old);
        b.pushAll();
        code.op(`${val}.eq` as Op);
        this.if(() => this.put(c, at));
        return code.get(old);
      }
      case "Fetch": {
        const at = access(ty);
        const flat = program.flat(ty)!;
        this.load(ty, at);
        const old = this.keep(flat.leaves[0]);
        const changed = this.temp(flat.leaves[0]);
        this.binary(op[0], ty, this.inLocals(ty, flat, [old]), b);
        code.set(changed);
        this.put(this.inLocals(ty, flat, [changed]), at);
        return code.get(old);
      }
      case "Wait":
        if (this.link.shared) {
          a.pushAll();
          b.pushAll();
          if (c) c.pushAll();
          else code.constant("i64", -1n);
          return code.call(this.link.import("rattle", "wait_for_change", { parameters: ["i64", "i32", "i64"], results: [] }));
        }
        // With no other thread to change the value, a wait without a limit would never end. The time
        // that a limited one takes is a `sleep`.
        if (operands.length > 2) {
          this.word(operands[0]);
          code.load("i32", 4, 0);
          b.pushAll();
          code.op("i32.eq");
          return this.if(() => {
            values.slice(2).forEach((it) => it.pushAll());
            code.call(this.link.import("rattle", "wait", {
              parameters: values.slice(2).flatMap((it) => it.flat!.leaves), results: [],
            }));
          });
        }
        this.word(operands[0]);
        code.load("i32", 4, 0);
        b.pushAll();
        code.op("i32.eq");
        return this.if(() => code.op("unreachable"));
      case "SystemCall": {
        for (const it of values) {
          it.flat!.leaves.forEach((leaf, i) => {
            it.push(i);
            if (leaf === "i32") code.op(it.ty.scalar[0] === "I" ? "i64.extend_i32_s" : "i64.extend_i32_u");
          });
        }
        const count = values.reduce((n, it) => n + it.flat!.leaves.length, 0);
        const type: FunctionType = { parameters: Array(count).fill("i64"), results: ["i64"] };
        return code.call(this.link.systemCall(op[0], type));
      }
      case "FunnelShl": case "FunnelShr": {
        const type = numberOf(a.ty);
        if (type.kind !== "int" || type.width !== 64 && type.width !== 32) return unsupported("a funnel shift of this type");
        const { val, width } = type;
        const [toward, away] = op.k === "FunnelShl" ? ["shl", "shr_u"] : ["shr_u", "shl"];
        const [first, second] = op.k === "FunnelShl" ? [a, b] : [b, a];
        first.pushAll(); this.amount(c, val); code.op(`${val}.${toward}` as Op);
        // In two steps, since a shift by the whole width would do nothing.
        second.pushAll(); code.constant(val, 1n); code.op(`${val}.${away}` as Op);
        code.constant(val, BigInt(width - 1)); this.amount(c, val); code.op(`${val}.sub`); code.op(`${val}.${away}` as Op);
        return code.op(`${val}.or`);
      }
    }
    unsupported(`the intrinsic ${op.k}`);
  }

  /** An access that other threads see whole, and in the same order. Leaves what was there, but for a store. */
  private atomic(op: Node, operands: Node[], values: Value[], result: Concrete) {
    const { code, program } = this;
    const ty = op.k === "AtomicStore" ? values[1].ty : result;
    const { size } = program.layout(ty), { leaves } = program.flat(ty)!;
    const val = leaves[0];
    if (ty.k !== "scalar" || leaves.length !== 1 || (val !== "i32" && val !== "i64")) return unsupported("an atomic of this type");
    // A small number with a sign is kept extended, and an atomic operation takes and gives it without.
    const isSigned = ty.scalar === "I8" || ty.scalar === "I16";
    const withSign = () => {
      if (isSigned) code.op(size === 1 ? "i32.extend8_s" : "i32.extend16_s");
    };
    const bare = (push: () => void) => {
      push();
      if (!isSigned) return;
      this.i32(size === 1 ? 0xff : 0xffff);
      code.op("i32.and");
    };
    this.word(operands[0]);
    if (op.k === "AtomicLoad") {
      code.atomic("load", val, size);
      return withSign();
    }
    const [, b, c] = values;
    if (op.k === "AtomicStore") {
      b.pushAll();
      return code.atomic("store", val, size);
    }
    if (op.k === "Swap") {
      b.pushAll();
      code.atomic("exchange", val, size);
      return withSign();
    }
    if (op.k === "CompareExchange") {
      bare(b.pushAll);
      c.pushAll();
      code.atomic("compareExchange", val, size);
      return withSign();
    }
    const direct = ({ Add: "add", Sub: "sub", BitAnd: "and", BitOr: "or", BitXor: "xor" } as Record<string, AtomicOp>)[op[0].k];
    if (direct) {
      b.pushAll();
      code.atomic(direct, val, size);
      return withSign();
    }
    // Any other is worked out and put there if nothing came between, or else tried again.
    const at = this.hold(), old = this.temp(val), changed = this.temp(val), found = this.temp(val);
    const amounts = b.flat!.leaves.map((it) => this.temp(it));
    b.pushAll();
    this.setAll(amounts);
    const amount = this.inLocals(b.ty, b.flat!, amounts);
    at.push();
    code.atomic("load", val, size);
    withSign();
    code.set(old);
    code.open("loop");
    this.binary(op[0], ty, this.inLocals(ty, program.flat(ty)!, [old]), amount);
    code.set(changed);
    at.push();
    bare(() => code.get(old));
    code.get(changed);
    code.atomic("compareExchange", val, size);
    withSign();
    code.tee(found);
    code.get(old);
    code.op(`${val}.ne` as Op);
    this.if(() => {
      code.get(found);
      code.set(old);
      code.br(1);
    });
    code.op("end");
    code.get(old);
  }

  /** Writes an array of copies. */
  private repeat(value: Value, count: number, to: Address) {
    const { code } = this;
    const { size } = this.program.layout(value.ty);
    if (!count || !size) return;
    if (size === 1 && value.ty.k === "scalar") {
      this.pushAddress(to);
      value.pushAll();
      this.i32(count);
      return code.memoryFill();
    }
    this.pushAddress(to);
    const at = this.temp("i32"), end = this.temp("i32");
    code.tee(at);
    this.i32(count * size);
    code.op("i32.add");
    code.set(end);
    code.open("loop");
    this.put(value, { push: () => code.get(at), offset: 0 });
    code.get(at);
    this.i32(size);
    code.op("i32.add");
    code.tee(at);
    code.get(end);
    code.op("i32.lt_u");
    code.bytes.push(0x0d, 0); // br_if 0
    code.op("end");
  }

  // ---- Vectors, whole

  /** Pushes the `v128` with this number, of those that a vector takes. */
  private wholeOf(o: Node, lanes: number, size: number): PushPart | null {
    const { code, program } = this, value = this.value(o);
    if (value.ty.k !== "simd") {
      if (value.ty.k !== "scalar" || value.flat?.leaves.length !== 1 || program.layout(value.ty).size !== size) return null;
      return () => {
        value.pushAll();
        code.vector(`${shapeFor(numberOf(value.ty), size)}.splat`);
      };
    }
    if (!program.isPacked(value.ty) || value.ty.count !== lanes || program.layout(value.ty.of!).size !== size) return null;
    const { address } = value;
    if (!address) return value.push;
    return (part) => {
      address.push();
      code.load("v128", 16, address.offset + 16 * part);
    };
  }

  /** An expression on every lane at once, or `null` if wasm has nothing for it. */
  private wholeRvalue(v: Node, ty: Concrete, lanes: number): PushPart | null {
    const { code, program } = this, size = program.layout(ty).size;
    switch (v.k) {
      case "Operand": return this.wholeOf(v[0], lanes, size);
      case "ChooseBits": return this.wholeOf(v[1], lanes, size);
      case "BitCast": return this.wholeOf(v[2], lanes, size);
      case "Unary": {
        const type = numberOf(this.concrete(v[1])), a = this.wholeOf(v[2], lanes, size);
        if (!a || type.kind === "int" && (type.width === 1 || type.width === 128)) return null;
        if (v[0].k === "Canonical") return a;
        const rounding: Record<string, string> = { TowardZero: "trunc", TowardNegative: "floor", TowardPositive: "ceil", TiesEven: "nearest" };
        const names: Record<string, string> = { Neg: "neg", Abs: "abs", Sqrt: "sqrt", CountOnes: "popcnt" };
        const name = v[0].k === "Not" ? "v128.not" : `${shapeFor(type, size)}.${v[0].k === "ToWhole" ? rounding[v[0][1]] : names[v[0].k]}`;
        if (!hasVectorOp(name) || type.kind === "int" && v[0].k === "Abs" && v[0][0] === "Saturating") return null;
        return (part) => {
          a(part);
          code.vector(name);
        };
      }
      case "Binary": return this.wholeBinary(v[0], this.concrete(v[1]), v[2], v[3], lanes, size);
      case "Cast": case "TruncatingCast": case "RoundingCast": {
        const [fromTy, intoTy, value] = v.k === "RoundingCast" ? [v[1], v[2], v[3]] : [v[0], v[1], v[2]];
        const from = numberOf(this.concrete(fromTy)), into = numberOf(this.concrete(intoTy)), own = program.layout(this.concrete(fromTy)).size;
        const a = this.wholeOf(value, lanes, own);
        if (!a) return null;
        const [before, after] = [shapeFor(from, own), shapeFor(into, size)];
        if (from.kind === "float" || into.kind === "float") {
          if (before === after) return a;
          const [name, int] = into.kind === "int" ? ["i32x4.trunc_sat_f32x4", into] : ["f32x4.convert_i32x4", from as typeof into & { kind: "int" }];
          if (own !== 4 || size !== 4) return null;
          return (part) => {
            a(part);
            code.vector(`${name}_${int.signed ? "s" : "u"}`);
          };
        }
        if (from.width === 1 || into.width === 1) return null;
        if (own === size) return a;
        if (size === 2 * own) {
          return (part) => {
            a(part >> 1);
            code.vector(`${after}.extend_${part & 1 ? "high" : "low"}_${before}_${from.signed ? "s" : "u"}`);
          };
        }
        if (own !== 2 * size) return null;
        return (part) => {
          a(2 * part);
          a(2 * part + 1);
          code.shuffle(Array.from({ length: 16 }, (_, i) => Math.floor(i / size) * own + (i % size)));
        };
      }
    }
    return null;
  }

  private wholeBinary(op: Node, ty: Concrete, x: Node, y: Node, lanes: number, size: number): PushPart | null {
    const { code } = this, type = numberOf(ty), shape = shapeFor(type, size);
    if (this.program.layout(ty).size !== size) return null;
    const a = this.wholeOf(x, lanes, size);
    if (!a || type.kind === "int" && type.width === 1 && !["BitAnd", "BitOr", "BitXor"].includes(op.k)) return null;
    const sign = type.kind === "int" ? (type.signed ? "_s" : "_u") : "";
    if (type.kind === "int" && ["Shl", "Shr", "RotateLeft", "RotateRight"].includes(op.k)) {
      // wasm shifts every lane by the same amount, and takes that modulo the width itself.
      const by = this.value(y);
      if (by.ty.k !== "scalar") return null;
      const shift = (name: string, isBack: boolean) => {
        if (isBack) this.i32(type.width);
        this.amount(by, "i32");
        if (isBack) code.op("i32.sub");
        code.vector(`${shape}.${name}`);
      };
      return (part) => {
        a(part);
        if (op.k === "Shl") return shift("shl", false);
        if (op.k === "Shr") return shift("shr" + sign, false);
        shift("shl", op.k === "RotateRight");
        a(part);
        shift("shr_u", op.k === "RotateLeft");
        code.vector("v128.or");
      };
    }
    const b = this.wholeOf(y, lanes, size);
    if (!b) return null;
    const both = (name: string): PushPart | null => hasVectorOp(name) ? (part) => (a(part), b(part), code.vector(name)) : null;
    if (["Eq", "Ne"].includes(op.k)) return both(`${shape}.${op.k.toLowerCase()}`);
    if (["Lt", "Le", "Gt", "Ge"].includes(op.k)) return both(`${shape}.${op.k.toLowerCase()}${sign}`);
    if (type.kind === "float") {
      if (op.k === "Min" || op.k === "Max") {
        // The second, unless the first is a number that comes before it. So a NaN gives the other.
        return (part) => {
          b(part), a(part);
          a(part), b(part), code.vector(`${shape}.${op.k === "Min" ? "gt" : "lt"}`);
          a(part), a(part), code.vector(`${shape}.ne`), code.vector("v128.or");
          code.vector("v128.bitselect");
        };
      }
      if (op.k === "CopySign") {
        return (part) => {
          b(part), a(part);
          code.constant(type.val, 1n << BigInt(8 * size - 1));
          code.vector(`${shape}.splat`), code.vector("v128.bitselect");
        };
      }
      const names: Record<string, string> = { Add: "add", Sub: "sub", Mul: "mul", Div: "div", Minimum: "min", Maximum: "max" };
      return names[op.k] ? both(`${shape}.${names[op.k]}`) : null;
    }
    const isSaturating = op[0] === "Saturating";
    switch (op.k) {
      case "BitAnd": return both("v128.and");
      case "BitOr": return both("v128.or");
      case "BitXor": return both("v128.xor");
      case "BitNand": return (part) => (a(part), b(part), code.vector("v128.and"), code.vector("v128.not"));
      case "Add": case "Sub": return both(`${shape}.${op.k.toLowerCase()}${isSaturating ? `_sat${sign}` : ""}`);
      case "Mul": return isSaturating ? null : both(`${shape}.mul`);
      case "Min": case "Max": return both(`${shape}.${op.k.toLowerCase()}${sign}`);
    }
    return null;
  }

  /** Lanes that are all ones where a mask is on, for lanes of this size. */
  private wholeMask(mask: Node, lanes: number, size: number): PushPart | null {
    const { code } = this;
    if (mask.k !== "TopBits" && mask.k !== "TrueLanes") return null;
    const a = this.wholeOf(mask[0], lanes, size);
    if (!a || mask.k === "TrueLanes" && size !== 1) return null;
    return (part) => {
      a(part);
      if (mask.k === "TrueLanes") return code.vector("i8x16.neg");
      this.i32(8 * size - 1);
      code.vector(`i${8 * size}x${16 / size}.shr_s`);
    };
  }

  /** What a vector operation gives, by its `v128`s, or `null` if that needs one lane at a time. */
  private whole(ty: Concrete, op: Node): PushPart | null {
    const { code, program } = this;
    if (!program.isPacked(ty)) return null;
    const size = program.layout(ty.of!).size, each = 16 / size, lanes = ty.count;
    switch (op.k) {
      case "EachLane": return this.wholeRvalue(op[0], ty.of!, lanes);
      case "AllOnesIf": {
        const v = op[0];
        if (v.k === "Unary" && v[0].k === "IsNan") return this.wholeBinary({ k: "Ne" }, this.concrete(v[1]), v[2], v[2], lanes, size);
        return v.k === "Binary" && ["Eq", "Ne", "Lt", "Le", "Gt", "Ge"].includes(v[0].k) ? this.wholeBinary(v[0], this.concrete(v[1]), v[2], v[3], lanes, size) : null;
      }
      case "LaneIndices":
        return ty.of!.scalar[0] === "F" ? null : (part) => {
          let bits = 0n;
          for (let i = 0; i < each; i++) bits |= BigInt.asUintN(8 * size, BigInt(part * each + i)) << BigInt(8 * size * i);
          code.constant("v128", bits);
        };
      case "Select": {
        const mask = this.wholeMask(op[0], lanes, size), yes = this.wholeOf(op[1], lanes, size), no = this.wholeOf(op[2], lanes, size);
        return mask && yes && no && ((part) => (yes(part), no(part), mask(part), code.vector("v128.bitselect")));
      }
      case "Shuffle": {
        const [first, second] = [this.value(op[0]), this.value(op[1])], from: number[] = op[2];
        const own = first.ty.count, a = this.wholeOf(op[0], own, size), b = this.wholeOf(op[1], own, size);
        if (first.ty.k !== "simd" || second.ty.k !== "simd" || !a || !b) return null;
        const push = (n: number) => (n < own / each ? a(n) : b(n - own / each));
        const sources = Array.from({ length: lanes / each }, (_, part) => [...new Set(from.slice(part * each, (part + 1) * each).map((it) => Math.floor(it / each)))]);
        if (sources.some((it) => it.length > 2)) return null;
        return (part) => {
          const used = sources[part];
          push(used[0]);
          push(used[1] ?? used[0]);
          code.shuffle(from.slice(part * each, (part + 1) * each).flatMap((it) =>
            Array.from({ length: size }, (_, i) => 16 * used.indexOf(Math.floor(it / each)) + (it % each) * size + i)));
        };
      }
      case "Swizzle": {
        if (size !== 1 || (op[0] ?? lanes) !== 16) return null;
        const table = this.wholeOf(op[1], lanes, 1), indices = this.wholeOf(op[2], lanes, 1);
        return table && indices && ((part) => (table(part), indices(part), code.vector("i8x16.swizzle")));
      }
      case "ToBools": {
        const { k } = op[0], a = this.wholeOf(op[0][0], lanes, size);
        if (!a || size !== 1 || k !== "TopBits") return null;
        return (part) => (a(part), this.i32(7), code.vector("i8x16.shr_u"));
      }
      case "FromArray": case "Reinterpret": {
        const value = this.value(op[0]);
        return program.isPacked(value.ty) && program.layout(value.ty).size === size * lanes && !value.address ? value.push : null;
      }
    }
    return null;
  }

  /** Folds that give the same in any order: halves the lanes until one is left. */
  private foldWhole(op: Node, start: Value, vector: Node): boolean {
    const { code, program } = this, lanes = this.value(vector), type = numberOf(start.ty);
    const isBits = ["BitAnd", "BitOr", "BitXor"].includes(op.k);
    if (!program.isPacked(lanes.ty) || type.kind !== "int" || type.width === 1 || op[0] === "Saturating") return false;
    const size = program.layout(start.ty).size, { shape } = shapeOf(lanes.ty, size), push = this.wholeOf(vector, lanes.ty.count, size)!;
    const names: Record<string, string> = { Add: "add", Mul: "mul", Min: type.signed ? "min_s" : "min_u", Max: type.signed ? "max_s" : "max_u" };
    const name = isBits ? `v128.${op.k.slice(3).toLowerCase()}` : `${shape}.${names[op.k]}`;
    if (!hasVectorOp(name)) return false;
    lanes.flat!.leaves.forEach((_, part) => {
      push(part);
      if (part) code.vector(name);
    });
    const all = this.temp("v128");
    for (let by = 8; by >= size; by /= 2) {
      code.tee(all);
      code.get(all);
      code.get(all);
      code.shuffle(Array.from({ length: 16 }, (_, i) => (i + by) % 16));
      code.vector(name);
    }
    code.set(all);
    const one = this.temp(type.val), pushOne = () => code.get(one);
    code.get(all);
    code.lane(`${shape}.extract${size < 4 ? (type.signed ? "_s" : "_u") : ""}`, 0);
    code.set(one);
    this.binary(op, start.ty, start, { ty: start.ty, flat: start.flat, push: pushOne, pushAll: pushOne, address: null });
    return true;
  }

  // ---- Vectors, one lane at a time

  private vector(target: number, op: Node) {
    const { code, program } = this;
    const ty = this.typeOf(target);
    const flat = program.flat(ty);
    const count = ty.count;
    const whole = this.whole(ty, op);
    if (whole) {
      flat!.leaves.forEach((_, part) => whole(part));
      return this.setHome(target);
    }

    const build = (lane: (i: number) => void) => {
      if (program.isPacked(ty)) {
        const { shape, count: each } = shapeOf(ty, program.layout(ty.of!).size);
        for (let i = 0; i < count; i++) {
          this.scoped(() => lane(i));
          if (i % each) code.lane(`${shape}.replace`, i % each);
          else code.vector(`${shape}.splat`);
        }
        return this.setHome(target);
      }
      if (flat) {
        for (let i = 0; i < count; i++) lane(i);
        return this.setHome(target);
      }
      const home = this.homeAddress(target);
      const to = mentions(op, target) ? this.slotFor(ty) : home;
      const of = program.flat(ty.of!)!;
      const { size } = program.layout(ty.of!);
      for (let i = 0; i < count; i++) {
        this.scoped(() => {
          lane(i);
          const locals = of.leaves.map((it) => this.temp(it));
          this.setAll(locals);
          this.put(this.inLocals(ty.of!, of, locals), further(to, i * size));
        });
      }
      if (to !== home) this.copy(home, to, size * count);
    };
    /** A lane of a vector, or a scalar that stands for itself. */
    const laneOf = (o: Node, i: number): Value => {
      const value = this.value(o);
      return value.ty.k === "simd" ? this.fieldOf(value, 0, i) : value;
    };
    const topBit = (value: Value) => {
      const type = numberOf(value.ty);
      value.push(value.flat!.leaves.length - 1);
      if (type.kind !== "int" || type.width === 1) return;
      const bits = Math.min(type.width, 64);
      code.constant(type.val, BigInt(bits - 1));
      code.op(`${type.val}.shr_u`);
      if (type.val === "i64") code.op("i32.wrap_i64");
      this.i32(1);
      code.op("i32.and");
    };
    const isActive = (mask: Node, i: number) => {
      if (mask.k === "TrueLanes") return laneOf(mask[0], i).pushAll();
      if (mask.k === "TopBits") return topBit(laneOf(mask[0], i));
      const value = this.value(mask[0]);
      if (mask.k === "FirstLanes") {
        this.i32(i);
        this.amount(value, "i32");
        return code.op("i32.lt_u");
      }
      const leaf = value.flat!.leaves[0];
      value.push(i >> 6);
      code.constant(leaf, BigInt(i & 63));
      code.op(`${leaf}.shr_u` as Op);
      if (leaf === "i64") code.op("i32.wrap_i64");
      this.i32(1);
      code.op("i32.and");
    };
    const lanePointer = (isScattered: boolean, pointer: Node, i: number, size: number): Address => {
      if (!isScattered) return { push: () => this.word(pointer), offset: i * size };
      const own = laneOf(pointer, i);
      return { push: () => { own.pushAll(); code.op("i32.wrap_i64"); }, offset: 0 };
    };

    switch (op.k) {
      case "EachLane": case "AllOnesIf":
        return build((i) => {
          this.lane = { index: i, count };
          this.rvalue(op[0], ty.of!, null);
          this.lane = null;
          if (op.k !== "AllOnesIf") return;
          const type = numberOf(ty.of!);
          const test = this.keep("i32");
          for (const leaf of program.flat(ty.of!)!.leaves) {
            code.constant(leaf, 0n);
            code.get(test);
            if (leaf === "i64") code.op("i64.extend_i32_u");
            code.op(`${leaf}.sub` as Op);
          }
          if (type.kind === "int") this.wrap(type);
        });
      case "LaneIndices":
        return build((i) => program.flat(ty.of!)!.leaves.forEach((leaf, part) => code.constant(leaf, part ? 0n : BigInt(i))));
      case "Select":
        return build((i) => {
          const yes = laneOf(op[1], i), no = laneOf(op[2], i);
          yes.flat!.leaves.forEach((_, part) => {
            yes.push(part);
            no.push(part);
            isActive(op[0], i);
            code.op("select");
          });
        });
      case "Fold": {
        const start = this.value(op[1]), lanes = this.value(op[2]);
        if (this.foldWhole(op[0], start, op[2])) return this.setHome(target);
        const total = start.flat!.leaves.map((it) => this.temp(it));
        start.pushAll();
        this.setAll(total);
        for (let i = 0; i < lanes.ty.count; i++) {
          this.binary(op[0], start.ty, this.inLocals(start.ty, start.flat!, total), this.fieldOf(lanes, 0, i));
          this.setAll(total);
        }
        total.forEach((it) => code.get(it));
        return this.setHome(target);
      }
      case "GetLane": {
        const lanes = this.value(op[0]), index = this.value(op[1]);
        if (op[1].k !== "Copy") {
          this.fieldOf(lanes, 0, Number(op[1][1])).pushAll();
          return this.setHome(target);
        }
        const slot = lanes.address ?? this.slotFor(lanes.ty);
        if (!lanes.address) this.put(lanes, slot);
        this.pushAddress(slot);
        this.amount(index, "i32");
        this.i32(program.layout(ty).size);
        code.op("i32.mul");
        code.op("i32.add");
        this.load(ty, this.hold());
        return this.setHome(target);
      }
      case "SetLane": {
        const lanes = this.value(op[0]);
        if (program.isPacked(ty) && !lanes.address) {
          const { size } = program.layout(ty.of!), { shape, count: each } = shapeOf(ty, size), value = this.value(op[2]);
          if (op[1].k !== "Copy") {
            const index = Number(op[1][1]);
            flat!.leaves.forEach((_, part) => {
              lanes.push(part);
              if (part !== Math.floor(index / each)) return;
              value.pushAll();
              code.lane(`${shape}.replace`, index % each);
            });
            return this.setHome(target);
          }
          const slot = this.slotFor(ty);
          this.put(lanes, slot);
          this.pushAddress(slot);
          this.amount(this.value(op[1]), "i32");
          this.i32(size);
          code.op("i32.mul");
          code.op("i32.add");
          this.put(value, this.hold());
          this.load(ty, slot);
          return this.setHome(target);
        }
        return build((i) => {
          const old = laneOf(op[0], i), value = this.value(op[2]);
          old.flat!.leaves.forEach((_, part) => {
            value.push(part);
            old.push(part);
            this.amount(this.value(op[1]), "i32");
            this.i32(i);
            code.op("i32.eq");
            code.op("select");
          });
        });
      }
      case "Shuffle":
        return build((i) => {
          const first = this.value(op[0]), from: number = op[2][i];
          (from < first.ty.count ? this.fieldOf(first, 0, from) : this.fieldOf(this.value(op[1]), 0, from - first.ty.count)).pushAll();
        });
      case "ShuffleBy": case "Swizzle": {
        const [tables, indices] = op.k === "ShuffleBy" ? [[op[0], op[1]], op[2]] : [[op[1]], op[2]];
        const block: number | null = op.k === "Swizzle" ? op[0] : null;
        const values = tables.map((it: Node) => this.value(it));
        const own = program.layout(values[0].ty).size, { size, align } = program.layout(ty.of!);
        const total = (own / size) * values.length;
        const slot = this.slot(own * values.length, align);
        values.forEach((it: Value, i: number) => this.put(it, further(slot, i * own)));
        const leaf = program.flat(ty.of!)!.leaves[0];
        return build((i) => {
          const index = laneOf(indices, i);
          const start = block ? Math.floor(i / block) * block : 0;
          const wide = index.flat!.leaves[0] as "i32" | "i64";
          // An index past the end reads the first entry, and then `select` drops it for a zero.
          const picked = this.temp("i32"), isInside = this.temp("i32");
          index.push(0);
          code.constant(wide, BigInt(block ?? total));
          code.op(`${wide}.lt_u`);
          code.set(isInside);
          this.amount(index, "i32");
          this.i32(0);
          code.get(isInside);
          code.op("select");
          code.set(picked);
          this.load(ty.of!, {
            push: () => {
              this.pushAddress(further(slot, start * size));
              code.get(picked);
              this.i32(size);
              code.op("i32.mul");
              code.op("i32.add");
            },
            offset: 0,
          });
          code.constant(leaf, 0n);
          code.get(isInside);
          code.op("select");
        });
      }
      case "ToBools": return build((i) => isActive(op[0], i));
      case "ToBitmask": {
        const lanes = this.value(op[0]);
        const size = program.layout(lanes.ty.of!).size, push = program.isPacked(lanes.ty) && this.wholeOf(op[0], lanes.ty.count, size);
        if (push) {
          lanes.flat!.leaves.forEach((_, part) => {
            push(part);
            code.vector(`i${8 * size}x${16 / size}.bitmask`);
            code.op("i64.extend_i32_u");
            if (!part) return;
            code.constant("i64", BigInt((16 / size) * part));
            code.op("i64.shl");
            code.op("i64.or");
          });
          return this.setHome(target);
        }
        code.constant("i64", 0n);
        for (let i = 0; i < lanes.ty.count; i++) {
          topBit(this.fieldOf(lanes, 0, i));
          code.op("i64.extend_i32_u");
          code.constant("i64", BigInt(i));
          code.op("i64.shl");
          code.op("i64.or");
        }
        return this.setHome(target);
      }
      case "FromArray": case "ToArray": case "Reinterpret": {
        const value = this.value(op[0]);
        if (op.k !== "Reinterpret" && flat && value.flat) {
          if (program.isPacked(ty) && !value.address) return build((i) => this.fieldOf(value, 0, i).pushAll());
          if (!program.isPacked(ty)) {
            if (!program.isPacked(value.ty)) value.pushAll();
            else for (let i = 0; i < count; i++) this.fieldOf(value, 0, i).pushAll();
            return this.setHome(target);
          }
        }
        const { size } = program.layout(ty);
        const slot = value.address ?? this.slot(size, Math.max(program.layout(value.ty).align, program.layout(ty).align));
        if (!value.address) this.put(value, slot);
        if (!flat) return this.copy(this.homeAddress(target), slot, size);
        this.load(ty, slot);
        return this.setHome(target);
      }
      case "MaskedLoad": case "Gather": {
        const { size } = program.layout(ty.of!);
        return build((i) => {
          const leaves = program.flat(ty.of!)!.leaves.map((it) => this.temp(it));
          isActive(op[0], i);
          this.if(() => {
            this.load(ty.of!, lanePointer(op.k === "Gather", op[1], i, size));
            this.setAll(leaves);
          }, () => {
            laneOf(op[2], i).pushAll();
            this.setAll(leaves);
          });
          leaves.forEach((it) => code.get(it));
        });
      }
      case "MaskedStore": case "Scatter": {
        const lanes = this.value(op[2]);
        const { size } = program.layout(lanes.ty.of!);
        for (let i = 0; i < lanes.ty.count; i++) {
          isActive(op[0], i);
          this.if(() => this.put(this.fieldOf(lanes, 0, i), lanePointer(op.k === "Scatter", op[1], i, size)));
        }
        return;
      }
    }
    unsupported(`the vector operation ${op.k}`);
  }
}
