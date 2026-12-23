// Runs a compiled program in Node as a native one would run: with its files, network and threads.

import fs from "node:fs";
import { availableParallelism } from "node:os";
import { isatty } from "node:tty";
import { Worker } from "node:worker_threads";
import { Abort, createHost, Exit, giveInputs, notesOf } from "./host.js";
import { createKernel, WAITS } from "./kernel.js";
import { nodeNetwork } from "./node-network.js";
import { createPool, endOf } from "./threads.js";

/** What a shell reports for a native program that panics, and for one that runs out of stack or memory. */
const PANICKED = 132, OVERFLOWED = 133;

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => void Atomics.wait(sleeper, 0, 0, ms);
/** An output that is a pipe may be full for a moment. */
const patiently = (act) => {
  for (;;) {
    try {
      return act();
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      sleep(1);
    }
  }
};
export function writeAll(writeSync, fd, bytes) {
  for (let at = 0; at < bytes.length; ) at += patiently(() => writeSync(fd, bytes, at));
}

const realFiles = Object.assign(Object.create(fs), {
  userId: () => process.getuid?.() ?? 0,
  // Linux gives an open folder a path that stays right when it is moved.
  folderPath: process.platform === "linux" ? (fd) => `/proc/self/fd/${fd}` : undefined,
});

const statusOf = (end) => {
  if ("status" in end) return end.status;
  if ("kind" in end) return end.kind === 0 ? PANICKED : OVERFLOWED;
  throw new Error(end.error);
};

/**
 * Runs `main`, and gives the status that the program ends with. Options that are left out are this
 * process's own: `args` (the first is the program's name), `env`, `cwd`, `input` as bytes, and
 * `write(fd, bytes)` for its two outputs. `files` can be `memoryFiles()`, to keep it from the real ones, and
 * `network` can be `loopback()`. `onMissing(name)` hears of system calls that don't exist here.
 *
 * @param {WebAssembly.Module | Uint8Array} program
 * @param {{
 *   args?: string[], env?: Record<string, string | undefined>, cwd?: string, input?: Uint8Array,
 *   write?: (fd: number, bytes: Uint8Array) => void, files?: object, network?: object, onMissing?: (name: string) => void,
 * }} options
 * @returns {Promise<number>}
 */
export async function run(program, { args = ["program"], env = process.env, cwd = process.cwd(), input, write, files, network, onMissing = () => {} } = {}) {
  const module = program instanceof WebAssembly.Module ? program : new WebAssembly.Module(program);
  const isThreaded = !!notesOf(module).threads, hasOwnOutput = !write;
  let read = 0;
  const outside = {
    write: write ?? ((fd, bytes) => writeAll(fs.writeSync, fd, bytes)),
    isTerminal: (fd) => (fd === 0 ? !input : hasOwnOutput) && isatty(fd),
    stat: (fd) => ((fd === 0 ? !input : hasOwnOutput) ? fs.fstatSync(fd, { bigint: true }) : undefined),
    // With threads, waiting for input here would keep the others from their files.
    input(push, end) {
      if (input) return push(input), end();
      process.stdin.on("data", push).on("end", end).on("error", end);
    },
    readNow: isThreaded ? null : (to) => {
      if (!input) return patiently(() => fs.readSync(0, to));
      const part = input.subarray(read, read + to.length);
      to.set(part);
      read += part.length;
      return part.length;
    },
  };
  const own = network === undefined ? nodeNetwork() : network;
  const kernel = createKernel({ files: files ?? realFiles, network: own, outside, cwd: files ? "/" : cwd });

  if (!isThreaded) return statusOf(runHere(module, kernel, { args, env, onMissing }));
  const end = await new Promise((done, failed) => {
    const pool = createPool(module, {
      kernel, args, env, onMissing, hasOwnOutput, onEnd: done, processors: availableParallelism(),
      makeWorker(first, hear) {
        const worker = new Worker(new URL("./node-thread.js", import.meta.url), { workerData: first, execArgv: [], resourceLimits: { stackSizeMb: Math.min(1024, Math.max(4, Math.ceil(first.stackSize / 2 ** 20))) } });
        worker.on("message", hear).on("error", (error) => hear(endOf(error)));
        return { stop: () => void worker.terminate() };
      },
    });
    pool.runMain().catch(failed);
  });
  kernel.close();
  if (!input) process.stdin.pause().unref?.();
  await own?.settle?.();
  return statusOf(end);
}

/** Runs a program without threads on this one. */
function runHere(module, kernel, { args, env, onMissing }) {
  const ask = (name, given) => {
    if (!kernel.has(name)) return onMissing(name), -38n;
    let answer;
    const value = kernel.call(name, given, (it) => (answer = it));
    if (value !== WAITS) return value;
    while (answer === undefined) {
      if (kernel.next === Infinity) throw new Error(`the program waits in ${name} for something that only it could do`);
      sleep(Math.max(0, kernel.next - performance.now()));
      kernel.tick();
    }
    return answer;
  };
  const host = createHost({ ask, sleep, onMissing });
  const { exports } = new WebAssembly.Instance(module, { rattle: host.rattle });
  host.attach(exports.memory);
  kernel.attach(exports.memory);
  giveInputs(exports.memory, notesOf(module), args, env);
  try {
    return { status: exports.main() ?? 0 };
  } catch (error) {
    if (error instanceof Exit || error instanceof Abort || error instanceof RangeError) return endOf(error instanceof RangeError ? new Abort(1) : error);
    throw error;
  }
}
