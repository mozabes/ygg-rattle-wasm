// Runs Rattle's prover on a crate, without Bazel. `prove DIR` takes a folder with src/, and with
// specs/ and proofs/ if it has them. The crate may only use `core`.
//
// The steps and their options follow rattle/bazel/{logic,proofs}.bzl.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { crateName, HOME, libraryFile, RATTLE } from "./rattle.ts";

const BUILD = resolve(import.meta.dirname, "../build/proofs");
const THREADS = String(Math.max(1, availableParallelism() - 4));
/** What Rattle's own build gives the prover, which allocates a lot. */
const TUNING = "glibc.malloc.top_pad=67108864:glibc.malloc.hugetlb=1:glibc.malloc.tcache_count=1000";

const filesIn = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((it) => it.endsWith(".antt")).sort().map((it) => join(folder, it))
    : [];

/** The logic's libraries, each after those that it imports. Bazel's file has their order. */
function libraries(): [string, string][] {
  const source = readFileSync(join(HOME, "bazel/BUILD.bazel"), "utf8");
  const own = readFileSync(join(HOME, "antt/BUILD.bazel"), "utf8");
  const parts = source.split(/\nlogic\(/).slice(1).map((it) => it.slice(0, it.indexOf("\n)")));
  const wanted = parts.filter((it) => !it.includes('name = "linux_logic"'));
  return wanted.flatMap((part) =>
    [...part.matchAll(/"\/\/([^"]+)": "(\w+)"/g)].map(([, label, name]): [string, string] => {
      // The table of system calls comes from the model of x86, and bootstrap.sh leaves it here.
      if (label === "logic/linux/table") return [name, join(HOME, "build/call-table/src")];
      if (!label.startsWith("antt:")) return [name, join(HOME, label, "src")];
      const folder = own.match(new RegExp(`name = "${label.slice(5)}",\\s*folder = "([^"]+)"`))![1];
      return [name, join(HOME, "antt", folder, "src")];
    }));
}

/** The line that hash_library.sh writes for a library. */
function hashLine([name, folder]: [string, string]): string {
  const paths = filesIn(folder).map((it) => relative(folder, it));
  const contents = Buffer.concat(paths.flatMap((it) => [readFileSync(join(folder, it)), Buffer.of(0)]));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(contents.length));
  return [name, createHash("sha256").update(length).update(contents).digest("hex"), ...paths].join(" ");
}

let given: string[] | null = null;
function logicOptions(): string[] {
  if (given) return given;
  mkdirSync(BUILD, { recursive: true });
  const all = libraries();
  const hashes = join(BUILD, "logic.hashes");
  writeFileSync(hashes, all.map(hashLine).join("\n") + "\n");
  return (given = ["--logic-hashes", hashes, ...all.flatMap(([name, folder]) => ["--logic", `${name}=${folder}`])]);
}

/** Runs a step, and returns whether it passed. What it says goes to the terminal. */
function step(name: string, output: string, ...options: string[]): boolean {
  const started = Date.now();
  const { status } = spawnSync(RATTLE, [name, "--output", output, "--threads", THREADS, ...options], {
    stdio: "inherit", env: { ...process.env, GLIBC_TUNABLES: TUNING },
  });
  console.log(`${name} of ${basename(output)} ${status === 0 ? "passed" : "failed"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return status === 0;
}

const isCurrent = (path: string) => existsSync(path) && statSync(path).mtimeMs > statSync(RATTLE).mtimeMs;

/** The logic, checked once for each build of the compiler. */
function checkedLogic(): string {
  const path = join(BUILD, "logic"), done = join(BUILD, "logic.passed");
  if (!isCurrent(done)) {
    if (!step("logic", path, "--crate-name", "logic", ...logicOptions())) process.exit(1);
    writeFileSync(done, "");
  }
  return path;
}

const antt = (option: string, folder: string) => filesIn(folder).flatMap((it) => [option, `${relative(folder, it)}=${it}`]);

/** The contracts of `core`. Its own proofs aren't checked again here. */
function coreContracts(): string {
  const path = join(BUILD, "core.contracts");
  if (!isCurrent(path)) {
    const folder = join(HOME, "library/core");
    const impls = filesIn(join(folder, "proofs")).filter((it) => /proofs\/Impls(\.antt$|\/)/.test(it));
    const passed = step(
      "contracts", path, "--crate-name", "core", "--library-crates", "core", ...logicOptions(), "--checked-logic", checkedLogic(),
      "--max-type-depth", "2", ...antt("--antt", join(folder, "specs")),
      ...impls.flatMap((it) => ["--antt", `../${relative(folder, it)}=${it}`]), join(folder, "src/lib.rt"),
    );
    if (!passed) process.exit(1);
  }
  return path;
}

const folder = process.argv[2] && resolve(process.argv[2]);
if (!folder) {
  checkedLogic();
  coreContracts();
} else {
  const source = [join(folder, "src/lib.rt"), join(folder, "src/main.rt")].find(existsSync);
  if (!source) throw new Error(`${folder} has no src/lib.rt`);
  const name = crateName(source);
  const passed = step(
    "theorem", join(BUILD, `${name}.theorem`), "--crate-name", name, ...logicOptions(), "--checked-logic", checkedLogic(),
    "--interface", libraryFile("core", "interface"), "--codegen-interface", libraryFile("core", "codegen-interface"),
    "--contracts", coreContracts(), ...antt("--spec", join(folder, "specs")), ...antt("--antt", join(folder, "proofs")), source,
  );
  process.exitCode = passed ? 0 : 1;
}
