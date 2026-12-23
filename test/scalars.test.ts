// Runs each function in examples/scalars.rt as wasm, as a native program and in Rattle's interpreter,
// and compares. The interpreter also shows that no call here is undefined.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "../src/link.ts";
import { createHost } from "../src/host.js";
import { buildNative, interpret, mirOf } from "../src/rattle.ts";

const ROOT = join(import.meta.dirname, "..");
const source = join(ROOT, "examples/scalars.rt");
const text = readFileSync(source, "utf8");

const functions = [...text.matchAll(/^pub fn (\w+)\((.*?)\) -> (\w+)/gm)].map(([, name, parameters, result]) => ({
  name, result, parameters: parameters.split(", ").map((it) => it.split(": ")[1]),
}));

// The same numbers on each run, so that a failure can be repeated.
let state = 12345n;
const random = () => (state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n)) >> 16n;
const EDGES = [0n, 1n, -1n, 2n, 7n, 100n, 127n, 128n, -128n, 255n, 256n, 32767n, -32768n, 2147483647n, -2147483648n, 4294967295n, 1n << 53n, (1n << 63n) - 1n, -(1n << 63n)];
const FLOATS = [0, -0, 1, -1, 0.5, -2.75, 1e-300, 1e10, -1e10, 2147483648, -2147483649, 3.999999];
// Only a function that takes any float gets these.
const UNUSUAL = [1e300, Infinity, -Infinity, NaN];

function value(type: string, i: number, takesAny: boolean): bigint | number {
  if (type === "f64" && takesAny && i < UNUSUAL.length) return UNUSUAL[i];
  if (type === "f64") return i < FLOATS.length ? FLOATS[i] : (Number(random() % 2000001n) - 1000000) / 997;
  const n = i < EDGES.length ? EDGES[i] : random() - (1n << 47n);
  const width = Number(type.slice(1));
  return type[0] === "i" ? BigInt.asIntN(width, n) : BigInt.asUintN(width, n);
}

function literal(type: string, v: bigint | number): string {
  if (type !== "f64") return type[0] === "i" && v === -(1n << BigInt(Number(type.slice(1)) - 1)) ? `${type}::MIN` : `${v}`;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, v as number);
  return `f64::from_bits(${view.getBigUint64(0)})`;
}

/** The result as the native program prints it: an integer, or a float's bits. */
function shown(type: string, v: any): string {
  if (type[0] === "f") {
    if (Number.isNaN(v)) return "nan";
    const view = new DataView(new ArrayBuffer(8));
    if (type === "f32") return view.setFloat32(0, v), `${view.getUint32(0)}`;
    return view.setFloat64(0, v), `${view.getBigUint64(0)}`;
  }
  if (type === "bool") return `${v === 1}`;
  const width = Number(type.slice(1));
  // JS sees every i32 as signed. A narrower result has to be in range already.
  if (type === "u32") v = v >>> 0;
  if (type === "u64") v = BigInt.asUintN(64, v);
  assert.ok(width >= 32 || (type[0] === "u" ? v >= 0 && v < 2 ** width : v >= -(2 ** (width - 1)) && v < 2 ** (width - 1)), `${v} isn't a ${type}`);
  return `${v}`;
}

test("wasm gives what native code does", () => {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(compile(mirOf(source), { exportAll: true }).bytes as Uint8Array<ArrayBuffer>), { rattle: createHost({ write() {} }).rattle });
  const calls: { name: string; type: string; text: string; got: string }[] = [];
  for (const { name, parameters, result } of functions) {
    for (let i = 0; i < 60; i++) {
      const values = parameters.map((type, at) => value(type, at === 0 ? i : (i * 7 + 3) % 40, name === "saturate"));
      const forWasm = values.map((v, at) => (/64$/.test(parameters[at]) || typeof v === "number" ? v : Number(v)));
      calls.push({
        name, type: result,
        text: `${name}(${values.map((v, at) => literal(parameters[at], v)).join(", ")})`,
        got: shown(result, (exports[name] as Function)(...forWasm)),
      });
    }
  }

  const folder = join(ROOT, "build/native");
  mkdirSync(folder, { recursive: true });
  const print = ({ type, text }: (typeof calls)[0]) =>
    type[0] === "f" ? `let it = ${text}; if it != it { println!("nan") } else { println!("{}", it.to_bits()) }` : `println!("{}", ${text});`;
  // Small functions, since one with every call would be huge.
  const chunks: string[] = [];
  for (let i = 0; i < calls.length; i += 40) chunks.push(calls.slice(i, i + 40).map((c) => `    { ${print(c)} }`).join("\n"));
  writeFileSync(
    join(folder, "expected.rt"),
    `${text}\n${chunks.map((c, i) => `fn part_${i}() {\n${c}\n}\n`).join("\n")}\nfn main() {\n${chunks.map((_, i) => `    part_${i}();`).join("\n")}\n}\n`,
  );
  buildNative(join(folder, "expected.rt"), join(folder, "expected"));
  const expected = execFileSync(join(folder, "expected"), { encoding: "utf8" }).trimEnd().split("\n");
  assert.deepEqual(interpret(join(folder, "expected.rt")).trimEnd().split("\n"), expected);

  assert.equal(expected.length, calls.length);
  const wrong = calls.flatMap((c, i) => (c.got === expected[i] ? [] : [`${c.text} gave ${c.got}, not ${expected[i]}`]));
  assert.deepEqual(wrong, []);
  console.log(`${functions.length} functions, ${calls.length} calls`);
});
