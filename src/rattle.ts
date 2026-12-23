// Runs the Rattle compiler, and keeps the MIR of the libraries that programs use.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readMir, type MirFile } from "./mir.ts";

export const HOME = resolve(process.env.RATTLE_HOME ?? join(import.meta.dirname, "../../rattle/rattle"));
export const RATTLE = join(HOME, "build/rattle");
const BUILD = resolve(import.meta.dirname, "../build");
/** `ygg_web` is this repo's own, for programs that run in a page. */
const WEB = join(import.meta.dirname, "../web/src/lib.rt");
const LIBRARIES = ["core", "os", "access", "heap", "global", "alloc", "std"];
const LIBRARY_OPTION = ["--library-crates", LIBRARIES.join(",")];

/** What the Rattle compiler says is wrong with a program, or with how it is set up here. */
export class RattleError extends Error {}

function rattle(...args: string[]) {
  if (!existsSync(RATTLE)) throw new RattleError(`there is no Rattle compiler at ${RATTLE}. Build it, and set RATTLE_HOME to its \`rattle\` folder if it is somewhere else.`);
  try {
    execFileSync(RATTLE, args, { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error: any) {
    throw new RattleError(error.stderr?.toString().trim() || error.message);
  }
}

type Step = "interface" | "codegen-interface" | "mir";
const DEPENDENCIES: Record<string, string[]> = {
  core: [], os: ["core"], access: ["core", "os"], heap: ["core", "access", "os"], global: ["core"],
  alloc: ["core", "global"], std: ["core", "access", "alloc", "global", "heap", "os"], ygg_web: ["core", "std"],
};
const rootOf = (library: string) => library === "ygg_web" ? WEB : join(HOME, "library", library, "src/lib.rt");

const imports = (dependencies: string[]) =>
  dependencies.flatMap((it) => [
    "--interface", libraryFile(it, "interface"), "--codegen-interface", libraryFile(it, "codegen-interface"),
  ]);

/** When a library last changed. Rattle's own only change with the compiler. */
function changed(library: string): number {
  if (!existsSync(RATTLE)) return Infinity;
  const own = library === "ygg_web" ? readdirSync(dirname(WEB)).map((it) => statSync(join(dirname(WEB), it)).mtimeMs) : [];
  return Math.max(statSync(RATTLE).mtimeMs, ...own);
}

/** A library's file, made again only when the compiler is newer. */
export function libraryFile(library: string, step: Step): string {
  mkdirSync(BUILD, { recursive: true });
  const path = join(BUILD, `${library}.${step}`);
  if (!existsSync(path) || statSync(path).mtimeMs < changed(library)) {
    rattle(step, ...LIBRARY_OPTION, "--crate-name", library, "--output", path, ...imports(DEPENDENCIES[library]), rootOf(library));
  }
  return path;
}

/** A crate of the program's own, which may use the standard library. */
export type Crate = { name: string; root: string };

/** A file gets its real name when it is whole, since a run may be stopped, or another may read it meanwhile. */
function whole(path: string, write: (partial: string) => void) {
  const partial = `${path}.${process.pid}`;
  write(partial);
  renameSync(partial, path);
}

/** Writes what a program needs of one of its other crates, and returns the options that name it. */
function crateImports({ name, root }: Crate): string[] {
  const path = (step: Step) => join(BUILD, `${name}.crate.${step}`);
  for (const step of ["interface", "codegen-interface"] as const) {
    whole(path(step), (partial) => rattle(step, ...LIBRARY_OPTION, "--crate-name", name, "--output", partial, ...imports(LIBRARIES), root));
  }
  return ["--interface", path("interface"), "--codegen-interface", path("codegen-interface")];
}

function mirFile(source: string, dependencies: string[], name = crateName(source), keep = false, others: string[] = []): string {
  // Two programs can have one name, so a program's file is named after its whole path.
  const output = join(BUILD, `${name}-${createHash("sha256").update(resolve(source)).digest("hex").slice(0, 8)}.mir`);
  if (keep && existsSync(output) && statSync(output).mtimeMs > statSync(RATTLE).mtimeMs) return output;
  mkdirSync(BUILD, { recursive: true });
  whole(output, (partial) => rattle("mir", ...LIBRARY_OPTION, "--crate-name", name, "--output", partial, ...imports(dependencies), ...others, source));
  return output;
}

/** `src/main.rt` and `src/lib.rt` are named after the folder that they are in. */
export function crateName(source: string): string {
  const path = resolve(source);
  const file = basename(path).replace(/\.r[ts]$/, "");
  const own = file === "main" || file === "lib" ? basename(dirname(dirname(path))) : file;
  return own.replaceAll("-", "_");
}

const RUNTIME = join(import.meta.dirname, "../runtime/ygg_runtime.rt");
function runtimeFile(): string {
  const path = join(BUILD, "ygg_runtime.mir");
  if (!existsSync(path) || statSync(path).mtimeMs < Math.max(statSync(RUNTIME).mtimeMs, statSync(RATTLE).mtimeMs)) {
    whole(path, (partial) => rattle("mir", ...LIBRARY_OPTION, "--crate-name", "ygg_runtime", "--output", partial, ...imports(["core"]), RUNTIME));
  }
  return path;
}

/** Whether any of a program's files names the crate. */
function usesWeb(source: string): boolean {
  const folder = dirname(source);
  const files = /^(pub )?mod \w+;/m.test(readFileSync(source, "utf8")) ? readdirSync(folder, { recursive: true, encoding: "utf8" }).map((it) => join(folder, it)) : [source];
  return files.some((it) => /\.r[ts]$/.test(it) && readFileSync(it, "utf8").includes("ygg_web"));
}

const read = new Map<string, MirFile>();
function library(path: string): MirFile {
  let file = read.get(path);
  if (!file) read.set(path, (file = readMir(readFileSync(path))));
  return file;
}

/**
 * The MIR of the standard library, of the compiler's runtime, and then of this file. `keep` uses
 * what an earlier run wrote for the file, so it is only for sources that never change.
 */
export function mirOf(source: string, name?: string, keep = false, crates: Crate[] = []): MirFile[] {
  mkdirSync(BUILD, { recursive: true });
  const libraries = usesWeb(source) ? [...LIBRARIES, "ygg_web"] : LIBRARIES;
  return [
    ...libraries.map((it) => library(libraryFile(it, "mir"))), library(runtimeFile()),
    ...crates.map((it) => readMir(readFileSync(mirFile(it.root, LIBRARIES, it.name)))),
    readMir(readFileSync(mirFile(source, libraries, name, keep, crates.flatMap(crateImports)))),
  ];
}

/** Runs a program in Rattle's interpreter, which stops at undefined behavior. */
export function interpret(source: string): string {
  const name = crateName(source);
  const outcome = join(BUILD, `${name}.outcome`);
  const files = [...LIBRARIES.map((it) => libraryFile(it, "mir")), mirFile(source, LIBRARIES)];
  const printed = execFileSync(RATTLE, ["interpret", "--crate-name", name, "--output", outcome, ...files], {
    encoding: "utf8", maxBuffer: 1 << 26,
  });
  const ended = readFileSync(outcome, "utf8").trim();
  if (!ended.startsWith("returned") && !ended.startsWith("exited")) throw new Error(`the interpreter ${ended}`);
  return printed;
}

/** Builds a program for Linux with Rattle's own backend. */
export function buildNative(source: string, output: string) {
  const name = crateName(source);
  rattle(
    "build", "--unproved", ...LIBRARY_OPTION, "--crate-name", name, "--output", output,
    ...LIBRARIES.map((it) => [`${it}=${rootOf(it)}`, ...DEPENDENCIES[it]].join(",")),
    `${name}=${source},core,std`,
  );
}
