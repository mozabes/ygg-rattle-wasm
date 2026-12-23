// Runs the test programs in Rattle's own repo as wasm, and checks their status and output.
// `npm run programs` runs them all, and `npm run programs -- PART` those with PART in their path.
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const HOME = resolve(process.env.RATTLE_HOME ?? join(ROOT, "../rattle/rattle"));
// The largest takes 13 seconds alone, and several times that beside others.
const LIMIT = 60_000;

type Program = { name: string; path: string; source: string; status: number; output: Buffer; input: string | null; args: string[] | null; env: Record<string, string> };
type Result = { status: number | null; output: string; errors: string; missing: string[]; lacks: string[] };

/** Programs that no 32-bit wasm module in a page could run, or that test the x86 stack. */
const CANNOT = new Map([
  ["tests/arrays/large:large", "need more than 4 GiB"], ["tests/arrays/patterns:patterns", "need more than 4 GiB"],
  ["tests/config:large_code", "need more than 4 GiB"], ["tests/config:large_code_optimized", "need more than 4 GiB"],
  ["tests/config:large_data", "need more than 4 GiB"], ["tests/config:large_data_optimized", "need more than 4 GiB"],
  ["library/std/tests/system/ls:ls", "look for files beside Rattle's own"], ["tests/buffer_lists/offsets:offsets", "have a file as their input and output"],
  ["tests/library/paths:attributes", "set a file's time to the nanosecond"],
  ["tests/config:tables_fit", "make over 50,000 copies of a function"], ["tests/library/raw_memory:every_size", "make over 50,000 copies of a function"],
]);

const programs: Program[] = [];
const skipped = new Map<string, number>();
const count = (to: Map<string, number>, why: string) => void to.set(why, (to.get(why) ?? 0) + 1);

for (const it of JSON.parse(execFileSync("python3", [join(ROOT, "test/list-programs.py"), HOME], { encoding: "utf8", maxBuffer: 1 << 26 }))) {
  const path = `${relative(HOME, it.folder)}:${it.name}`;
  const why =
    CANNOT.get(path) ??
    ((it.ulimits && it.status === 133) || ["long_chain", "small_thread", "deeper_finishes"].includes(it.name) ? "test how much stack x86 code takes"
    : it.deps?.some((dep: string) => !/^\/\/library\/(std|core|alloc|os|heap|access|global)$/.test(dep)) ? "use another crate"
    : it.cc_deps || it.rust_deps || it.foreign_stack ? "call C or Rust"
    : it.signal || it.processor ? "need a signal or a kind of processor"
    : it.stack_size || it.table_space || it.name.includes(".") || it.crate_features || it.crate_edition || it.crate_env ? "need other compiler options" : null);
  if (why) {
    count(skipped, why);
    continue;
  }
  const source = [it.root, "src/main.rt", "src/main.rs"].filter(Boolean).map((file) => join(it.folder, file)).find(existsSync);
  const file = (name?: string) => (name ? join(it.folder, name) : null);
  if (!source || [it.output, it.input].some((name) => name && !existsSync(file(name)!))) {
    count(skipped, "need a file that the build makes");
    continue;
  }
  programs.push({
    name: it.name, path, source, status: it.status ?? 0,
    output: it.output ? readFileSync(file(it.output)!) : Buffer.alloc(0), input: file(it.input),
    args: it.arguments ?? null, env: it.variables ?? {},
  });
}

function start(): Promise<ChildProcess> {
  return new Promise((done) => {
    const child = fork(join(ROOT, "test/program-worker.ts"), { execArgv: ["--experimental-strip-types", "--no-warnings", "--stack-size=7000"] });
    child.once("message", () => done(child));
  });
}

const part = process.argv[2] ?? "";
const chosen = programs.filter((it) => it.path.includes(part));
const failures: string[] = [];
/** Programs that asked the host for what it doesn't have, such as a thread or a file. */
const needs = new Map<string, number>();
let next = 0, passed = 0, lacking = 0;

await Promise.all(Array.from({ length: Math.min(chosen.length, Math.max(1, availableParallelism() - 4)) }, async () => {
  let child = await start();
  while (next < chosen.length) {
    const program = chosen[next++];
    const result = await new Promise<Result>((done) => {
      const nothing = (errors: string) => done({ status: null, output: "", errors, missing: [], lacks: [] });
      const timer = setTimeout(() => (child.kill(), nothing("took too long")), LIMIT);
      const died = () => (clearTimeout(timer), nothing("the worker died"));
      child.once("exit", died);
      child.once("message", (it) => (clearTimeout(timer), child.off("exit", died), done(it as Result)));
      child.send({ source: program.source, name: program.name.replaceAll("-", "_"), input: program.input, args: program.args, env: program.env });
    });
    if (child.killed || child.exitCode !== null || !child.connected) child = await start();
    const sameOutput = Buffer.from(result.output, "base64").equals(program.output);
    if (result.status === program.status && sameOutput) passed++;
    else if (result.lacks.length) {
      lacking++;
      for (const it of result.lacks) count(needs, it);
    } else {
      failures.push(`## ${program.path}\nstatus ${result.status}, not ${program.status}${sameOutput ? "" : "; wrong output"}\n${[...result.missing.slice(0, 8), result.errors.slice(0, 900)].join("\n")}`);
    }
  }
  child.disconnect();
}));

const list = (of: Map<string, number>) => [...of].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`).join(", ");
writeFileSync(join(ROOT, "build/failures.md"), failures.sort().join("\n\n"));
console.log(`${passed} of ${chosen.length} programs passed, and ${failures.length} failed`);
if (lacking) console.log(`${lacking} need what a page doesn't have: ${list(needs)}`);
console.log(`not run: ${list(skipped)}`);
if (failures.length) console.log("failures are in build/failures.md");
process.exitCode = failures.length ? 1 : 0;
