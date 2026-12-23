// Compiles the examples that `host.test.ts` and `page.test.ts` run: `npm run fixtures`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { compile } from "../src/link.ts";
import { crateName, mirOf } from "../src/rattle.ts";

const ROOT = join(import.meta.dirname, "..");
mkdirSync(join(ROOT, "test/fixtures"), { recursive: true });
for (const name of ["threads", "files", "echo", "in-page"]) {
  const source = join(ROOT, `examples/${name}.rt`);
  writeFileSync(join(ROOT, `test/fixtures/${crateName(source)}.wasm.gz`), gzipSync(compile(mirOf(source)).bytes, { level: 9 }));
}
