import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { compile } from "./compile.ts";
import { printFn } from "./print.ts";
import { mirOf } from "./rattle.ts";

const [command, source, output] = process.argv.slice(2);
if (!["build", "print"].includes(command) || !source) {
  console.error("usage: npm run build -- FILE.rt [OUTPUT.wasm]\n       npm run mir -- FILE.rt");
  process.exit(2);
}
try {
  const crates = mirOf(source);
  if (command === "print") {
    const names = new Map(crates.flatMap((c) => [...c.functions, ...c.declarations]).map((it) => [it.id, it.name]));
    for (const f of crates[1].functions) console.log(printFn(f.get(), (id) => names.get(id) ?? id) + "\n");
  } else {
    const path = output ?? join(import.meta.dirname, "../build", basename(source, ".rt") + ".wasm");
    const bytes = compile(crates);
    writeFileSync(path, bytes);
    console.log(`${path} (${bytes.length} bytes)`);
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
