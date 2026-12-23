// The writer of modules and its last steps, on functions written here. This needs no Rattle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Code, LANE_NAMES, VECTOR_NAMES, vectorShape, writeModule, type FunctionType, type ValType, type WasmFunction } from "../src/wasm.ts";

type Own = FunctionType & { locals?: ValType[]; write: (code: Code) => void };
/** Exports each function whose name doesn't start with `_`. */
function build(functions: Record<string, Own>) {
  const names = Object.keys(functions);
  const bytes = writeModule({
    types: [], imports: [], table: [], stackTop: 1024, data: [], dataEnd: 1024, shared: null, notes: null, hasNames: true,
    exports: names.flatMap((name, i): [string, number][] => (name[0] === "_" ? [] : [[name, i]])),
    functions: Object.entries(functions).map(([name, it]): WasmFunction => {
      const code = new Code();
      it.write(code);
      code.op("end");
      return { name, parameters: it.parameters, results: it.results, locals: it.locals ?? [], code: code.finish() };
    }),
  }) as Uint8Array<ArrayBuffer>;
  const module = new WebAssembly.Module(bytes);
  return { exports: new WebAssembly.Instance(module).exports as Record<string, Function>, bytes };
}
/** How many functions a module has, from its section of code. */
function countOf(bytes: Uint8Array): number {
  let at = 8;
  const number = () => {
    let value = 0, scale = 1, byte;
    do {
      byte = bytes[at++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return value;
  };
  for (;;) {
    const id = bytes[at++], size = number();
    if (id === 10) return number();
    at += size;
  }
}
const i32 = (code: Code, n: number) => code.constant("i32", BigInt(n));

test("every vector operation has the number and the operands that wasm gives it", () => {
  const vector = (code: Code) => (i32(code, 1), code.vector("i8x16.splat"));
  const scalar: Record<string, ValType> = { i8x16: "i32", i16x8: "i32", i32x4: "i32", i64x2: "i64", f32x4: "f32", f64x2: "f64" };
  const functions: Record<string, Own> = {};
  for (const name of VECTOR_NAMES) {
    const [shape, work] = name.split("."), isShift = /^sh[lr]/.test(work);
    functions[name] = {
      parameters: [], results: [work === "bitmask" ? "i32" : "v128"],
      write(code) {
        const probe = new Code();
        probe.vector(name);
        const bytes = probe.finish(), { pops } = vectorShape((bytes[1] & 127) + (bytes.length > 2 ? bytes[2] * 128 : 0));
        if (work === "splat") code.constant(scalar[shape], 1n);
        else for (let i = 0; i < pops; i++) i && isShift ? i32(code, 1) : vector(code);
        code.vector(name);
        code.op("return");
      },
    };
  }
  for (const name of LANE_NAMES) {
    const [shape, work] = name.split("."), isTaken = work.startsWith("extract");
    functions[name] = {
      parameters: [], results: [isTaken ? scalar[shape] : "v128"],
      write(code) {
        vector(code);
        if (!isTaken) code.constant(scalar[shape], 1n);
        code.lane(name, 1);
        code.op("return");
      },
    };
  }
  build(functions);
});

test("equal functions become one, and each keeps its export", () => {
  const double: Own = { parameters: ["i32"], results: ["i32"], write: (code) => (code.get(0), code.get(0), code.op("i32.mul"), code.get(0), code.op("i32.add"), code.op("return")) };
  const { exports, bytes } = build({ one: double, two: { ...double }, three: { ...double } });
  assert.equal(countOf(bytes), 1);
  assert.deepEqual([exports.one(5), exports.two(6), exports.three(7)], [30, 42, 56]);
});

test("a body in place of a call in a loop starts with its locals at zero", () => {
  const { exports, bytes } = build({
    total: {
      parameters: ["i32"], results: ["i32"], locals: ["i32"],
      write(code) {
        code.open("loop");
        code.get(1), code.get(0), code.call(() => 1), code.op("i32.add"), code.set(1);
        code.get(0), i32(code, 1), code.op("i32.sub"), code.tee(0);
        code.open("if"), code.br(1), code.op("end");
        code.op("end");
        code.get(1), code.op("return");
      },
    },
    // Adds its argument to a local that nothing set, in two steps.
    _once: {
      parameters: ["i32"], results: ["i32"], locals: ["i32"],
      write(code) {
        for (let i = 0; i < 2; i++) {
          code.get(0), i32(code, 1), code.op("i32.and"), code.open("if");
          code.get(1), code.get(0), code.op("i32.add"), code.set(1);
          code.op("end");
        }
        code.get(1), code.op("return");
      },
    },
  });
  assert.equal(countOf(bytes), 1);
  assert.equal(exports.total(5), 2 * (5 + 3 + 1));
});

test("a value that is set on the way isn't lost with what it is a part of", () => {
  const { exports } = build({
    keeps: {
      parameters: ["i32"], results: ["i32"], locals: ["i32"],
      write: (code) => (code.get(0), i32(code, 3), code.op("i32.mul"), code.tee(1), i32(code, 1), code.op("i32.add"), code.op("drop"), code.get(1), code.get(1), code.op("i32.mul"), code.op("return")),
    },
  });
  assert.equal(exports.keeps(4), 144);
});

test("shorter tests give the same", () => {
  const compare = (name: "i64.lt_s" | "i64.gt_u" | "i64.eq", by: bigint): Own => ({
    parameters: ["i32"], results: ["i32"], locals: ["i32"],
    write(code) {
      code.get(0), code.op("i64.extend_i32_u"), code.constant("i64", by), code.op(name), code.op("i32.eqz"), code.op("i32.eqz");
      i32(code, 1), code.op("i32.xor"), code.open("if"), i32(code, 10), code.set(1), code.op("else"), i32(code, 20), code.set(1), code.op("end");
      code.get(1), code.op("return");
    },
  });
  const { exports } = build({ less: compare("i64.lt_s", 7n), more: compare("i64.gt_u", 0x80000000n), same: compare("i64.eq", 0xffffffffn) });
  assert.deepEqual([exports.less(6), exports.less(7), exports.less(-1)], [20, 10, 10]);
  assert.deepEqual([exports.more(-1), exports.more(5), exports.more(-(2 ** 31))], [20, 10, 10]);
  assert.deepEqual([exports.same(-1), exports.same(1)], [20, 10]);
});
