// The parts of wasm's binary format that the compiler writes.

import { merge } from "./merge.ts";
import { encode, tidy, type Tidied } from "./tidy.ts";

export type ValType = "i32" | "i64" | "f32" | "f64" | "v128";
export const VAL: Record<ValType, number> = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b };

export function unsigned(n: number | bigint): number[] {
  let rest = BigInt(n);
  const out: number[] = [];
  do {
    const byte = Number(rest & 127n);
    rest >>= 7n;
    out.push(rest ? byte | 128 : byte);
  } while (rest);
  return out;
}

export function signed(n: bigint): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = Number(n & 127n);
    n >>= 7n;
    const isLast = (n === 0n && !(byte & 64)) || (n === -1n && !!(byte & 64));
    out.push(isLast ? byte : byte | 128);
    if (isLast) return out;
  }
}

const OPS = {
  unreachable: 0x00, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, return: 0x0f, call: 0x10,
  drop: 0x1a, select: 0x1b, "local.get": 0x20, "local.set": 0x21, "local.tee": 0x22, "global.get": 0x23, "global.set": 0x24,
  "i32.eqz": 0x45, "i32.eq": 0x46, "i32.ne": 0x47, "i32.lt_s": 0x48, "i32.lt_u": 0x49, "i32.gt_s": 0x4a, "i32.gt_u": 0x4b,
  "i32.le_s": 0x4c, "i32.le_u": 0x4d, "i32.ge_s": 0x4e, "i32.ge_u": 0x4f,
  "i64.eqz": 0x50, "i64.eq": 0x51, "i64.ne": 0x52, "i64.lt_s": 0x53, "i64.lt_u": 0x54, "i64.gt_s": 0x55, "i64.gt_u": 0x56,
  "i64.le_s": 0x57, "i64.le_u": 0x58, "i64.ge_s": 0x59, "i64.ge_u": 0x5a,
  "f32.eq": 0x5b, "f32.ne": 0x5c, "f32.lt": 0x5d, "f32.gt": 0x5e, "f32.le": 0x5f, "f32.ge": 0x60,
  "f64.eq": 0x61, "f64.ne": 0x62, "f64.lt": 0x63, "f64.gt": 0x64, "f64.le": 0x65, "f64.ge": 0x66,
  "i32.clz": 0x67, "i32.ctz": 0x68, "i32.popcnt": 0x69, "i32.add": 0x6a, "i32.sub": 0x6b, "i32.mul": 0x6c,
  "i32.div_s": 0x6d, "i32.div_u": 0x6e, "i32.rem_s": 0x6f, "i32.rem_u": 0x70, "i32.and": 0x71, "i32.or": 0x72,
  "i32.xor": 0x73, "i32.shl": 0x74, "i32.shr_s": 0x75, "i32.shr_u": 0x76, "i32.rotl": 0x77, "i32.rotr": 0x78,
  "i64.clz": 0x79, "i64.ctz": 0x7a, "i64.popcnt": 0x7b, "i64.add": 0x7c, "i64.sub": 0x7d, "i64.mul": 0x7e,
  "i64.div_s": 0x7f, "i64.div_u": 0x80, "i64.rem_s": 0x81, "i64.rem_u": 0x82, "i64.and": 0x83, "i64.or": 0x84,
  "i64.xor": 0x85, "i64.shl": 0x86, "i64.shr_s": 0x87, "i64.shr_u": 0x88, "i64.rotl": 0x89, "i64.rotr": 0x8a,
  "f32.abs": 0x8b, "f32.neg": 0x8c, "f32.ceil": 0x8d, "f32.floor": 0x8e, "f32.trunc": 0x8f, "f32.nearest": 0x90,
  "f32.sqrt": 0x91, "f32.add": 0x92, "f32.sub": 0x93, "f32.mul": 0x94, "f32.div": 0x95, "f32.min": 0x96,
  "f32.max": 0x97, "f32.copysign": 0x98,
  "f64.abs": 0x99, "f64.neg": 0x9a, "f64.ceil": 0x9b, "f64.floor": 0x9c, "f64.trunc": 0x9d, "f64.nearest": 0x9e,
  "f64.sqrt": 0x9f, "f64.add": 0xa0, "f64.sub": 0xa1, "f64.mul": 0xa2, "f64.div": 0xa3, "f64.min": 0xa4,
  "f64.max": 0xa5, "f64.copysign": 0xa6,
  "i32.wrap_i64": 0xa7, "i64.extend_i32_s": 0xac, "i64.extend_i32_u": 0xad,
  "f32.convert_i32_s": 0xb2, "f32.convert_i32_u": 0xb3, "f32.convert_i64_s": 0xb4, "f32.convert_i64_u": 0xb5,
  "f32.demote_f64": 0xb6, "f64.convert_i32_s": 0xb7, "f64.convert_i32_u": 0xb8, "f64.convert_i64_s": 0xb9,
  "f64.convert_i64_u": 0xba, "f64.promote_f32": 0xbb,
  "i32.reinterpret_f32": 0xbc, "i64.reinterpret_f64": 0xbd, "f32.reinterpret_i32": 0xbe, "f64.reinterpret_i64": 0xbf,
  "i32.extend8_s": 0xc0, "i32.extend16_s": 0xc1,
} as const;
export type Op = keyof typeof OPS;

