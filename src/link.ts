// Collects what a program needs, starting from its exports: functions for each set of types,
// statics, tables of methods, and imports.

import { FunctionCompiler } from "./compile.ts";
import { Emitter } from "./emit.ts";
import type { Fn, Id, MirFile, Node } from "./mir.ts";
import { ENDLESS, OtherTable, Program, Unsupported, unsupported, type Concrete } from "./types.ts";
import { Code, typeKey, writeModule, type FunctionType, type ValType, type WasmFunction } from "./wasm.ts";

export type Options = {
  /** Exports every function of the last crate that isn't generic, by its path in the crate. */
  exportAll?: boolean;
  stackSize?: number;
  /**
   * Whether the program gets shared memory, so that it can start threads and wait for sockets. If this
   * is left out, one that could do either gets it, and any other is a plain module.
   */
  threads?: boolean;
  /** The most memory that a program with threads can take, in bytes. It has to be known from the start. */
  maxMemory?: number;
  /** Whether to use wasm's vectors, which every browser has since 2023. If not, each lane is a number of its own. */
  simd?: boolean;
  /** Whether the file says what its functions are called, which errors and profilers show. */
  names?: boolean;
};
export type Compiled = {
  bytes: Uint8Array;
  /** Functions that need something this compiler lacks. Calling one traps. */
  missing: { name: string; needs: string }[];
  functionCount: number;
  /** Whether it has shared memory, and so needs a host with threads. */
  threads: boolean;
};
/** What the section named `rattle` tells a host. */
export type Notes = {
  /** Where the program's arguments and environment are looked for, if it does. */
  inputs?: number;
  threads?: { pages: number; maxPages: number; stackTop: number; stackSize: number; localsSize: number; localsAlign: number };
};

type Import = FunctionType & { module: string; name: string };
/** A function whose calls get their numbers once every import is known. */
export type Built = Omit<WasmFunction, "code"> & { code: () => number[] };
type Made = { index: number; name: string; type: FunctionType; build: () => Built };
type Header = { symbol: string; isExport: boolean };

/** Where a table of methods has its parts. Every slot is a word. */
export const TABLE = { size: 0, align: 8, part: (i: number) => 16 + 24 * i, constant: (i: number) => 24 + 24 * i, method: (i: number) => 32 + 24 * i };

/** The static that std reads a program's arguments from. A native program's runtime defines it. */
const INPUTS = (2001).toString(16).padStart(16, "0");
const RUNTIME = "ygg_runtime::";
const TYPE_OVERFLOW = 3;
const PAGE = 65536;
/** System calls that wait for something outside. Only a host with threads can let a program wait. */
const NEEDS_THREADS = /^(socket|accept|connect|poll|ppoll|recv)/;
const GUARD = 1024; // Nothing is at the lowest addresses, so a null pointer finds zeros.

/** The module has to be made again, with shared memory. */
class NeedsThreads extends Error {}

export class Linker {
  program: Program;
  imports: Import[] = [];
  missing: { name: string; needs: string }[] = [];
  types: FunctionType[] = [];
  private typeIndices = new Map<string, number>();
  private made: Made[] = [];
  private instances = new Map<string, Made>();
  private table: Made[] = [];
  private slots = new Map<Made, number>();
  private statics = new Map<Id, number>();
  private tables = new Map<Concrete, number>();
  private jobs: (() => void)[] = [];
  private data: { at: number; bytes: Uint8Array }[] = [];
  private dataEnd: number;
  private headers = new Map<string, Header>();
  private runtimeIds = new Map<string, Id>();
  stackTop: number;
  /** Whether the memory is shared, and thread locals are in a block for each thread. */
  readonly shared: boolean;
  private mayStartOver: boolean;
  private locals = new Map<Id, number>();
  private localsSize = 0;
  private localsAlign = 16;
  private inputsAt: number | undefined;

  /** Tables that an earlier try found, by trait. */
  private expected: Map<Id, Set<Concrete>>;
  /** For each trait whose tables some code tells apart, how many it knew of. */
  private asked = new Map<Id, number>();
  private byTrait = new Map<Id, Set<Concrete>>();

