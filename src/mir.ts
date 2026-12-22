// Reads the files that `rattle mir` writes.
//
// The names and orders here follow compiler/mir/src in the Rattle repo. An enum is
// a byte that gives its variant, then the variant's fields. A struct is just its fields.

export type Id = string;
export type Ty = { k: string; 0?: any };
export type Node = { k: string; [field: number]: any };
export type Place = { pointer: Node; ty: Ty; projections: Node[] };
export type Fn = {
  id: Id;
  name: string;
  generics: { parameterCount: number; terms: Node[] };
  parameters: Ty[];
  result: Ty;
  variables: Ty[];
  entry: Node;
  body: Node[];
};
export type Declaration = { id: Id; name: string; item: Node };
export type Crate = { functions: Fn[]; declarations: Declaration[]; foreign: string[] };

class Reader {
  at = 0;
  bytes: Uint8Array;
  view: DataView;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get done() {
    return this.at >= this.bytes.length;
  }
  u8() {
    if (this.done) throw new Error("MIR ended early");
    return this.bytes[this.at++];
  }
  fixed32() {
    const n = this.view.getUint32(this.at, true);
    this.at += 4;
    return n;
  }
  u64() {
    const n = this.view.getBigUint64(this.at, true);
    this.at += 8;
    return n;
  }
  /** One byte, or 255 and then four. */
  u32() {
    const first = this.u8();
    return first < 255 ? first : this.fixed32();
  }
  u128() {
    const size = this.u8();
    if (size === 0) return BigInt(this.u32());
    const low = this.u64();
    return size === 1 ? low : low + (this.u64() << 64n);
  }
  i64() {
    const negative = this.u8() === 1;
    const distance = this.u64();
    return negative ? -1n - distance : distance;
  }
  take(length: number) {
    if (this.at + length > this.bytes.length) throw new Error("MIR ended early");
    const part = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return part;
  }
  expectEnd(what: string) {
    if (!this.done) throw new Error(`${what} has ${this.bytes.length - this.at} bytes left over`);
  }
}

type Read<T = any> = (r: Reader) => T;

const u32: Read<number> = (r) => r.u32();
const u64: Read<bigint> = (r) => r.u64();
const u128: Read<bigint> = (r) => r.u128();
const i64: Read<bigint> = (r) => r.i64();
const bool: Read<boolean> = (r) => r.u8() !== 0;
const id: Read<Id> = (r) => r.u64().toString(16).padStart(16, "0");
const text: Read<string> = (r) => new TextDecoder().decode(r.take(r.fixed32()));

const option = <T>(of: Read<T>): Read<T | null> => (r) => (r.u8() === 1 ? of(r) : null);
const pair = (a: Read, b: Read): Read => (r) => [a(r), b(r)];

/** One more than the count, then the length in bytes, then the elements. Empty is just 0. */
const list = <T>(of: Read<T>): Read<T[]> => (r) => {
  const first = r.u32();
  if (first === 0) return [];
  const inner = new Reader(r.take(r.fixed32()));
  const items: T[] = [];
  for (let i = 1; i < first; i++) items.push(of(inner));
  inner.expectEnd("a list");
  return items;
};

/** Variants in order, as `Name` or `[Name, ...fields]`. */
const variants = (...all: (string | [string, ...Read[]])[]): Read<Node> => (r) => {
  const tag = r.u8();
  const variant = all[tag];
  if (!variant) throw new Error(`there is no variant ${tag} beside ${all[0]}`);
  if (typeof variant === "string") return { k: variant };
  const [k, ...fields] = variant;
  const node: Node = { k };
  fields.forEach((read, i) => (node[i] = read(r)));
  return node;
};

const intTy: Read<string> = (r) =>
  variants("U8", "U16", "U32", "U64", "U128", "I8", "I16", "I32", "I64", "I128")(r).k;
const format: Read<string> = (r) => variants("Binary32", "Binary64")(r).k;
const mode: Read<string> = (r) => variants("Strict", "Wrapping", "Saturating", "AnyNan")(r).k;
const rounding: Read<string> = (r) =>
  variants("TowardZero", "TowardNegative", "TowardPositive", "TiesAway", "TiesEven")(r).k;
const ordering: Read<string> = (r) => variants("AcquireRelease", "SeqCst")(r).k;

const ty = variants(
  "Unit", "Bool", "Usize", "Isize", "RawPointer", "NonNull",
  ["Int", intTy], ["Float", format], ["MaybeNan", format], ["Term", u32],
);
const term = variants(
  ["Type", ty], ["FixedArray", ty, u64], ["FixedSimd", ty, u32], ["MaybeUninit", ty],
  ["Named", id, list(u32)], ["Const", u64], ["Array", u32, u32], ["Simd", u32, u32],
  ["Impl", id, list(u32)], ["Part", u32, u32], ["Apply", u32, list(u32)],
);