const TRUNC_SAT = ["i32_f32_s", "i32_f32_u", "i32_f64_s", "i32_f64_u", "i64_f32_s", "i64_f32_u", "i64_f64_s", "i64_f64_u"];

/** Operations on vectors that take only values from the stack: their numbers, and how many they take. */
const VECTOR_OPS: Record<string, [number: number, pops: number]> = {
  "i8x16.swizzle": [14, 2], "i8x16.splat": [15, 1], "i16x8.splat": [16, 1], "i32x4.splat": [17, 1], "i64x2.splat": [18, 1], "f32x4.splat": [19, 1], "f64x2.splat": [20, 1],
  "v128.not": [77, 1], "v128.and": [78, 2], "v128.andnot": [79, 2], "v128.or": [80, 2], "v128.xor": [81, 2], "v128.bitselect": [82, 3],
  "i8x16.bitmask": [100, 1], "i16x8.bitmask": [132, 1], "i32x4.bitmask": [164, 1], "i64x2.bitmask": [196, 1], "i8x16.popcnt": [98, 1],
  "f32x4.ceil": [103, 1], "f32x4.floor": [104, 1], "f32x4.trunc": [105, 1], "f32x4.nearest": [106, 1],
  "f64x2.ceil": [116, 1], "f64x2.floor": [117, 1], "f64x2.trunc": [122, 1], "f64x2.nearest": [148, 1],
  "i32x4.trunc_sat_f32x4_s": [248, 1], "i32x4.trunc_sat_f32x4_u": [249, 1], "f32x4.convert_i32x4_s": [250, 1], "f32x4.convert_i32x4_u": [251, 1],
};
const inOrder = (shape: string, first: number, names: string, pops: number) => names.split(" ").forEach((it, i) => it !== "-" && (VECTOR_OPS[`${shape}.${it}`] = [first + i, pops]));
const COMPARISONS = "eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u";
inOrder("i8x16", 35, COMPARISONS, 2), inOrder("i16x8", 45, COMPARISONS, 2), inOrder("i32x4", 55, COMPARISONS, 2), inOrder("i64x2", 214, "eq ne lt_s gt_s le_s ge_s", 2);
inOrder("f32x4", 65, "eq ne lt gt le ge", 2), inOrder("f64x2", 71, "eq ne lt gt le ge", 2);
inOrder("i8x16", 107, "shl shr_s shr_u add add_sat_s add_sat_u sub sub_sat_s sub_sat_u", 2), inOrder("i8x16", 118, "min_s min_u max_s max_u", 2);
inOrder("i16x8", 139, "shl shr_s shr_u add add_sat_s add_sat_u sub sub_sat_s sub_sat_u - mul min_s min_u max_s max_u", 2);
inOrder("i32x4", 171, "shl shr_s shr_u add - - sub - - - mul min_s min_u max_s max_u", 2), inOrder("i64x2", 203, "shl shr_s shr_u add - - sub - - - mul", 2);
["i8x16", "i16x8", "i32x4", "i64x2"].forEach((it, i) => inOrder(it, 96 + 32 * i, "abs neg", 1));
inOrder("f32x4", 224, "abs neg - sqrt", 1), inOrder("f32x4", 228, "add sub mul div min max", 2);
inOrder("f64x2", 236, "abs neg - sqrt", 1), inOrder("f64x2", 240, "add sub mul div min max", 2);
[["i16x8", "i8x16"], ["i32x4", "i16x8"], ["i64x2", "i32x4"]].forEach(([wide, narrow], i) =>
  inOrder(wide, 135 + 32 * i, `extend_low_${narrow}_s extend_high_${narrow}_s extend_low_${narrow}_u extend_high_${narrow}_u`, 1));