  constructor(crates: MirFile[], options: Options, program: Program, expected: Map<Id, Set<Concrete>>) {
    this.program = program;
    this.expected = expected;
    this.shared = options.threads ?? false;
    this.mayStartOver = options.threads === undefined;
    if (this.shared) this.stackOverflow = this.import("rattle", "abort", { parameters: ["i32"], results: [] });
    this.stackTop = GUARD + (options.stackSize ?? 1 << 20);
    this.dataEnd = this.stackTop;
    for (const crate of crates) {
      for (const f of crate.functions) if (f.name.startsWith(RUNTIME)) this.runtimeIds.set(f.name.slice(RUNTIME.length), f.id);
      // `foreign` lists what a crate imports, and the last one may only export.
      if (crate.foreign.length || crate === crates[crates.length - 1]) this.readHeaders(crate);
    }
  }

  /** Stops the program. Only a module with threads checks its stack, since there one could grow into another. */
  stackOverflow: (() => number) | null = null;

  /** Says that the program has something that only shared memory allows. */
  needThreads() {
    if (this.mayStartOver) throw new NeedsThreads();
  }
  systemCall(name: string, type: FunctionType): () => number {
    if (NEEDS_THREADS.test(name)) this.needThreads();
    return this.import("rattle", name, type);
  }

  /** A crate describes each foreign function in a static: a hash, its path, what it is and its symbol. */
  private readHeaders(crate: MirFile) {
    for (const item of crate.declarations) {
      if (!item.name.startsWith("generated_")) continue;
      const declaration = item.get().item;
      const bytes = declaration.k === "Static" && declaration[0].initial[2];
      if (!(bytes instanceof Uint8Array) || bytes.length < 12) continue;
      const word = (at: number) => new TextDecoder().decode(bytes.subarray(at + 1, at + 1 + bytes[at]));
      const path = word(8);
      const kindAt = 9 + bytes[8];
      if (path.includes("::") && kindAt + 2 < bytes.length) {
        this.headers.set(path, { isExport: bytes[kindAt] !== 0, symbol: word(kindAt + 2) });
      }
    }
  }

  // ---- Functions

  /** Every module function comes after the imports, whose number isn't known until the end. */
  private indexLater = (made: Made) => () => this.imports.length + made.index;

  private add(key: string, name: string, type: FunctionType, build: () => Built): Made {
    let made = this.instances.get(key);
    if (!made) {
      if (this.made.length > 50_000) throw new Error(`there is no end to the copies of ${name}`);
      made = { index: this.made.length, name, type, build };
      this.made.push(made);
      this.instances.set(key, made);
    }
    return made;
  }

  private instance(id: Id, args: Concrete[]): Made {
    const key = `${id}(${args.map((a) => a.number).join()})`;
    const known = this.instances.get(key);
    if (known) return known;
    const item = this.program.functions.get(id) ?? unsupported(`a function that isn't in the MIR (${id})`);
    const fn = item.get();
    const type = this.signature(fn, args);
    return this.add(key, item.name, type, () => {
      try {
        return { ...new FunctionCompiler(this, fn, args).compile(), ...type, name: item.name };
      } catch (error) {
        // What is only reached with a table that doesn't fit never runs.
        if (error instanceof NeedsThreads) throw error;
        if (!(error instanceof Unsupported || error instanceof OtherTable)) throw new Error(`in ${item.name}: ${(error as Error).stack}`);
        this.missing.push({ name: item.name, needs: error.message });
        const abort = this.import("rattle", "abort", { parameters: ["i32"], results: [] });
        const code = new Code();
        if (error.message === ENDLESS) {
          code.constant("i32", BigInt(TYPE_OVERFLOW));
          code.call(abort);
        }
        code.op("unreachable");
        code.op("end");
        return { ...type, name: item.name, locals: [], code: () => code.finish() };
      }
    });
  }
  /** What to call for this function with these generic arguments. */
  function(id: Id, args: Concrete[]): () => number {
    return this.indexLater(this.instance(id, args));
  }
  runtime(name: string): () => number {
    const id = this.runtimeIds.get(name);
    if (!id) throw new Error(`the runtime has no ${name}`);
    return this.function(id, []);
  }

