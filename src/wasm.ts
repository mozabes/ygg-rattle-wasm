// The few parts of wasm's binary format that the compiler writes.

export type ValType = "i32" | "i64" | "f32" | "f64";
const VAL: Record<ValType, number> = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c };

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
  select: 0x1b, "local.get": 0x20, "local.set": 0x21,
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

/** Writes one function's instructions. */
export class Code {
  bytes: number[] = [];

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
  call(index: number) {
    this.bytes.push(OPS.call, ...unsigned(index));
  }
  get(local: number) {
    this.bytes.push(OPS["local.get"], ...unsigned(local));
  }
  set(local: number) {
    this.bytes.push(OPS["local.set"], ...unsigned(local));
  }
  truncSat(to: "i32" | "i64", from: "f32" | "f64", isSigned: boolean) {
    this.bytes.push(0xfc, TRUNC_SAT.indexOf(`${to}_${from}_${isSigned ? "s" : "u"}`));
  }
  /** A constant from its bits. */
  constant(type: ValType, bits: bigint) {
    if (type === "i32") this.bytes.push(0x41, ...signed(BigInt.asIntN(32, bits)));
    else if (type === "i64") this.bytes.push(0x42, ...signed(BigInt.asIntN(64, bits)));
    else {
      this.bytes.push(type === "f32" ? 0x43 : 0x44);
      for (let i = 0n; i < (type === "f32" ? 4n : 8n); i++) this.bytes.push(Number((bits >> (8n * i)) & 255n));
    }
  }
}

export type WasmFunction = {
  name: string;
  exported: boolean;
  parameters: ValType[];
  results: ValType[];
  locals: ValType[];
  code: number[];
};

const string = (s: string) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...unsigned(bytes.length), ...bytes];
};
const vector = (items: number[][]) => [...unsigned(items.length), ...items.flat()];
const sized = (bytes: number[]) => [...unsigned(bytes.length), ...bytes];
const section = (id: number, bytes: number[]) => [id, ...sized(bytes)];

export function writeModule(functions: WasmFunction[]): Uint8Array {
  const types: string[] = [];
  const typeOf = functions.map((f) => {
    const type = JSON.stringify([0x60, ...vector(f.parameters.map((t) => [VAL[t]])), ...vector(f.results.map((t) => [VAL[t]]))]);
    if (!types.includes(type)) types.push(type);
    return types.indexOf(type);
  });
  const exports = functions.flatMap((f, i) => (f.exported ? [[...string(f.name), 0, ...unsigned(i)]] : []));
  const bodies = functions.map((f) => sized([...vector(f.locals.map((t) => [1, VAL[t]])), ...f.code]));
  const names = functions.map((f, i) => [...unsigned(i), ...string(f.name)]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, vector(types.map((t) => JSON.parse(t)))),
    ...section(3, vector(typeOf.map((i) => unsigned(i)))),
    ...section(7, vector(exports)),
    ...section(10, vector(bodies)),
    ...section(0, [...string("name"), 1, ...sized(vector(names))]),
  ]);
}
