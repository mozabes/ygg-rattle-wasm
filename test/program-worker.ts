// Compiles and runs one test program after another, so that the libraries are read only once.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/link.ts";
import { mirOf } from "../src/rattle.ts";
import { run } from "../src/run.ts";

process.on("message", async ({ source, name, input, args, env }: { source: string; name: string; input: string | null; args: string[] | null; env: Record<string, string> }) => {
  const output: Uint8Array[] = [], lacks = new Set<string>();
  let status: number | null = null, errors = "", missing: string[] = [];
  try {
    const compiled = compile(mirOf(source, name, true), { stackSize: 8 << 20, maxMemory: 2 ** 32 });
    missing = compiled.missing.map((it) => `${it.name} needs ${it.needs}`);
    const folder = mkdtempSync(join(tmpdir(), "rattle-"));
    status = await run(compiled.bytes, {
      args: [name, ...(args ?? [folder])], env, cwd: folder, input: input && existsSync(input) ? readFileSync(input) : new Uint8Array(),
      write: (fd: number, part: Uint8Array) => void (fd === 1 ? output.push(part) : (errors += new TextDecoder().decode(part))),
      onMissing: (it: string) => void lacks.add(it),
    });
    rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    errors += (error as Error).stack;
  }
  process.send!({ status, output: Buffer.concat(output).toString("base64"), errors, missing, lacks: [...lacks] });
});
process.send!("ready");