  /** Checks that a call is one that the function takes. */
  checkCall(id: Id, args: Concrete[], given: Concrete[], result: Concrete) {
    const fn = this.program.functions.get(id)?.get();
    if (!fn) return;
    const env = this.program.env(fn.generics.terms, args);
    const agree = fn.parameters.length === given.length && fn.parameters.every((it, i) => this.program.concrete(it, env) === given[i]);
    if (!agree || this.program.concrete(fn.result, env) !== result) throw new OtherTable("a call with other types");
  }

  signature(fn: Fn, args: Concrete[]): FunctionType {
    const env = this.program.env(fn.generics.terms, args);
    return this.typeOfCall(fn.parameters.map((it) => this.program.concrete(it, env)), this.program.concrete(fn.result, env));
  }
  /** A value that is kept in memory is passed by its address, and a result's address comes first. */
  typeOfCall(parameters: Concrete[], result: Concrete): FunctionType {
    const out = this.program.flat(result);
    return {
      parameters: [...(out ? [] : ["i32" as const]), ...parameters.flatMap((it): ValType[] => this.program.flat(it)?.leaves ?? ["i32"])],
      results: out?.leaves ?? [],
    };
  }
  typeIndex(type: FunctionType): number {
    const key = typeKey(type);
    let index = this.typeIndices.get(key);
    if (index === undefined) this.typeIndices.set(key, (index = this.types.push(type) - 1));
    return index;
  }

  /** The number that a pointer to this function holds. */
  private slot(made: Made): number {
    let slot = this.slots.get(made);
    if (slot === undefined) this.slots.set(made, (slot = this.table.push(made)));
    return slot;
  }
  functionPointer(id: Id, args: Concrete[]): number {
    return this.slot(this.instance(id, args));
  }

  helper(kind: "load" | "store", ty: Concrete): () => number {
    const { leaves } = this.program.flat(ty)!;
    const type: FunctionType = kind === "load" ? { parameters: ["i32"], results: leaves } : { parameters: ["i32", ...leaves], results: [] };
    return this.indexLater(this.add(`${kind} ${ty.key}`, `${kind} an enum`, type, () => {
      const emitter = new Emitter(this);
      emitter.emitHelper(kind, ty);
      return { ...type, name: `${kind} ${this.nameOf(ty)}`, locals: emitter.extra, code: () => emitter.code.finish() };
    }));
  }
  nameOf(ty: Concrete): string {
    return this.program.declarations.get(ty.id)?.name ?? ty.scalar ?? ty.k;
  }

  import(module: string, name: string, type: FunctionType): () => number {
    let index = this.imports.findIndex((it) => it.module === module && it.name === name);
    if (index < 0) index = this.imports.push({ module, name, ...type }) - 1;
    return () => index;
  }

  /** Which of a value's leaves JS sees as an address, which is a 32-bit number there. */
  private addresses(ty: Concrete): boolean[] {
    const flat = this.program.flat(ty);
    if (!flat) return [false];
    if (ty.k === "scalar") return flat.leaves.map(() => ["Usize", "Isize", "RawPointer", "NonNull"].includes(ty.scalar));
    if (ty.k === "uninit" || this.program.variantCount(ty) > 1) return flat.leaves.map(() => false);
    return this.program.variants(ty).flat().flatMap((it) => this.addresses(it));
  }
  /** As JS sees a function: an address or a `usize` is a plain number, and not a `BigInt`. */
  private forJs(fn: Fn) {
    const env = this.program.env(fn.generics.terms, []);
    const parameters = fn.parameters.map((it) => this.program.concrete(it, env));
    const result = this.program.concrete(fn.result, env);
    const inner = this.typeOfCall(parameters, result);
    const inAddress = [...(this.program.flat(result) ? [] : [false]), ...parameters.flatMap((it) => this.addresses(it))];
    const outAddress = this.program.flat(result) ? this.addresses(result) : [];
    const outer: FunctionType = {
      parameters: inner.parameters.map((it, i) => (inAddress[i] ? "i32" : it)),
      results: inner.results.map((it, i) => (outAddress[i] ? "i32" : it)),
    };
    return { inner, outer, inAddress, outAddress };
  }

