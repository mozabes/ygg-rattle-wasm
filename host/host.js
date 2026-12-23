// What a compiled program needs from outside: the few system calls that every thread answers for
// itself. A kernel answers the rest. It is plain JS, so that a page can import it as it is.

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
 *
 * With `ask(name, args)`, that answers all that isn't about time or chance, and `write` and `input`
 * aren't used. `more` has further functions for the program's `rattle` imports.
 */
export function createHost({ write = () => {}, input = new Uint8Array(), sleep = () => {}, onMissing = () => {}, ask = null, more = {}, processors = 1, id = 1 } = {}) {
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
      reported += new TextDecoder().decode(bytes(text, size).slice());
      return ask ? ask("write", [2n, text, size]) : calls.write(2n, text, size);
    },
    exit_group(status) {
      throw new Exit(Number(BigInt.asUintN(8, status)));
    },
    clock_gettime(clock, to) {
      return putTime(to, clock === 0n ? Date.now() : performance.now());
    },
    nanosleep(time) {
      if (!time) return -14n;
      sleep(Number(view().getBigInt64(at(time), true)) * 1000 + Number(view().getBigInt64(at(time) + 8, true)) / 1e6);
      return 0n;
    },
    // A wait for another thread, with a limit in nanoseconds. No thread will come.
    wait(limit) {
      sleep(Number(limit) / 1e6);
    },
    clock_nanosleep(clock, flags, time) {
      if (!(flags & 1n) || !time) return calls.nanosleep(time);
      // Until this time, and not for it.
      const until = Number(view().getBigInt64(at(time), true)) * 1000 + Number(view().getBigInt64(at(time) + 8, true)) / 1e6;
      sleep(Math.max(0, until - (clock === 0n ? Date.now() : performance.now())));
      return 0n;
    },
    getrandom(to, size) {
      const part = bytes(to, size), made = new Uint8Array(Math.min(part.length, 65536));
      // Shared memory can't be filled in place.
      for (let i = 0; i < part.length; i += made.length) part.set(crypto.getRandomValues(made).subarray(0, part.length - i), i);
      return size;
    },
    // Only a module that is compiled for threads can start one, and a refusal is something that a program has to expect.
    spawn() {
      onMissing("spawn");
      return 0;
    },
    sched_yield: () => 0n,
    /** Which processors there are, as bits. */
    sched_getaffinity(_thread, size, to) {
      const count = Math.min(processors, 64), all = bytes(to, 8n);
      if (size < 8n) return -22n;
      all.forEach((_, i) => (all[i] = 0xff >> Math.max(0, Math.min(8, 8 * (i + 1) - count))));
      return 8n;
    },
    getpid: () => 1n,
    gettid: () => BigInt(id),
    ...(ask ? {} : {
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
    }),
    ...more,
  };
  const other = (name) => ask ? (...args) => ask(name, args) : () => (onMissing(name), NO_SUCH_CALL);

  return {
    /** The import object's `rattle` module. Any other system call fails, as on a kernel without it. */
    rattle: new Proxy(calls, { get: (own, name) => (Object.hasOwn(own, name) ? own[name] : other(name)), has: () => true }),
    /** Call this with the instance's memory before running anything. */
    attach(its) {
      memory = its;
    },
  };
}

/** What the compiler left for the host in a module. */
export function notesOf(module) {
  const [section] = WebAssembly.Module.customSections(module, "rattle");
  return section ? JSON.parse(new TextDecoder().decode(section)) : {};
}

/** Puts a program's arguments and environment where it looks for them. Without a call, both are empty. */
export function giveInputs(memory, notes, args, env) {
  if (notes.inputs === undefined || (!args.length && !Object.keys(env).length)) return;
  const encoder = new TextEncoder();
  const texts = [...args, ...Object.entries(env).map(([name, value]) => `${name}=${value}`)].map((it) => encoder.encode(`${it}\0`));
  const pointers = 8 * (texts.length + 2), size = pointers + texts.reduce((n, it) => n + it.length, 0);
  const start = memory.grow(Math.ceil(size / 65536)) * 65536;
  const view = new DataView(memory.buffer), put = (at, value) => view.setBigUint64(at, BigInt(value), true);
  let at = start + pointers, slot = start, firstVariable = at;
  texts.forEach((text, i) => {
    if (i === args.length) firstVariable = at;
    // Each list of pointers ends with a null.
    if (i === args.length) slot += 8;
    put(slot, at);
    new Uint8Array(memory.buffer).set(text, at);
    slot += 8;
    at += text.length;
  });
  if (texts.length === args.length) firstVariable = at;
  [start + pointers, firstVariable, at, start, start + 8 * (args.length + 1), start + pointers].forEach((it, i) => put(notes.inputs + 8 * i, it));
}
