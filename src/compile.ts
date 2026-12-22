// Compiles MIR to wasm.
//
// So far this takes functions of numbers and bools that aren't generic. Anything else is an
// error that names the function and what it needs.
//
// An integer of 32 bits or fewer is an i32, extended by its own sign. `usize` and pointers are
// i64, since Rattle resolves their size to 64 bits before it writes MIR.

import type { Fn, Id, Item, MirFile, Node, Ty } from "./mir.ts";
import { tyName } from "./print.ts";
import { Code, writeModule, type Op, type ValType, type WasmFunction } from "./wasm.ts";

type Int = { kind: "int"; width: number; signed: boolean; val: "i32" | "i64" };
type Float = { kind: "float"; val: "f32" | "f64" };
type Scalar = Int | Float | { kind: "unit"; val: null };

class Unsupported extends Error {}
const unsupported = (what: string): never => {
  throw new Unsupported(what);
};

const int = (width: number, signed: boolean): Int => ({ kind: "int", width, signed, val: width > 32 ? "i64" : "i32" });

function scalarOf(ty: Ty, terms: Node[], parameterCount: number): Scalar {
  switch (ty.k) {
    case "Unit": return { kind: "unit", val: null };
    case "Bool": return int(1, false);
    case "Usize": case "RawPointer": case "NonNull": return int(64, false);
    case "Isize": return int(64, true);
    case "Float": case "MaybeNan": return { kind: "float", val: ty[0] === "Binary32" ? "f32" : "f64" };
    case "Int": {
      const width = Number(ty[0].slice(1));
      return width > 64 ? unsupported("128-bit integers") : int(width, ty[0][0] === "I");
    }
    case "Term": {
      const term = terms[ty[0] - parameterCount];
      return term?.k === "Type" ? scalarOf(term[0], terms, parameterCount) : unsupported(`the type ${term?.k ?? tyName(ty)}`);
    }
  }
  return unsupported(`the type ${ty.k}`);
}

/** Compiles every function of the last crate, with what they call in the others. */
export function compile(crates: MirFile[]): Uint8Array {
  const items = new Map<Id, Item<Fn>>();
  for (const crate of crates) for (const f of crate.functions) items.set(f.id, f);

  const indices = new Map<Id, number>();
  const queue: Item<Fn>[] = [];
  const indexOf = (id: Id): number => {
    const known = indices.get(id);
    if (known !== undefined) return known;
    const item = items.get(id) ?? unsupported(`a function that isn't in the MIR (${id})`);
    indices.set(id, queue.length);
    return queue.push(item) - 1;
  };

  const own = crates[crates.length - 1].functions;
  for (const f of own) indexOf(f.id);
  const functions: WasmFunction[] = [];
  for (let i = 0; i < queue.length; i++) {
    const { name } = queue[i];
    try {
      const compiled = new FunctionCompiler(queue[i].get(), items, indexOf).compile();
      // Drops the crate's name, so JS calls `add`, not `add::add`.
      functions.push({ ...compiled, exported: i < own.length, name: i < own.length ? name.slice(name.indexOf("::") + 2) : name });
    } catch (error) {
      if (error instanceof Unsupported) throw new Error(`${name} needs ${error.message}, which isn't supported yet`);
      throw error;
    }
  }
  return writeModule(functions);
}

class FunctionCompiler {
  fn: Fn;
  items: Map<Id, Item<Fn>>;
  indexOf: (id: Id) => number;
  code = new Code();
  types: Ty[];
  /** Where each MIR local is. MIR lists scratch locals that a body never uses, so these are made on use. */
  locals = new Map<number, number>();
  extra: ValType[] = [];
  parameterCount = 0;
  /** The wasm labels around this point. `Exit` counts only those of blocks and loops. */
  labels: boolean[] = [];

  constructor(fn: Fn, items: Map<Id, Item<Fn>>, indexOf: (id: Id) => number) {
    this.fn = fn;
    this.items = items;
    this.indexOf = indexOf;
    this.types = [...fn.parameters, ...fn.variables];
  }

