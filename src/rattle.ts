// Runs the Rattle compiler, and keeps the MIR of the libraries that programs use.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { readMir, type MirFile } from "./mir.ts";

const HOME = resolve(process.env.RATTLE_HOME ?? join(import.meta.dirname, "../../rattle/rattle"));
export const RATTLE = join(HOME, "build/rattle");
const BUILD = resolve(import.meta.dirname, "../build");
const LIBRARIES = ["core", "os", "access", "heap", "global", "alloc", "std"];
const LIBRARY_OPTION = ["--library-crates", LIBRARIES.join(",")];

function rattle(...args: string[]) {
  if (!existsSync(RATTLE)) throw new Error(`there is no Rattle compiler at ${RATTLE}; set RATTLE_HOME`);
  try {
    execFileSync(RATTLE, args, { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error: any) {
    throw new Error(error.stderr?.toString().trim() || error.message);
  }
}

type Step = "interface" | "codegen-interface" | "mir";
const DEPENDENCIES: Record<string, string[]> = {
  core: [], os: ["core"], access: ["core", "os"], heap: ["core", "access", "os"], global: ["core"],
  alloc: ["core", "global"], std: ["core", "access", "alloc", "global", "heap", "os"],
};
const rootOf = (library: string) => join(HOME, "library", library, "src/lib.rt");

const imports = (dependencies: string[]) =>
  dependencies.flatMap((it) => [
    "--interface", libraryFile(it, "interface"), "--codegen-interface", libraryFile(it, "codegen-interface"),
  ]);

/** A library's file, made again only when the compiler is newer. */
function libraryFile(library: string, step: Step): string {
  mkdirSync(BUILD, { recursive: true });
  const path = join(BUILD, `${library}.${step}`);
  if (!existsSync(path) || statSync(path).mtimeMs < statSync(RATTLE).mtimeMs) {
    rattle(step, ...LIBRARY_OPTION, "--crate-name", library, "--output", path, ...imports(DEPENDENCIES[library]), rootOf(library));
  }
  return path;
}

function mirFile(source: string, dependencies: string[]): string {
  const name = basename(source, ".rt");
  const output = join(BUILD, `${name}.mir`);
  mkdirSync(BUILD, { recursive: true });
  rattle("mir", ...LIBRARY_OPTION, "--crate-name", name, "--output", output, ...imports(dependencies), source);
  return output;
}

/** The MIR of `core` and of this file, which so far can use only `core`. */
export function mirOf(source: string): MirFile[] {
  return [libraryFile("core", "mir"), mirFile(source, ["core"])].map((it) => readMir(readFileSync(it)));
}

/** Runs a program in Rattle's interpreter, which stops at undefined behavior. */
export function interpret(source: string): string {
  const name = basename(source, ".rt");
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
  const name = basename(source, ".rt");
  rattle(
    "build", "--unproved", ...LIBRARY_OPTION, "--crate-name", name, "--output", output,
    ...LIBRARIES.map((it) => [`${it}=${rootOf(it)}`, ...DEPENDENCIES[it]].join(",")),
    `${name}=${source},core,std`,
  );
}
