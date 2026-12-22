import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "./link.ts";
import { printFn } from "./print.ts";
import { run } from "./run.ts";
import { crateName, mirOf } from "./rattle.ts";

/** `--with NAME=ROOT` names another crate that the program uses. */
const others = process.argv.flatMap((it, i, all) => (all[i - 1] === "--with" ? [it] : [])).map((it) => {
  const [name, root] = it.split("=");
  return { name, root };
});
const [command, source, output] = process.argv.slice(2).filter((it, i, all) => !it.startsWith("--") && all[i - 1] !== "--with");
if (!["build", "print", "run"].includes(command) || !source) {
  console.error("usage: npm run build -- FILE.rt [OUTPUT.wasm] [--with NAME=ROOT]\n       npm run mir -- FILE.rt\n       npm run start -- FILE.rt");
  process.exit(2);
}
try {
  const crates = mirOf(source, undefined, false, others);
  if (command === "print") {
    const names = new Map(crates.flatMap((c) => [...c.functions, ...c.declarations]).map((it) => [it.id, it.name]));
    for (const f of crates[crates.length - 1].functions) console.log(printFn(f.get(), (id) => names.get(id) ?? id) + "\n");
  } else if (command === "run") {
    const { bytes, missing } = compile(crates, { stackSize: 8 << 20 });
    if (process.argv.includes("--missing")) for (const { name, needs } of missing) console.error(`${name} needs ${needs}`);
    process.exitCode = run(bytes, process.stdin.isTTY ? new Uint8Array() : readFileSync(0));
  } else {
    const path = output ?? join(import.meta.dirname, "../build", crateName(source) + ".wasm");
    const { bytes, missing, functionCount } = compile(crates, { exportAll: process.argv.includes("--export-all") });
    writeFileSync(path, bytes);
    console.log(`${path} (${bytes.length} bytes, ${functionCount} functions)`);
    for (const { name, needs } of missing) console.warn(`${name} needs ${needs}, which isn't supported yet, so calling it stops the program`);
  }
} catch (error) {
  console.error((error as Error).stack);
  process.exit(1);
}