  compile() {
    const { fn } = this;
    if (fn.generics.parameterCount) unsupported("generics");
    if (fn.entry.k !== "Start") unsupported("async");
    const parameters: ValType[] = [];
    fn.parameters.forEach((ty, i) => {
      const { val } = this.scalar(ty);
      if (val) this.locals.set(i, parameters.push(val) - 1);
    });
    this.parameterCount = parameters.length;
    const result = this.scalar(fn.result).val;
    this.body(fn.body);
    // A body always leaves by a `Return`, so this is never reached.
    this.code.op("unreachable");
    this.code.op("end");
    return { parameters, results: result ? [result] : [], locals: this.extra, code: this.code.bytes };
  }

  scalar(ty: Ty): Scalar {
    return scalarOf(ty, this.fn.generics.terms, this.fn.generics.parameterCount);
  }
  int(ty: Ty): Int {
    const type = this.scalar(ty);
    return type.kind === "int" ? type : unsupported(`an integer in place of ${tyName(ty)}`);
  }
  local(index: number): number {
    let at = this.locals.get(index);
    if (at === undefined) {
      at = this.parameterCount + this.extra.push(this.scalar(this.types[index]).val!) - 1;
      this.locals.set(index, at);
    }
    return at;
  }

  body(statements: Node[]) {
    for (const s of statements) this.statement(s);
  }

  nested(open: "block" | "loop" | "if", inner: () => void) {
    this.code.open(open);
    this.labels.push(open !== "if");
    inner();
    this.labels.pop();
    this.code.op("end");
  }

  statement(s: Node) {
    const { code } = this;
    switch (s.k) {
      case "Assign":
        this.rvalue(s[1]);
        return this.assign(s[0]);
      case "Call": {
        const callee = s[1].k === "Function" && !s[1][1].length ? this.items.get(s[1][0]) : undefined;
        if (!callee) return unsupported(s[1].k === "Function" ? "generic calls" : "calls through a pointer or a trait");
        for (const argument of s[2]) this.operand(argument);
        code.call(this.indexOf(callee.id));
        return this.assign(s[0]);
      }
      case "Cond":
        this.operand(s[0]);
        return this.nested("if", () => {
          this.body(s[1]);
          if (s[2].length) {
            code.op("else");
            this.body(s[2]);
          }
        });
      case "Switch":
        return this.arms(s[0], s[1], s[2]);
      case "Block":
        return this.nested("block", () => this.body(s[0]));
      case "Loop":
        // Reaching the end of a loop goes round again, and in wasm it doesn't.
        return this.nested("loop", () => {
          this.body(s[0]);
          code.br(0);
        });
      case "Exit":
        return code.br(this.depthOf(s[0]));
      case "Return":
        this.operand(s[0]);
        return code.op("return");
      case "Abort":
      case "Unreachable":
        return code.op("unreachable");
      case "Label":
        return;
    }
    unsupported(`the statement ${s.k}`);
  }

  assign(target: number) {
    if (this.scalar(this.types[target]).val) this.code.set(this.local(target));
  }

  depthOf(exit: number): number {
    for (let depth = 0; depth < this.labels.length; depth++) {
      if (this.labels[this.labels.length - 1 - depth] && exit-- === 0) return depth;
    }
    throw new Error("an exit leaves more blocks than there are");
  }

  arms(on: Node, arms: { keys: bigint[]; body: Node[] }[], otherwise: Node[]) {
    if (!arms.length) return this.body(otherwise);
    const [first, ...rest] = arms;
    const type = this.typeOf(on);
    if (type.kind !== "int") return unsupported("a switch on something other than an integer");
    first.keys.forEach((key, i) => {
      this.operand(on);
      this.constant(type, key);
      this.code.op(`${type.val}.eq`);
      if (i) this.code.op("i32.or");
    });
    if (!first.keys.length) this.code.constant("i32", 0n);
    this.nested("if", () => {
      this.body(first.body);
      this.code.op("else");
      this.arms(on, rest, otherwise);
    });
  }

