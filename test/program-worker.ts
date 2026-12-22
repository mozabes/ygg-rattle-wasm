// Compiles and runs one test program after another, so that the libraries are read only once.
import { existsSync, readFileSync } from "node:fs";
import { compile } from "../src/link.ts";
import { mirOf } from "../src/rattle.ts";
import { run } from "../src/run.ts";

process.on("message", ({ source, name, input }: { source: string; name: string; input: string | null }) => {
  const output: Uint8Array[] = [], lacks = new Set<string>();
  let status: number | null = null, errors = "", missing: string[] = [];
  try {
    const compiled = compile(mirOf(source, name, true), { stackSize: 8 << 20 });
    missing = compiled.missing.map((it) => `${it.name} needs ${it.needs}`);
    status = run(
      compiled.bytes, input && existsSync(input) ? readFileSync(input) : new Uint8Array(),
      (fd, part) => void (fd === 1 ? output.push(part) : (errors += new TextDecoder().decode(part))), (it) => lacks.add(it),
    );
  } catch (error) {
    errors += (error as Error).stack;
  }
  process.send!({ status, output: Buffer.concat(output).toString("base64"), errors, missing, lacks: [...lacks] });
});
process.send!("ready");