const unaryOp = variants(
  "Neg", "Not", ["Abs", mode], "LeadingZeros", "TrailingZeros", "CountOnes", "SwapBytes",
  "ReverseBits", "IsNan", "Canonical", ["Sqrt", mode], ["ToWhole", mode, rounding],
);
const binaryOp = variants(
  ["Add", mode], ["Sub", mode], ["Mul", mode], ["Div", mode], ["Rem", mode], ["Min", mode],
  ["Max", mode], ["Minimum", mode], ["Maximum", mode], "CopySign", "BitAnd", "BitOr", "BitXor",
  "BitNand", ["Shl", mode], ["Shr", mode], "RotateLeft", "RotateRight", "BitDeposit",
  "BitExtract", "CarrylessMul", "Eq", "Ne", "Lt", "Le", "Gt", "Ge", "ThreeWay",
);
const wideOp: Read<string> = (r) =>
  variants("OverflowingAdd", "OverflowingSub", "OverflowingMul", "WideningMul", "WideningCarrylessMul")(r).k;
const bulkOp: Read<string> = (r) =>
  variants("CopyBytes", "CopyNonoverlapping", "FillBytes", "CompareBytes")(r).k;

const intrinsic = variants(
  ["Wide", wideOp, ty], "FunnelShl", "FunnelShr", ["Select", ty], ["Repeat", ty],
  ["BlackBox", ty], ["Transmute", ty, ty], "Prefetch", "SpinLoop", "Offset", "Distance", "Addr",
  "WithAddr", "ExposeProvenance", "WithExposedProvenance", "MapPages", "UnmapPages",
  ["AtomicLoad", ordering, ty], ["AtomicStore", ordering, ty], ["Swap", ordering, ty],
  ["CompareExchange", ordering, ty], ["Fetch", binaryOp, ordering, ty], "Fence", "Spawn", "Wait",
  "Wake", ["SystemCall", text], "RemapPages",
);

const operand = variants(["Copy", u32], ["Constant", ty, u64], ["WideConstant", ty, u128]);
const projection = variants(["Field", u32, u32], ["Element", operand], ["Further", operand], "Unaligned");
const place: Read<Place> = (r) => ({ pointer: operand(r), ty: ty(r), projections: list(projection)(r) });
const genericArg = variants(["Known", u32], ["FromTable", operand], ["TablePart", operand, u32]);
const functionRef = variants(
  ["Function", id, list(genericArg)], ["Method", genericArg, id, u32, list(genericArg)],
  ["Indirect", operand], ["IndirectC", operand],
);

const rvalue = variants(
  ["Operand", operand], ["Unary", unaryOp, ty, operand], ["Binary", binaryOp, ty, operand, operand],
  ["MulAdd", mode, ty, operand, operand, operand], ["Cast", ty, ty, operand],
  ["TruncatingCast", ty, ty, operand], ["SaturatingCast", ty, ty, operand],
  ["BitCast", ty, ty, operand], ["RoundingCast", mode, ty, ty, operand],
  ["ChooseBits", format, operand], ["Construct", ty, u32, list(operand)],
  ["Extract", operand, u32, u32], ["VariantOf", operand], ["Load", place], ["AddressOf", place],
  ["VariantAt", place], ["SizeOf", ty], ["AlignOf", ty], ["SizeFrom", genericArg],
  ["AlignFrom", genericArg], ["ConstValue", u32], ["IsSame", genericArg, genericArg],
  ["FunctionPointer", functionRef], ["CFunctionPointer", id], ["TablePointer", u32],
  ["StaticPointer", id], ["ThreadLocalPointer", id], ["Intrinsic", intrinsic, list(operand)],
);

const mask = variants(["TrueLanes", operand], ["TopBits", operand], ["SetBits", operand], ["FirstLanes", operand]);
const vectorOp = variants(
  ["EachLane", rvalue], ["AllOnesIf", rvalue], "LaneIndices", ["Select", mask, operand, operand],
  ["Fold", binaryOp, operand, operand], ["GetLane", operand, operand],
  ["SetLane", operand, operand, operand], ["Shuffle", operand, operand, list(u32)],
  ["ShuffleBy", operand, operand, operand], ["Swizzle", option(u32), operand, operand],
  ["ToBools", mask], ["ToBitmask", operand], ["FromArray", operand], ["ToArray", operand],
  ["Reinterpret", operand], ["MaskedLoad", mask, operand, operand], ["Gather", mask, operand, operand],
  ["MaskedStore", mask, operand, operand], ["Scatter", mask, operand, operand],
  ["Sha256Rounds", operand, operand], ["Sha256Schedule", operand],
);

const abortKind: Read<string> = (r) =>
  variants("UserAbort", "StackOverflow", "HeapOverflow", "TypeOverflow", "TableOverflow")(r).k;