  typeOf(operand: Node): Scalar {
    return this.scalar(operand.k === "Copy" ? this.types[operand[0]] : operand[0]);
  }

  /** Operands are locals or constants, so one can be written twice at no cost. */
  operand(o: Node) {
    const type = this.typeOf(o);
    if (type.kind === "unit") return;
    if (o.k === "Copy") this.code.get(this.local(o[0]));
    else this.constant(type, o[1]);
  }

  constant(type: Scalar, bits: bigint) {
    if (type.kind === "unit") return;
    if (type.kind === "int" && type.signed) bits = BigInt.asIntN(type.width, bits);
    this.code.constant(type.val, bits);
  }

  /** Brings an i32 that has bits above its type's width back into range. */
  wrap(type: Int) {
    const { width, signed } = type;
    if (width >= 32) return;
    if (!signed) {
      this.code.constant("i32", (1n << BigInt(width)) - 1n);
      this.code.op("i32.and");
    } else this.code.op(width === 8 ? "i32.extend8_s" : "i32.extend16_s");
  }

  rvalue(v: Node) {
    const { code } = this;
    switch (v.k) {
      case "Operand": return this.operand(v[0]);
      // Gives a NaN its bits. In wasm it has some already.
      case "ChooseBits": return this.operand(v[1]);
      case "Unary": return this.unary(v[0], this.scalar(v[1]), v[2]);
      case "Binary": return this.binary(v[0], this.scalar(v[1]), v[2], v[3]);
      case "Cast": case "TruncatingCast": case "SaturatingCast": case "RoundingCast": {
        const [from, to, value] = v.k === "RoundingCast" ? [v[1], v[2], v[3]] : [v[0], v[1], v[2]];
        this.operand(value);
        return this.cast(v.k, this.scalar(from), this.scalar(to));
      }
      case "BitCast": {
        const from = this.scalar(v[0]).val, to = this.scalar(v[1]).val;
        this.operand(v[2]);
        if (from !== to) code.op(`${to}.reinterpret_${from}` as Op);
        return;
      }
    }
    unsupported(`the expression ${v.k}`);
  }

  cast(how: string, from: Scalar, to: Scalar) {
    const { code } = this;
    if (from.kind === "unit" || to.kind === "unit") return unsupported("a cast of ()");
    if (from.kind === "float" && to.kind === "float") {
      if (from.val !== to.val) code.op(to.val === "f32" ? "f32.demote_f64" : "f64.promote_f32");
    } else if (from.kind === "int" && to.kind === "float") {
      code.op(`${to.val}.convert_${from.val}_${from.signed ? "s" : "u"}` as Op);
    } else if (from.kind === "float" && to.kind === "int") {
      if (how === "SaturatingCast" && to.width < 32) return unsupported("a saturating cast to a small integer");
      code.truncSat(to.val, from.val, to.signed);
    } else if (from.kind === "int" && to.kind === "int") {
      if (how === "SaturatingCast") return unsupported("a saturating cast between integers");
      if (from.val === "i32" && to.val === "i64") code.op(from.signed ? "i64.extend_i32_s" : "i64.extend_i32_u");
      if (from.val === "i64" && to.val === "i32") code.op("i32.wrap_i64");
      if (how === "TruncatingCast") this.wrap(to);
    }
  }