  /** Writes the function that calls JS. In MIR it calls an id that has no function. */
  callForeign(from: Emitter, fn: Fn, pushArguments: () => void) {
    const { inner, outer, inAddress, outAddress } = this.forJs(fn);
    const header = this.headers.get(fn.name) ?? unsupported(fn.name.startsWith("alloc::alloc::") ? "an allocator, which a crate gets by having a `main`" : `a foreign function without a header (${fn.name})`);
    const locals = inner.parameters.map((it) => from.temp(it));
    pushArguments();
    from.setAll(locals);
    locals.forEach((it, i) => {
      from.code.get(it);
      if (inAddress[i]) from.code.op("i32.wrap_i64");
    });
    from.code.call(this.import("env", header.symbol, outer));
    if (outAddress.length === 1 && outAddress[0]) from.code.op("i64.extend_i32_u");
    else if (outAddress.some((it) => it)) unsupported("a foreign function that returns several addresses");
  }

  private exportedForJs(id: Id): () => number {
    const fn = this.program.functions.get(id)!.get();
    const { inner, outer, inAddress, outAddress } = this.forJs(fn);
    if (typeKey(inner) === typeKey(outer)) return this.function(id, []);
    return this.indexLater(this.add(`js ${id}`, `${fn.name} for JS`, outer, () => {
      const emitter = new Emitter(this);
      emitter.parameterCount = outer.parameters.length;
      outer.parameters.forEach((_, i) => {
        emitter.code.get(i);
        if (inAddress[i]) emitter.code.op("i64.extend_i32_u");
      });
      emitter.code.call(this.function(id, []));
      const locals = inner.results.map((it) => emitter.temp(it));
      emitter.setAll(locals);
      locals.forEach((it, i) => {
        emitter.code.get(it);
        if (outAddress[i]) emitter.code.op("i32.wrap_i64");
      });
      emitter.code.op("end");
      return { ...outer, name: `${fn.name} for JS`, locals: emitter.extra, code: () => emitter.code.finish() };
    }));
  }

  // ---- Memory

  private allocate(size: number, align: number): number {
    const at = Math.ceil(this.dataEnd / align) * align;
    // Two statics never share an address, even if they are empty.
    this.dataEnd = at + Math.max(size, 1);
    return at;
  }

  static(id: Id): number {
    let at = this.statics.get(id);
    if (at !== undefined) return at;
    if (id === INPUTS) {
      this.statics.set(id, (at = this.inputs()));
      return at;
    }
    const item = this.program.declarations.get(id)?.get().item ?? unsupported(`a static that isn't in the MIR (${id})`);
    const own = item[0];
    const env = this.program.env(own.terms, []);
    const ty = this.program.concrete(own.ty, env);
    const { size, align } = this.program.layout(ty);
    at = this.allocate(size, align);
    this.statics.set(id, at);
    if (item.k === "Static") this.jobs.push(() => this.fill(at!, size, (to) => this.writeConstant(own.initial, env, to, 0)));
    return at;
  }

  /** The arguments and environment, which are empty: where each part of them starts and ends. */
  private inputs(): number {
    const at = this.allocate(64, 8);
    this.inputsAt = at;
    const list = at + 48;
    this.fill(at, 64, (to) => [list, list, list, list, list + 8, list + 16].forEach((it, i) => to.setBigUint64(8 * i, BigInt(it), true)));
    return at;
  }

  /** Where a thread local is in each thread's block, which starts out as zeros. */
  threadLocal(id: Id): number {
    let at = this.locals.get(id);
    if (at !== undefined) return at;
    const item = this.program.declarations.get(id)?.get().item ?? unsupported(`a thread local that isn't in the MIR (${id})`);
    const { size, align } = this.program.layout(this.program.concrete(item[0].ty, this.program.env(item[0].terms, [])));
    at = Math.ceil(this.localsSize / align) * align;
    this.localsSize = at + Math.max(size, 1);
    this.localsAlign = Math.max(this.localsAlign, align);
    this.locals.set(id, at);
    return at;
  }

