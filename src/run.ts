// Runs a compiled program in Node, as a native one would run.
import { writeSync } from "node:fs";
import { Abort, createHost, Exit } from "./host.js";

/** What a shell reports for a native program that panics, and for one that runs out of stack. */
const PANICKED = 132, OVERFLOWED = 133;

export function run(bytes: Uint8Array, input: Uint8Array, write = (fd: number, part: Uint8Array) => void writeAll(fd, part), onMissing = (_: string) => {}): number {
  const host = createHost({ write, input, onMissing, sleep: (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) });
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes as any), { rattle: host.rattle });
  host.attach(exports.memory);
  try {
    return (exports.main as () => number)();
  } catch (error) {
    if (error instanceof Exit) return error.status;
    if (error instanceof Abort) return error.kind === 0 ? PANICKED : OVERFLOWED;
    if (error instanceof RangeError) return OVERFLOWED;
    throw error;
  }
}
function writeAll(fd: number, part: Uint8Array) {
  for (let at = 0; at < part.length; ) at += writeSync(fd, part, at);
}