  unary(op: Node, type: Scalar, a: Node) {
    const { code } = this;
    if (type.kind === "unit") return unsupported("an operator on ()");
    if (type.kind === "float") {
      this.operand(a);
      if (op.k === "IsNan") {
        this.operand(a);
        return code.op(`${type.val}.ne`);
      }
      const whole: Record<string, string> = { TowardZero: "trunc", TowardNegative: "floor", TowardPositive: "ceil", TiesEven: "nearest" };
      const name = op.k === "ToWhole" ? whole[op[1]] : ({ Neg: "neg", Abs: "abs", Sqrt: "sqrt" } as Record<string, string>)[op.k];
      return name ? code.op(`${type.val}.${name}` as Op) : unsupported(`${op.k} on a float`);
    }
    const { val, width } = type;
    if (op.k === "Neg") {
      code.constant(val, 0n);
      this.operand(a);
      return code.op(`${val}.sub`);
    }
    this.operand(a);
    if (op.k === "Not") {
      code.constant(val, type.width === 1 ? 1n : -1n);
      code.op(`${val}.xor`);
      return this.wrap(type);
    }
    if (width === 32 || width === 64) {
      const name = ({ LeadingZeros: "clz", TrailingZeros: "ctz", CountOnes: "popcnt" } as Record<string, string>)[op.k];
      if (name) return code.op(`${val}.${name}` as Op);
    }
    unsupported(`${op.k} on ${width}-bit integers`);
  }

  binary(op: Node, type: Scalar, a: Node, b: Node) {
    const { code } = this;
    if (type.kind === "unit") return unsupported("an operator on ()");
    const { val } = type;
    const sign = type.kind === "int" ? (type.signed ? "_s" : "_u") : "";
    const both = (name: string) => {
      this.operand(a);
      this.operand(b);
      code.op(`${val}.${name}` as Op);
    };
    const [mode] = [op[0]];

    switch (op.k) {
      case "Eq": case "Ne":
        return both(op.k.toLowerCase());
      case "Lt": case "Le": case "Gt": case "Ge":
        return both(op.k.toLowerCase() + sign);
      case "ThreeWay":
        both("gt" + sign);
        both("lt" + sign);
        return code.op("i32.sub");
      case "Min": case "Max":
        // `select` takes the first if the test holds.
        this.operand(b);
        this.operand(a);
        both((op.k === "Min" ? "gt" : "lt") + sign);
        if (type.kind === "float") {
          this.operand(a);
          this.operand(a);
          code.op(`${type.val}.ne`);
          code.op("i32.or");
        }
        return code.op("select");
    }

    if (type.kind === "float") {
      const names: Record<string, string> = { Add: "add", Sub: "sub", Mul: "mul", Div: "div", Minimum: "min", Maximum: "max", CopySign: "copysign" };
      return names[op.k] ? both(names[op.k]) : unsupported(`${op.k} on floats`);
    }

    if (mode === "Saturating") return unsupported("saturating arithmetic");
    switch (op.k) {
      case "Add": case "Sub": case "Mul":
        both(op.k.toLowerCase());
        // A strict operation never overflows: the prover has to show that, so it needs no wrap.
        return mode === "Wrapping" ? this.wrap(type) : undefined;
      case "Div":
        // wasm traps on MIN / -1, where a wrapping division gives MIN.
        if (mode === "Wrapping" && type.signed) return unsupported("a wrapping signed division");
        return both("div" + sign);
      case "Rem":
        return both("rem" + sign);
      case "BitAnd": return both("and");
      case "BitOr": return both("or");
      case "BitXor": return both("xor");
      case "Shl": case "Shr": case "RotateLeft": case "RotateRight": {
        const isRotate = op.k.startsWith("Rotate");
        if (isRotate && type.width < 32) return unsupported("rotating a small integer");
        this.operand(a);
        this.operand(b);
        const amount = this.typeOf(b);
        if (amount.val === "i32" && val === "i64") code.op("i64.extend_i32_u");
        if (amount.val === "i64" && val === "i32") code.op("i32.wrap_i64");
        // wasm takes the amount modulo 32 or 64 itself.
        if (type.width < 32) {
          code.constant("i32", BigInt(type.width - 1));
          code.op("i32.and");
        }
        const names: Record<string, string> = { Shl: "shl", Shr: "shr" + sign, RotateLeft: "rotl", RotateRight: "rotr" };
        code.op(`${val}.${names[op.k]}` as Op);
        return op.k === "Shl" ? this.wrap(type) : undefined;
      }
    }
    unsupported(`the operator ${op.k}`);
  }
}