const body: Read<Node[]> = (r) => list(statement)(r);
const arm: Read = (r) => ({ keys: list(u128)(r), body: body(r) });
const statement: Read<Node> = variants(
  ["Assign", u32, rvalue], ["Store", place, operand], ["Vector", u32, vectorOp],
  ["Bulk", u32, bulkOp, list(operand)], ["Call", u32, functionRef, list(operand)],
  ["ReadConstant", u32, genericArg, id, u32], ["WithStorage", u32, ty, body],
  ["WithWitness", operand, id, list(term), list(ty), body], ["Cond", operand, body, body],
  ["Switch", operand, list(arm), body], ["Block", body], ["Loop", body], ["Exit", u32],
  ["Return", operand], ["Label", u32], ["Abort", abortKind], "Unreachable",
);

const generics: Read = (r) => ({ parameterCount: r.u32(), terms: list(term)(r) });
const entry = variants("Start", ["Resume", place, u32, u32]);

/** A list of constants with a count of 0 is a string: each of its bytes is a `u8`. */
const constants: Read = (r) => {
  const first = r.u32();
  if (first === 0) return [];
  const inner = new Reader(r.take(r.fixed32()));
  if (first === 1) return inner.bytes;
  const items: Node[] = [];
  for (let i = 1; i < first; i++) items.push(constant(inner));
  inner.expectEnd("a constant");
  return items;
};
const constant: Read<Node> = variants(
  ["Scalar", ty, u128], ["Aggregate", ty, u32, constants], ["Function", id, list(u32)],
  ["Table", u32], ["Static", id, u64], ["Repeat", ty, u64, (r) => list(constant)(r)[0]],
);

const repr: Read = (r) => ({
  orders: list(list(u32))(r),
  discriminants: list(i64)(r),
  tag: option(intTy)(r),
  align: r.u64(),
  valid: option(pair(u64, u64))(r),
});
const declaration = variants(
  ["Type", (r) => ({ generics: generics(r), variants: list(list(ty))(r), repr: repr(r), hidesNiche: bool(r) })],
  ["Impl", (r) => ({
    trait: id(r), generics: generics(r), parts: list(u32)(r),
    constants: list(variants(["InStatic", id], ["Forwarded", u32, id, u32], ["ConstParameter", u32]))(r),
    methods: list((r) => ({ function: id(r), arguments: list(u32)(r) }))(r),
  })],
  ["ThreadLocal", (r) => ({ terms: list(term)(r), ty: ty(r) })],
  ["Static", (r) => ({ id: id(r), terms: list(term)(r), ty: ty(r), initial: constant(r), writable: bool(r) })],
);

const name: Read<string> = (r) => new TextDecoder().decode(r.take(r.u32()));

/** Decoding all of `core` takes a while and a program needs little of it, so bodies are read on demand. */
export type Item<T> = { id: Id; name: string; readonly get: () => T };
export type MirFile = {
  compiler: string;
  functions: Item<Fn>[];
  declarations: Item<Declaration>[];
  foreign: string[];
};

function items<T>(r: Reader, read: (id: Id, name: string, r: Reader) => T): Item<T>[] {
  const all: Item<T>[] = [];
  for (let left = r.u32(); left > 0; left--) {
    const ownId = id(r);
    const ownName = name(r);
    const bytes = r.take(r.fixed32());
    let value: T | undefined;
    all.push({
      id: ownId,
      name: ownName,
      get() {
        if (value === undefined) {
          const inner = new Reader(bytes);
          value = read(ownId, ownName, inner);
          inner.expectEnd(ownName);
        }
        return value;
      },
    });
  }
  return all;
}

const CHECKSUM = 8;

export function readMir(file: Uint8Array): MirFile {
  const lineEnd = file.indexOf(10);
  const header = new TextDecoder().decode(file.subarray(0, lineEnd)).split(" ");
  if (header[0] !== "rattle" || header[2] !== "mir") throw new Error("this isn't a file from `rattle mir`");

  const r = new Reader(file.subarray(lineEnd + 1, file.length - CHECKSUM));
  r.take(Number(r.u64())); // Versions of other files, which MIR has none of.
  r.take(4 + CHECKSUM); // The deepest type allowed.

  const functions = items(r, (id, name, r): Fn => ({
    id, name,
    generics: generics(r),
    parameters: list(ty)(r),
    result: ty(r),
    variables: list(ty)(r),
    entry: entry(r),
    body: body(r),
  }));
  const declarations = items(r, (id, name, r): Declaration => ({ id, name, item: declaration(r) }));
  const foreign: string[] = [];
  for (let left = r.u32(); left > 0; left--) foreign.push(name(r));
  r.expectEnd("the file");
  return { compiler: header[1], functions, declarations, foreign };
}