const VECTOR_POPS = new Map(Object.values(VECTOR_OPS));
/** The operations that come with a lane's number. */
const LANES: Record<string, [number: number, pops: number]> = {
  "i8x16.extract_s": [21, 1], "i8x16.extract_u": [22, 1], "i8x16.replace": [23, 2], "i16x8.extract_s": [24, 1], "i16x8.extract_u": [25, 1], "i16x8.replace": [26, 2],
  "i32x4.extract": [27, 1], "i32x4.replace": [28, 2], "i64x2.extract": [29, 1], "i64x2.replace": [30, 2],
  "f32x4.extract": [31, 1], "f32x4.replace": [32, 2], "f64x2.extract": [33, 1], "f64x2.replace": [34, 2],
};
const LANE_POPS = new Map(Object.values(LANES));
export const VECTOR_NAMES = Object.keys(VECTOR_OPS), LANE_NAMES = Object.keys(LANES);
export const hasVectorOp = (name: string) => name in VECTOR_OPS;
/** What follows a vector operation's number, and how many values it takes. Only the store gives none. */
export function vectorShape(number: number): { imm: "memory" | number; pops: number } {
  if (number === 0) return { imm: "memory", pops: 1 };
  if (number === 11) return { imm: "memory", pops: 2 };
  if (number === 12) return { imm: 16, pops: 0 };
  if (number === 13) return { imm: 16, pops: 2 };
  const lane = LANE_POPS.get(number);
  if (lane) return { imm: 1, pops: lane };
  const pops = VECTOR_POPS.get(number);
  if (!pops) throw new Error(`no such vector operation: ${number}`);
  return { imm: 0, pops };
}

/** The first of each group of atomic operations. A group has one for each size. */
const ATOMICS = { load: 0x10, store: 0x17, add: 0x1e, sub: 0x25, and: 0x2c, or: 0x33, xor: 0x3a, exchange: 0x41, compareExchange: 0x48 };
export type AtomicOp = keyof typeof ATOMICS;

/** The load or store of each size, and the largest alignment that it can expect. */
const LOADS = {
  i32: { 1: [0x2d, 0], 2: [0x2f, 1], 4: [0x28, 2] }, i64: { 8: [0x29, 3] }, f32: { 4: [0x2a, 2] }, f64: { 8: [0x2b, 3] },
} as Record<string, Record<number, [op: number, align: number]>>;
const SIGNED_LOADS: Record<number, [op: number, align: number]> = { 1: [0x2c, 0], 2: [0x2e, 1], 4: [0x28, 2] };
const STORES = {
  i32: { 1: [0x3a, 0], 2: [0x3b, 1], 4: [0x36, 2] }, i64: { 8: [0x37, 3] }, f32: { 4: [0x38, 2] }, f64: { 8: [0x39, 3] },
} as Record<string, Record<number, [op: number, align: number]>>;

/** Global 0 is the top of the stack in memory. Where there are threads, each has its own of these too. */
export const STACK_TOP = 0, THREAD_LOCALS = 1, STACK_LIMIT = 2;

export type FunctionType = { parameters: ValType[]; results: ValType[] };

/** Writes one function's instructions. */
export class Code {
  bytes: number[] = [];
  /** Bytes that aren't known until the whole module is. */
  private later: { at: number; make: () => number[] }[] = [];
  /** Where a local is used. Its number comes after the operation, and may take more bytes in the end. */
  private locals: number[] = [];

