import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { run } from "../host/node.js";
import { compile, type Options } from "./link.ts";
import { printFn } from "./print.ts";
import { crateName, mirOf, RattleError, type Crate } from "./rattle.ts";

const USAGE = `Compiles Rattle to WebAssembly.

  build [options] FILE [OUTPUT.wasm]   compile a program, to build/NAME.wasm if there is no OUTPUT
  run [options] FILE [ARGUMENT...]     compile a program and run it here
  mir [options] FILE                   print the MIR that Rattle gives for a program

  --with NAME=ROOT    another crate that the program uses, by the path of its lib.rt
  --threads           give the program shared memory, even if it starts no thread itself
  --no-threads        never do that, so starting a thread or waiting for a socket fails
  --max-memory MIB    the most that a program with threads can take (1024, or 4096 for run)
  --stack KIB         the main thread's stack in memory (1024, or 8192 for run)
  --no-simd           use no wasm vectors, for browsers from before 2023
  --no-names          leave out what functions are called, for a smaller file
  --export-all        export every function that isn't generic
  --missing           with run, say which functions need something that isn't supported
`;

class UsageError extends Error {}

function parse(words: string[]) {
  const crates: Crate[] = [], options: Options = {}, rest: string[] = [];
  const [command, ...others] = words;
  let showMissing = false;
  while (others.length) {
    const word = others.shift()!;
    const value = () => others.shift() ?? fail(`${word} needs a value`);
    const count = () => {
      const text = value(), n = Number(text);
      return Number.isInteger(n) && n > 0 ? n : fail(`${word} needs a whole number, not ${text}`);
    };
    if (word === "--with") {
      const [, name, root] = /^(\w+)=(.+)$/.exec(value()) ?? fail("--with needs NAME=ROOT");
      crates.push({ name, root });
    } else if (word === "--threads") options.threads = true;
    else if (word === "--no-threads") options.threads = false;
    else if (word === "--max-memory") options.maxMemory = count() * 2 ** 20;
    else if (word === "--stack") options.stackSize = count() * 1024;
    else if (word === "--no-names") options.names = false;
    else if (word === "--no-simd") options.simd = false;
    else if (word === "--export-all") options.exportAll = true;
    else if (word === "--missing") showMissing = true;
    else if (word.startsWith("--")) fail(`there is no option ${word}`);
    else {
      rest.push(word);
      // What comes after the file is the program's own.
      if (command === "run") rest.push(...others.splice(0));
    }
  }
  return { command, crates, options, rest, showMissing };
}
const fail = (message: string): never => {
  throw new UsageError(message);
};

async function main(words: string[]) {
  if (!words.length || words.includes("--help") && words[0] !== "run" || words[0] === "help") return console.log(USAGE);
  const { command, crates, options, rest, showMissing } = parse(words);
  if (!["build", "run", "mir"].includes(command)) fail(`there is no command ${command}`);
  const [source, output] = rest;
  if (!source) fail(`${command} needs a file`);

  if (!existsSync(source)) fail(`there is no file ${source}`);
  const mir = mirOf(source, undefined, false, crates);
  if (command === "mir") {
    const names = new Map(mir.flatMap((c) => [...c.functions, ...c.declarations]).map((it) => [it.id, it.name]));
    for (const f of mir[mir.length - 1].functions) console.log(printFn(f.get(), (id) => names.get(id) ?? id) + "\n");
  } else if (command === "run") {
    const { bytes, missing } = compile(mir, { stackSize: 8 << 20, maxMemory: 2 ** 32, ...options });
    if (showMissing) for (const { name, needs } of missing) console.error(`${name} needs ${needs}`);
    const onMissing = (it: string) => showMissing && console.error(`the program asked for ${it}, which doesn't exist here`);
    process.exitCode = await run(bytes, { args: rest, onMissing });
  } else {
    const path = output ?? join(import.meta.dirname, "../build", crateName(source) + ".wasm");
    const { bytes, missing, functionCount, threads } = compile(mir, options);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    console.log(`${path} (${bytes.length} bytes, ${functionCount} functions${threads ? ", with threads" : ""})`);
    for (const { name, needs } of missing) console.warn(`${name} needs ${needs}, which isn't supported yet, so calling it stops the program`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  // What the user wrote is at fault, so where this program was then is no help.
  if (error instanceof UsageError) console.error(`${error.message}\n\n${USAGE}`);
  else console.error(error instanceof RattleError ? error.message : (error as Error).stack);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