  private fill(at: number, size: number, write: (to: DataView) => void) {
    const bytes = new Uint8Array(size);
    write(new DataView(bytes.buffer));
    if (bytes.some((it) => it)) this.data.push({ at, bytes });
  }

  private writeNumber(to: DataView, at: number, size: number, bits: bigint) {
    for (let i = 0; i < size; i++) to.setUint8(at + i, Number((bits >> BigInt(8 * i)) & 255n));
  }

  private writeConstant(constant: Node, env: { get(i: number): Concrete }, to: DataView, at: number) {
    const { program } = this;
    switch (constant.k) {
      case "Scalar": {
        const ty = program.concrete(constant[0], env);
        return this.writeNumber(to, at, program.layout(ty).size, constant[1]);
      }
      case "Aggregate": {
        const ty = program.concrete(constant[0], env);
        if (constant[2] instanceof Uint8Array) {
          if (ty.k === "array") return constant[2].forEach((byte: number, i: number) => to.setUint8(at + i, byte));
          return [...constant[2]].forEach((byte, i) => to.setUint8(at + program.field(ty, constant[1], i).offset, byte));
        }
        constant[2].forEach((it: Node, i: number) => this.writeConstant(it, env, to, at + program.field(ty, constant[1], i).offset));
        if (ty.k !== "named") return;
        const layout = program.layout(ty);
        const tag = layout.tags[constant[1]];
        if (tag != null) this.writeNumber(to, at + layout.tagStart, layout.tagSize, tag);
        return;
      }
      case "Repeat": {
        const ty = program.concrete(constant[0], env);
        const { size } = program.layout(ty.of!);
        for (let i = 0; i < Number(constant[1]) && size; i++) this.writeConstant(constant[2], env, to, at + i * size);
        return;
      }
      case "Function":
        return to.setBigUint64(at, BigInt(this.functionPointer(constant[0], constant[1].map((i: number) => env.get(i)))), true);
      case "Table":
        return to.setBigUint64(at, BigInt(this.witnessTable(env.get(constant[0]))), true);
      case "Static":
        return to.setBigUint64(at, BigInt(this.static(constant[0])) + constant[1], true);
    }
  }

  /** What a `dyn` points to: a type's size and alignment, or an impl's parts, constants and methods. */
  witnessTable(of: Concrete): number {
    let at = this.tables.get(of);
    if (at !== undefined) return at;
    const { program } = this;
    if (of.k !== "witness") {
      at = this.allocate(16, 8);
      this.tables.set(of, at);
      const { size, align } = program.layout(of);
      this.fill(at, 16, (to) => {
        to.setBigUint64(TABLE.size, BigInt(size), true);
        to.setBigUint64(TABLE.align, BigInt(align), true);
      });
      return at;
    }
    const { trait, parts, constants, methods } = program.impl(of);
    if (!this.byTrait.has(trait)) this.byTrait.set(trait, new Set());
    this.byTrait.get(trait)!.add(of);
    const size = 16 + 24 * Math.max(parts.length, constants.length, methods.length);
    at = this.allocate(size, 8);
    this.tables.set(of, at);
    this.jobs.push(() => this.fill(at!, size, (to) => {
      const put = (offset: number, value: number) => to.setBigUint64(offset, BigInt(value), true);
      parts.forEach((_: number, i: number) => {
        const part = program.part(of, i);
        if (part.k !== "const") put(TABLE.part(i), this.witnessTable(part));
      });
      constants.forEach((_: Node, i: number) => {
        const constant = program.constantOf(of, i);
        put(TABLE.constant(i), "static" in constant ? this.static(constant.static) : this.word(constant.value));
      });
      methods.forEach((_: Node, i: number) => {
        const { id, args } = program.method(of, trait, i);
        // A generic method isn't in the table, since it needs more arguments.
        if (program.functions.get(id)?.get().generics.parameterCount === args.length) put(TABLE.method(i), this.functionPointer(id, args));
      });
    }));
    return at;
  }
  /**
   * Every witness that a table of this trait can hold. Code that opens a table is copied for each.
   * One may turn up after that code is compiled, and then the program is compiled again.
   */
  candidates(trait: Id): Concrete[] {
    for (const it of this.expected.get(trait) ?? []) this.witnessTable(it);
    const all = [...(this.byTrait.get(trait) ?? [])];
    this.asked.set(trait, Math.min(all.length, this.asked.get(trait) ?? Infinity));
    return all;
  }
  /** The tables of every trait that has more than some code knew of, or `null` if none has. */
  unexpected(): Map<Id, Set<Concrete>> | null {
    return [...this.asked].some(([trait, count]) => (this.byTrait.get(trait)?.size ?? 0) > count) ? this.byTrait : null;
  }