  op(name: Op) {
    this.bytes.push(OPS[name]);
  }
  /** `block`, `loop` or `if`, with nothing left on the stack. */
  open(name: "block" | "loop" | "if") {
    this.bytes.push(OPS[name], 0x40);
  }
  br(depth: number) {
    this.bytes.push(OPS.br, ...unsigned(depth));
  }
  brTable(depths: number[], otherwise: number) {
    this.bytes.push(0x0e, ...unsigned(depths.length));
    for (const depth of depths) this.bytes.push(...unsigned(depth));
    this.bytes.push(...unsigned(otherwise));
  }
  insertLater(make: () => number[]) {
    this.later.push({ at: this.bytes.length, make });
  }
  call(index: () => number) {
    this.insertLater(() => [OPS.call, ...unsigned(index())]);
  }
  callIndirect(type: number) {
    this.bytes.push(0x11, ...unsigned(type), 0);
  }
  get(local: number) {
    this.local("local.get", local);
  }
  set(local: number) {
    this.local("local.set", local);
  }
  tee(local: number) {
    this.local("local.tee", local);
  }
  private local(op: "local.get" | "local.set" | "local.tee", local: number) {
    this.locals.push(this.bytes.length);
    this.bytes.push(OPS[op], local);
  }
  global(what: "get" | "set", index: number) {
    this.bytes.push(OPS[`global.${what}`], ...unsigned(index));
  }
  /** Takes an address, and gives a value of this many bytes there. */
  load(type: ValType, size: number, offset: number, isSigned = false) {
    if (type === "v128") return void this.bytes.push(0xfd, 0, 4, ...unsigned(offset));
    const [op, align] = isSigned && type === "i32" ? SIGNED_LOADS[size] : LOADS[type][size];
    this.bytes.push(op, align, ...unsigned(offset));
  }
  /** Takes an address and a value. */
  store(type: ValType, size: number, offset: number) {
    if (type === "v128") return void this.bytes.push(0xfd, 11, 4, ...unsigned(offset));
    const [op, align] = STORES[type][size];
    this.bytes.push(op, align, ...unsigned(offset));
  }
  memoryGrow() {
    this.bytes.push(0x40, 0);
  }
  /** Takes the target, the source and the size. */
  memoryCopy() {
    this.bytes.push(0xfc, 10, 0, 0);
  }
  /** Takes the target, a byte and the size. */
  memoryFill() {
    this.bytes.push(0xfc, 11, 0);
  }
  /** Copies a passive data segment into memory. Takes the target, where in the segment to start and the size. */
  memoryInit(segment: number) {
    this.bytes.push(0xfc, 8, ...unsigned(segment), 0);
  }
  /** One of the threads proposal's operations on a number of this many bytes. Smaller ones than an i32 come without a sign. */
  atomic(what: AtomicOp, type: "i32" | "i64", size: number, offset = 0) {
    const width = type === "i64" ? { 8: 1, 1: 4, 2: 5, 4: 6 }[size]! : { 4: 0, 1: 2, 2: 3 }[size]!;
    this.bytes.push(0xfe, ATOMICS[what] + width, Math.log2(size), ...unsigned(offset));
  }
  /** Takes an address and how many to wake, and gives how many there were. */
  notify() {
    this.bytes.push(0xfe, 0, 2, 0);
  }
  fence() {
    this.bytes.push(0xfe, 3, 0);
  }
  truncSat(to: "i32" | "i64", from: "f32" | "f64", isSigned: boolean) {
    this.bytes.push(0xfc, TRUNC_SAT.indexOf(`${to}_${from}_${isSigned ? "s" : "u"}`));
  }
  vector(name: string) {
    this.bytes.push(0xfd, ...unsigned(VECTOR_OPS[name][0]));
  }
  /** Takes a lane out, or puts one in. */
  lane(name: string, index: number) {
    this.bytes.push(0xfd, LANES[name][0], index);
  }
  /** Takes two vectors, and gives the bytes with these numbers among those of both. */
  shuffle(from: number[]) {
    this.bytes.push(0xfd, 13, ...from);
  }
  /** A constant from its bits. */
  constant(type: ValType, bits: bigint) {
    if (type === "v128") {
      const bytes = Array.from({ length: 16 }, (_, i) => Number((bits >> BigInt(8 * i)) & 255n));
      if (bytes.some((it) => it !== bytes[0])) return void this.bytes.push(0xfd, 12, ...bytes);
      this.constant("i32", BigInt(bytes[0] << 24 >> 24));
      return this.vector("i8x16.splat");
    }
    if (type === "i32") this.bytes.push(0x41, ...signed(BigInt.asIntN(32, bits)));
    else if (type === "i64") this.bytes.push(0x42, ...signed(BigInt.asIntN(64, bits)));
    else {
      this.bytes.push(type === "f32" ? 0x43 : 0x44);
      for (let i = 0n; i < (type === "f32" ? 4n : 8n); i++) this.bytes.push(Number((bits >> (8n * i)) & 255n));
    }
  }
  mark() {
    return { bytes: this.bytes.length, later: this.later.length, locals: this.locals.length };
  }
  /** Drops what came after a mark. */
  backTo(mark: { bytes: number; later: number; locals: number }) {
    this.bytes.length = mark.bytes;
    this.later.length = mark.later;
    this.locals.length = mark.locals;
  }
  finish(): number[] {
    const out: number[] = [];
    let from = 0, nextLater = 0, nextLocal = 0;
    const { later, locals, bytes } = this;
    for (;;) {
      const made = later[nextLater]?.at ?? Infinity, local = locals[nextLocal] ?? Infinity;
      const to = Math.min(made, local, bytes.length);
      for (; from < to; from++) out.push(bytes[from]);
      if (made <= local && made < Infinity) {
        for (const it of later[nextLater++].make()) out.push(it);
      } else if (local < Infinity) {
        out.push(bytes[local], ...unsigned(bytes[local + 1]));
        from = local + 2;
        nextLocal++;
      } else return out;
    }
  }
}

