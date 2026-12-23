// Runs a compiled program in a page: with files in memory, a network inside the page, and threads.
//
// A program with threads needs shared memory, which browsers only give to a page that is served with
// `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.

import { Abort, createHost, Exit, giveInputs, notesOf } from "./host.js";
import { createKernel, WAITS } from "./kernel.js";
import { loopback } from "./loopback.js";
import { memoryFiles } from "./memory-files.js";
import { createPool, endOf } from "./threads.js";

const toConsole = (fd, bytes) => (fd === 2 ? console.error : console.log)(new TextDecoder().decode(bytes).trimEnd());

async function moduleOf(source) {
  const it = await source;
  if (it instanceof WebAssembly.Module) return it;
  if (!(it instanceof Response)) return WebAssembly.compile(it);
  if (!it.ok) throw new Error(`${it.url} gave ${it.status}`);
  // A server that calls wasm something else still works.
  return it.headers.get("content-type")?.startsWith("application/wasm") ? WebAssembly.compileStreaming(it) : WebAssembly.compile(await it.arrayBuffer());
}

/** What the options that are left out are, and the kernel. */
function prepare(module, { files = memoryFiles(), network = loopback(), write = toConsole, input = new Uint8Array(), cwd = "/", onMissing = (it) => console.warn(`the program asked for ${it}, which a page doesn't have`) }) {
  const { threads } = notesOf(module);
  if (threads && !globalThis.crossOriginIsolated) {
    throw new Error("a program with threads needs a page that is served with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp");
  }
  const outside = { write, input: (push, end) => (typeof input === "function" ? input(push, end) : (push(input), end())) };
  return { files, onMissing, isThreaded: !!threads, kernel: createKernel({ files, network, outside, cwd }) };
}
const poolOf = (module, { kernel, onMissing }, { args, env }, more) =>
  createPool(module, {
    kernel, onMissing, args, env, processors: navigator.hardwareConcurrency,
    makeWorker(first, hear) {
      const worker = new Worker(new URL("./page-thread.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => hear(data);
      worker.onerror = (event) => hear({ error: event.message || "a thread's worker didn't load" });
      worker.postMessage(first);
      return { stop: () => worker.terminate() };
    },
    ...more,
  });

const statusOf = (end) => {
  if ("status" in end) return end.status;
  throw "kind" in end ? new Abort(end.kind, end.text) : new Error(end.error);
};

/**
 * Runs a program's `main`, and gives the status that it ends with. A panic is thrown as an `Abort`.
 * One with threads runs in a worker, so it can wait, and the page stays free.
 *
 * `program` is a module, its bytes or a response. In the options, `files` is a `memoryFiles()`, `args` starts with the
 * program's name, and `input` is bytes or a function that is given `push(bytes)` and `end()`.
 *
 * @typedef {WebAssembly.Module | BufferSource | Response | Promise<Response>} Program
 * @typedef {{
 *   args?: string[], env?: Record<string, string>, files?: ReturnType<typeof memoryFiles>, network?: object,
 *   input?: Uint8Array | ((push: (bytes: Uint8Array) => void, end: () => void) => void),
 *   write?: (fd: number, bytes: Uint8Array) => void, onMissing?: (name: string) => void,
 * }} Options
 * @param {Program} program
 * @param {Options} options
 * @returns {Promise<number>}
 */
export async function run(program, options = {}) {
  const { args = ["program"], env = {} } = options;
  const module = await moduleOf(program), own = prepare(module, options);
  if (own.isThreaded) {
    return statusOf(await new Promise((onEnd, failed) => void poolOf(module, own, { args, env }, { onEnd }).runMain().catch(failed)));
  }
  const { exports } = await here(module, own, { args, env });
  try {
    return exports.main() ?? 0;
  } catch (error) {
    if (error instanceof Exit) return error.status;
    throw error;
  }
}

/**
 * Gives a program's exported functions, for a page to call on its own thread. `imports(memory)` makes the
 * functions that the program declares in `extern "C"`.
 *
 * `threads` is how many it can have at once. They are made ready now, since a page that is waiting
 * for one can't start it. `onEnd` hears if one of them ends the program, as with a panic.
 *
 * @param {Program} program
 * @param {Options & { imports?: (memory: () => WebAssembly.Memory) => object, threads?: number, onEnd?: (end: any) => void }} options
 * @returns {Promise<{ exports: any, files: ReturnType<typeof memoryFiles>, stop: () => void }>}
 */
export async function open(program, { args = ["program"], env = {}, imports = () => ({}), threads = 4, onEnd = (it) => console.error(it), ...options } = {}) {
  const module = await moduleOf(program), own = prepare(module, options);
  if (!own.isThreaded) return { ...(await here(module, own, { args, env, imports })), files: own.files, stop() {} };
  const pool = poolOf(module, own, { args, env }, { onlyReady: true, onEnd: (it) => it.isStopped || onEnd(it) });
  await pool.prepare(threads);
  const exports = await pool.instance({ env: imports(() => pool.memory) });
  return { exports, files: own.files, stop: () => pool.end({ isStopped: true }) };
}

/** An instance of a module without threads. */
async function here(module, { kernel, onMissing }, { args, env, imports }) {
  let memory;
  const host = createHost({
    onMissing,
    ask(name, given) {
      if (!kernel.has(name)) return onMissing(name), -38n;
      let answer;
      const value = kernel.call(name, given, (it) => (answer = it));
      if (value !== WAITS) return value;
      while (answer === undefined) {
        if (kernel.next === Infinity) throw new Error(`the program waits in ${name}, and a page can't`);
        kernel.tick();
      }
      return answer;
    },
  });
  const { exports } = await WebAssembly.instantiate(module, { rattle: host.rattle, env: imports?.(() => memory) ?? {} });
  memory = exports.memory;
  host.attach(memory);
  kernel.attach(memory);
  giveInputs(memory, notesOf(module), args, env);
  return { exports };
}

export { Abort, endOf, Exit, loopback, memoryFiles };