  /** Memory that holds one number, for a const argument that is read through a table. */
  private word(value: bigint): number {
    const at = this.allocate(8, 8);
    this.fill(at, 8, (to) => to.setBigUint64(0, value, true));
    return at;
  }

  // ---- The whole module

  finish(crate: MirFile, options: Options): Compiled {
    const exports: [string, () => number][] = [];
    for (const f of crate.functions) {
      const header = this.headers.get(f.name);
      const path = f.name.slice(f.name.indexOf("::") + 2);
      if (header?.isExport) exports.push([header.symbol, this.exportedForJs(f.id)]);
      else if (path === "main") exports.push(["main", this.function(f.id, [])]);
      else if (options.exportAll && !header && !f.get().generics.parameterCount) exports.push([path, this.function(f.id, [])]);
    }
    const functions: Built[] = [];
    while (functions.length < this.made.length || this.jobs.length) {
      if (functions.length < this.made.length) functions.push(this.made[functions.length].build());
      else this.jobs.pop()!();
    }
    if (this.shared) {
      exports.push(["initialize", () => this.imports.length + functions.length - 1]);
      functions.push(this.initialize());
    }
    const at = (made: Made) => this.imports.length + made.index;
    const pages = Math.ceil(this.dataEnd / PAGE);
    const shared = this.shared ? { maxPages: Math.min(65536, Math.max(pages, Math.ceil((options.maxMemory ?? 1 << 30) / PAGE))) } : null;
    const notes: Notes = {};
    if (this.inputsAt !== undefined) notes.inputs = this.inputsAt;
    if (shared) notes.threads = { pages, maxPages: shared.maxPages, stackTop: this.stackTop, stackSize: this.stackTop - GUARD, localsSize: this.localsSize, localsAlign: this.localsAlign };
    const bytes = writeModule({
      types: this.types, imports: this.imports,
      functions: functions.map((it) => ({ ...it, code: it.code() })),
      table: this.table.map(at), exports: exports.map(([name, index]) => [name, index()]),
      stackTop: this.stackTop, data: this.data, dataEnd: this.dataEnd,
      shared, notes: Object.keys(notes).length ? notes : null, hasNames: options.names ?? true,
    });
    return { bytes, missing: this.missing, functionCount: functions.length, threads: this.shared };
  }

  /** Every thread has the module for itself, so the data can't go to memory by itself as each one starts. */
  private initialize(): Built {
    const code = new Code();
    this.data.forEach(({ at, bytes }, segment) => {
      for (const it of [at, 0, bytes.length]) code.constant("i32", BigInt(it));
      code.memoryInit(segment);
    });
    code.op("end");
    return { parameters: [], results: [], name: "initialize", locals: [], code: () => code.finish() };
  }
}

/** Compiles what the last crate exports, and all that it uses in the others. */
export function compile(crates: MirFile[], options: Options = {}): Compiled {
  const program = new Program(crates, options.simd);
  let expected = new Map<Id, Set<Concrete>>(), { threads } = options;
  for (let tries = 0; tries < 20; tries++) {
    const linker = new Linker(crates, { ...options, threads }, program, expected);
    let compiled: Compiled;
    try {
      compiled = linker.finish(crates[crates.length - 1], options);
    } catch (error) {
      if (!(error instanceof NeedsThreads)) throw error;
      threads = true;
      continue;
    }
    const more = linker.unexpected();
    if (!more) return compiled;
    expected = more;
  }
  throw new Error("each copy of the program needs another table of methods");
}