export type WasmFunction = FunctionType & { name: string; locals: ValType[]; code: number[] };
export type TidyFunction = FunctionType & { name: string } & Tidied;
export type Module = {
  types: FunctionType[];
  imports: (FunctionType & { module: string; name: string })[];
  functions: WasmFunction[];
  /** The functions that pointers name, from 1 on. */
  table: number[];
  /** Exported functions, by name. */
  exports: [name: string, index: number][];
  stackTop: number;
  data: { at: number; bytes: Uint8Array }[];
  /** Where the data ends. */
  dataEnd: number;
  /** For a program with threads: its memory comes from outside, and `initialize` puts the data there once. */
  shared: { maxPages: number } | null;
  /** What the host has to know, which goes in a section named `rattle`. */
  notes: object | null;
  hasNames: boolean;
};

/** Bytes that grow, since a module is too long to spread into calls. */
class Bytes {
  data = new Uint8Array(1 << 16);
  length = 0;
  add(bytes: ArrayLike<number>) {
    if (this.length + bytes.length > this.data.length) {
      const larger = new Uint8Array(Math.max(2 * this.data.length, this.length + bytes.length));
      larger.set(this.data.subarray(0, this.length));
      this.data = larger;
    }
    this.data.set(bytes, this.length);
    this.length += bytes.length;
    return this;
  }
  text(s: string) {
    const bytes = new TextEncoder().encode(s);
    return this.add(unsigned(bytes.length)).add(bytes);
  }
  sized(inner: Bytes) {
    return this.add(unsigned(inner.length)).add(inner.done());
  }
  section(id: number, write: (to: Bytes) => void) {
    const inner = new Bytes();
    write(inner);
    return this.add([id]).sized(inner);
  }
  each<T>(items: T[], write: (item: T, index: number) => void) {
    this.add(unsigned(items.length));
    items.forEach(write);
  }
  done() {
    return this.data.subarray(0, this.length);
  }
}

export const typeKey = (t: FunctionType) => `${t.parameters}>${t.results}`;
const PAGE = 65536;

