// What a compiled program needs from outside: the few system calls that make sense here.
// It is plain JS, so that a page can import it as it is.

/** The program ended itself, with this status. */
export class Exit extends Error {
  constructor(status) {
    super(`the program exited with ${status}`);
    this.status = status;
  }
}
/** The program stopped at a panic, or ran out of something. */
export class Abort extends Error {
  constructor(kind, text) {
    super(text || ["panicked", "ran out of stack", "ran out of heap", "a type is too large", "ran out of tables"][kind]);
    this.kind = kind;
  }
}

const NO_SUCH_CALL = -38n, NOT_OPEN = -9n;

/**
 * `write(fd, bytes)` gets what the program prints: 1 is its output, and 2 is for errors.
 * `input` is what it reads. `sleep(ms)` may do nothing. `onMissing(name)` hears of what fails here:
 * a system call that isn't one of these, or `spawn` for a thread.
 */
export function createHost({ write, input = new Uint8Array(), sleep = () => {}, onMissing = () => {} }) {
  let memory;
  let read = 0;
  let reported = "";
  const at = (pointer) => Number(BigInt.asUintN(32, pointer));
  const bytes = (pointer, size) => new Uint8Array(memory.buffer, at(pointer), Number(size));
  const view = () => new DataView(memory.buffer);
  const putTime = (pointer, ms) => {
    view().setBigInt64(at(pointer), BigInt(Math.floor(ms / 1000)), true);
    view().setBigInt64(at(pointer) + 8, BigInt(Math.floor((ms % 1000) * 1e6)), true);
    return 0n;
  };
  const vectors = (list, count) =>
    Array.from({ length: Number(count) }, (_, i) => bytes(view().getBigUint64(at(list) + 16 * i, true), view().getBigUint64(at(list) + 16 * i + 8, true)));

  const calls = {
    abort(kind) {
      throw new Abort(kind, reported.trim());
    },
    // A panic's message.
    report(text, size) {
      const part = bytes(text, size).slice();
      reported += new TextDecoder().decode(part);
      write(2, part);
      return size;
    },
    write(fd, from, size) {
      if (fd !== 1n && fd !== 2n) return NOT_OPEN;
      write(Number(fd), bytes(from, size).slice());
      return size;
    },
    writev(fd, list, count) {
      if (fd !== 1n && fd !== 2n) return NOT_OPEN;
      let total = 0;
      for (const part of vectors(list, count)) {
        write(Number(fd), part.slice());
        total += part.length;
      }
      return BigInt(total);
    },
    read(fd, to, size) {
      if (fd !== 0n) return NOT_OPEN;
      const part = input.subarray(read, read + Number(size));
      bytes(to, size).set(part);
      read += part.length;
      return BigInt(part.length);
    },
    exit_group(status) {
      throw new Exit(Number(BigInt.asUintN(8, status)));
    },
    clock_gettime(clock, to) {
      return putTime(to, clock === 0n ? Date.now() : performance.now());
    },
    nanosleep(time) {
      sleep(Number(view().getBigInt64(at(time), true)) * 1000 + Number(view().getBigInt64(at(time) + 8, true)) / 1e6);
      return 0n;
    },
    // A wait for another thread, with a limit in nanoseconds. No thread will come.
    wait(limit) {
      sleep(Number(limit) / 1e6);
    },
    clock_nanosleep(_clock, _flags, time) {
      return calls.nanosleep(time);
    },
    getrandom(to, size) {
      const part = bytes(to, size);
      for (let i = 0; i < part.length; i += 65536) crypto.getRandomValues(part.subarray(i, i + 65536));
      return size;
    },
    // There are no threads yet, and a refusal is something that a program has to expect.
    spawn() {
      onMissing("spawn");
      return 0;
    },
    getpid: () => 1n,
    gettid: () => 1n,
  };

  return {
    /** The import object's `rattle` module. Any other system call fails, as on a kernel without it. */
    rattle: new Proxy(calls, { get: (own, name) => own[name] ?? (() => (onMissing(name), NO_SUCH_CALL)), has: () => true }),
    /** Call this with the instance's memory before running anything. */
    attach(its) {
      memory = its;
    },
  };
}