export function writeModule(module: Module): Uint8Array {
  const { imports } = module, every = [...imports, ...module.functions];
  const tidied = module.functions.map((it): TidyFunction => ({ ...it, ...tidy(it.code, it, it.locals, { types: module.types, ofFunction: (i) => every[i] }) }));
  const { functions, numberOf } = merge(tidied, imports.length, [...module.table, ...module.exports.map(([, index]) => index)]);
  const typeIndex = new Map(module.types.map((t, i) => [typeKey(t), i]));
  const typeOf = (t: FunctionType) => {
    const found = typeIndex.get(typeKey(t));
    if (found !== undefined) return found;
    typeIndex.set(typeKey(t), module.types.length);
    return module.types.push({ parameters: t.parameters, results: t.results }) - 1;
  };
  const importTypes = imports.map(typeOf), functionTypes = functions.map(typeOf);

  const out = new Bytes().add([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  out.section(1, (to) => to.each(module.types, (t) => {
    to.add([0x60]);
    for (const list of [t.parameters, t.results]) to.each(list, (it) => to.add([VAL[it]]));
  }));
  const pages = unsigned(Math.ceil(module.dataEnd / PAGE)), { shared } = module;
  if (imports.length || shared) {
    out.section(2, (to) => {
      to.add(unsigned(imports.length + (shared ? 1 : 0)));
      imports.forEach((it, i) => to.text(it.module).text(it.name).add([0]).add(unsigned(importTypes[i])));
      if (shared) to.text("rattle").text("memory").add([2, 3]).add(pages).add(unsigned(shared.maxPages));
    });
  }
  out.section(3, (to) => to.each(functionTypes, (it) => to.add(unsigned(it))));
  const tableSize = unsigned(module.table.length + 1);
  out.section(4, (to) => to.add([1, 0x70, 0]).add(tableSize));
  if (!shared) out.section(5, (to) => to.add([1, 0]).add(pages));
  const globals = shared ? ["stackTop", "threadLocals", "stackLimit"] : [];
  out.section(6, (to) => {
    to.add([globals.length || 1]);
    for (const start of [module.stackTop, ...globals.slice(1).map(() => 0)]) to.add([VAL.i32, 1, 0x41]).add(signed(BigInt(start))).add([0x0b]);
  });
  out.section(7, (to) => {
    to.add(unsigned(module.exports.length + 2 + globals.length));
    to.text("memory").add([2, 0]).text("table").add([1, 0]);
    globals.forEach((name, i) => to.text(name).add([3, i]));
    for (const [name, index] of module.exports) to.text(name).add([0]).add(unsigned(numberOf(index)));
  });
  if (module.table.length) {
    out.section(9, (to) => {
      to.add([1, 0, 0x41, 1, 0x0b]);
      to.each(module.table, (it) => to.add(unsigned(numberOf(it))));
    });
  }
  if (shared) out.section(12, (to) => to.add(unsigned(module.data.length)));
  out.section(10, (to) => to.each(functions, (f) => {
    const body = new Bytes();
    const runs: [count: number, type: ValType][] = [];
    for (const local of f.locals) {
      const last = runs[runs.length - 1];
      if (last?.[1] === local) last[0]++;
      else runs.push([1, local]);
    }
    body.each(runs, ([count, type]) => body.add(unsigned(count)).add([VAL[type]]));
    to.sized(body.add(encode(f.code)));
  }));
  if (shared) out.section(11, (to) => to.each(module.data, (it) => to.add([1]).add(unsigned(it.bytes.length)).add(it.bytes)));
  else if (module.data.length) {
    out.section(11, (to) => to.each(module.data, (it) =>
      to.add([0, 0x41]).add(signed(BigInt(it.at))).add([0x0b]).add(unsigned(it.bytes.length)).add(it.bytes)));
  }
  if (module.notes) out.section(0, (to) => to.text("rattle").add(new TextEncoder().encode(JSON.stringify(module.notes))));
  if (module.hasNames) out.section(0, (to) => {
    const names = new Bytes();
    names.each([...imports, ...functions], (it, i) => names.add(unsigned(i)).text(it.name));
    to.text("name").add([1]).sized(names);
  });
  return out.done().slice();
}
