// Threads: each is a worker with its own instance of the module, over one shared memory.
//
// A worker asks for a system call by leaving it in its own small piece of shared memory, and sleeps
// until the answer is there. Whoever made the pool answers, from its event loop or, if it runs
// the program's own code, while that waits. Workers are used again, since starting one is slow.

import { Abort, createHost, Exit, giveInputs, notesOf } from "./host.js";
import { WAITS } from "./kernel.js";

/** The words in a worker's piece of shared memory. The arguments and the answer are longs after these. */
const CALL = 0, NAME = 1, COUNT = 2, JOB = 3, ENDED = 4, OWN_OUTPUT = 5;
const LONGS = 32, ANSWER = 8, ARGUMENT = 9, MAIL = LONGS + 80;
const ASKED = 1, ANSWERED = 2;
const IDLE = 0, STARTING = 1, RUNNING = 2;
const PAGE = 65536, SMALL_PAGE = 4096, LARGE_PAGE = 2 ** 21, DEFAULT_STACK = 1 << 20, MOST_THREADS = 1000;

/** Hands out memory after a program's own data, and takes it back. Linux does this in pages of 4 KiB. */
class Pages {
  /** What is free, as `[start, end]` in order, with no two that touch. */
  free = [];
  constructor(memory) {
    this.memory = memory;
  }
  /** Gives the start of this many bytes, or 0 if there is no more memory. */
  take(size, isClear = true) {
    size = Math.ceil(size / SMALL_PAGE) * SMALL_PAGE;
    // Rattle's heap wants its large parts aligned, and asks for twice as much if they aren't.
    for (const align of size >= LARGE_PAGE / 2 ? [LARGE_PAGE, SMALL_PAGE] : [SMALL_PAGE]) {
      const startIn = ([start]) => Math.ceil(start / align) * align;
      const end = this.memory.buffer.byteLength;
      let part = this.free.find((it) => startIn(it) + size <= it[1]);
      if (!part) {
        // What is free at the end only needs the rest.
        const last = this.free.at(-1)?.[1] === end ? this.free.at(-1) : [end, end];
        const more = Math.ceil((startIn(last) + size - end) / PAGE);
        try {
          this.memory.grow(more);
        } catch {
          continue;
        }
        this.give(end, more * PAGE);
        part = this.free.at(-1);
      }
      const start = startIn(part), [first, partEnd] = part;
      const rest = [[first, start], [start + size, partEnd]].filter(([from, to]) => from < to);
      this.free.splice(this.free.indexOf(part), 1, ...rest);
      // What was just added is clear already.
      if (isClear && start < end) new Uint8Array(this.memory.buffer, start, Math.min(size, end - start)).fill(0);
      return start;
    }
    return 0;
  }
  give(start, size) {
    if (!size) return;
    let end = start + Math.ceil(size / SMALL_PAGE) * SMALL_PAGE;
    let i = this.free.findIndex((it) => it[1] >= start);
    if (i < 0) i = this.free.length;
    let count = 0;
    while (this.free[i + count]?.[0] <= end) {
      start = Math.min(start, this.free[i + count][0]);
      end = Math.max(end, this.free[i + count][1]);
      count++;
    }
    this.free.splice(i, count, [start, end]);
  }
}

/** The system calls and other imports that a module has, in one order for all of its threads. */
const namesOf = (module) => WebAssembly.Module.imports(module).filter((it) => it.module === "rattle").map((it) => it.name);
const outsideOf = (module, given) => {
  const own = {};
  for (const it of WebAssembly.Module.imports(module)) {
    if (it.module === "env") own[it.name] = given?.[it.name] ?? (() => { throw new Error(`only the page's own thread can call ${it.name}`); });
  }
  return own;
};

/** Compares and sleeps as Linux's futex does. It may come back early, as that may. */
const words = (memory, pointer) => new Int32Array(memory.buffer, Number(BigInt.asUintN(32, pointer)), 1);

/** Runs in a worker, and never returns. `post` tells the pool how the program ended. */
export function runThreads({ module, memory, mail, processors, id }, post, writeNow = null) {
  const state = new Int32Array(mail, 0, 8), longs = new BigInt64Array(mail, LONGS), names = namesOf(module);
  const numbers = new Map(names.map((it, i) => [it, i])), sleeper = new Int32Array(new SharedArrayBuffer(4));
  const ask = (name, args) => {
    if (writeNow && name === "write" && (args[0] === 1n || args[0] === 2n) && Atomics.load(state, OWN_OUTPUT)) {
      writeNow(Number(args[0]), new Uint8Array(memory.buffer, Number(args[1]), Number(args[2])).slice());
      return args[2];
    }
    args.forEach((it, i) => (longs[i] = it));
    state[COUNT] = args.length;
    state[NAME] = numbers.get(name) ?? -1;
    Atomics.store(state, CALL, ASKED);
    post("call");
    while (Atomics.load(state, CALL) === ASKED) Atomics.wait(state, CALL, ASKED);
    return longs[ANSWER];
  };
  const host = createHost({
    ask, processors, id,
    sleep: (ms) => void Atomics.wait(sleeper, 0, 0, ms),
    more: {
      memory,
      start_thread: (...args) => Number(ask("start_thread", args)),
      wait_for_change: (pointer, expected, limit) =>
        void Atomics.wait(words(memory, pointer), 0, expected, limit < 0n ? Infinity : Number(limit) / 1e6),
    },
  });
  host.attach(memory);
  const { exports } = new WebAssembly.Instance(module, { rattle: host.rattle, env: outsideOf(module) });
  post("ready");
  for (;;) {
    while (Atomics.load(state, JOB) !== STARTING) Atomics.wait(state, JOB, IDLE);
    Atomics.store(state, JOB, RUNNING);
    exports.stackTop.value = Number(longs[0]);
    exports.stackLimit.value = Number(longs[1]);
    exports.threadLocals.value = Number(longs[2]);
    const entry = Number(longs[3]);
    try {
      if (entry) exports.table.get(entry)(longs[ARGUMENT]);
      else {
        post({ status: exports.main() ?? 0 });
        return;
      }
    } catch (error) {
      Atomics.store(state, ENDED, 1);
      post(endOf(error));
      return;
    }
    Atomics.store(state, JOB, IDLE);
    post("idle");
  }
}
/** How a program ended, in a form that can go between threads. */
export const endOf = (error) =>
  error instanceof Exit ? { status: error.status }
  : error instanceof Abort ? { kind: error.kind, text: error.message }
  : error instanceof RangeError && /call stack/i.test(error.message) ? { kind: 1, text: "ran out of stack" }
  : { error: error?.stack ?? String(error) };

/**
 * Makes ready to run a module that was compiled with threads. `makeWorker(first, hear)` starts a worker
 * that calls `runThreads` with `first`, and gives `{ stop }`. `onEnd` hears how the program ended.
 *
 * With `onlyReady`, a thread is refused if no worker is ready for it: a new one can't start while
 * the program runs on the same thread as the event loop.
 */
export function createPool(module, { kernel, makeWorker, onEnd, args = [], env = {}, onlyReady = false, processors = 1, onMissing = () => {}, hasOwnOutput = false }) {
  const { threads, ...notes } = notesOf(module);
  if (!threads) throw new Error("this module was compiled without threads");
  const memory = new WebAssembly.Memory({ initial: threads.pages, maximum: threads.maxPages, shared: true });
  const names = namesOf(module), workers = [], pages = new Pages(memory);
  // The program's first thread is 1, and that is this one if a page calls it.
  let isOver = false, lastId = onlyReady ? 1 : 0;
  kernel.attach(memory);

  const end = (how) => {
    if (isOver) return;
    isOver = true;
    for (const it of workers) it.stop();
    onEnd(how);
  };
  const addWorker = (stackSize = DEFAULT_STACK) => {
    const mail = new SharedArrayBuffer(MAIL), state = new Int32Array(mail, 0, 8);
    const own = { state, longs: new BigInt64Array(mail, LONGS), block: null, stackSize, stop: () => {}, ready: null };
    own.ready = new Promise((done) => {
      own.stop = makeWorker({ module, memory, mail, processors, id: ++lastId, stackSize }, (message) => {
        if (message === "ready") done();
        else if (isOver) return;
        else if (message === "call") serve(own);
        else if (message !== "idle") end(message);
      }).stop;
    });
    state[OWN_OUTPUT] = hasOwnOutput && kernel.hasOwnOutputs ? 1 : 0;
    workers.push(own);
    return own;
  };

  /** Memory for a stack and, after it, the thread's own variables. */
  const takeBlock = (stackSize) => {
    const size = Math.ceil(stackSize / 64) * 64 + threads.localsSize + threads.localsAlign + 64, start = pages.take(size, false);
    if (!start) return null;
    const locals = Math.floor((start + size - threads.localsSize) / threads.localsAlign) * threads.localsAlign;
    new Uint8Array(memory.buffer, locals, threads.localsSize).fill(0);
    return { start, size, locals };
  };
  const reclaim = (own) => {
    if (own.block && Atomics.load(own.state, JOB) === IDLE) {
      pages.give(own.block.start, own.block.size);
      own.block = null;
    }
    return !own.block && !own.isTaken;
  };
  const give = (own, entry, argument, top, limit, locals) => {
    [top, limit, locals, entry].forEach((it, i) => (own.longs[i] = BigInt(it)));
    own.longs[ARGUMENT] = argument;
    Atomics.store(own.state, JOB, STARTING);
    Atomics.notify(own.state, JOB);
  };
  /** Starts a thread, or refuses, as Linux does when there are too many. */
  const startThread = (entry, argument, stackSize) => {
    stackSize = Number(BigInt.asUintN(64, stackSize)) || DEFAULT_STACK;
    // A worker's own stack, which holds the calls, can't grow later.
    let own = workers.filter(reclaim).find((it) => it.stackSize >= stackSize);
    if (!own && (onlyReady || workers.length >= MOST_THREADS)) {
      onMissing(onlyReady ? "a ready worker" : "a thread");
      return 0;
    }
    const block = takeBlock(stackSize);
    if (!block) return 0;
    own ??= addWorker(Math.max(stackSize, DEFAULT_STACK));
    own.block = block;
    give(own, Number(entry), argument, block.locals & ~63, block.start, block.locals);
    return 1;
  };

  const call = (name, given, done) => {
    if (name === "start_thread") return BigInt(startThread(...given));
    if (name === "map_pages") return BigInt(pages.take(Number(BigInt.asUintN(64, given[0]))));
    if (name === "unmap_pages") return pages.give(...given.map(Number)), 0n;
    if (!kernel.has(name)) {
      onMissing(name);
      return -38n;
    }
    const answer = kernel.call(name, given, done);
    if (hasOwnOutput && /^(dup|close)/.test(name) && !kernel.hasOwnOutputs) for (const it of workers) Atomics.store(it.state, OWN_OUTPUT, 0);
    return answer;
  };
  /** Answers a worker, if it asks. */
  const serve = (own) => {
    if (isOver || own.isAsking || Atomics.load(own.state, CALL) !== ASKED) return;
    own.isAsking = true;
    const answer = (value) => {
      own.isAsking = false;
      own.longs[ANSWER] = value;
      Atomics.store(own.state, CALL, ANSWERED);
      Atomics.notify(own.state, CALL);
    };
    const value = call(names[own.state[NAME]], Array.from(own.longs.subarray(0, own.state[COUNT])), answer);
    if (value !== WAITS) answer(value);
  };
  /** What the thread with the event loop does while its own program waits. */
  const serveAll = () => {
    for (const it of workers) {
      if (Atomics.load(it.state, ENDED)) throw new Abort(0, "another thread ended the program");
      serve(it);
    }
    kernel.tick();
  };

  return {
    memory, serveAll, end,
    /** Starts workers ahead, and waits until they can run. */
    prepare: (count) => Promise.all(Array.from({ length: count }, () => addWorker().ready)),
    /** Runs `main` in a worker of its own. */
    async runMain() {
      const own = addWorker(threads.stackSize);
      own.isTaken = true;
      const nothing = new Proxy({ memory }, { get: (it, name) => it[name] ?? (() => 0), has: () => true });
      setUp((await WebAssembly.instantiate(module, { rattle: nothing, env: outsideOf(module) })).exports);
      give(own, 0, 0n, threads.stackTop, threads.stackTop - threads.stackSize, startLocals());
    },
    /** An instance for this thread, for a program whose functions a page calls. */
    async instance(imports) {
      const limit = (ms) => {
        const until = performance.now() + ms;
        while (performance.now() < until) serveAll();
      };
      const host = createHost({
        processors, onMissing, sleep: limit,
        ask(name, given) {
          let answer;
          const value = call(name, given, (it) => (answer = it));
          if (value !== WAITS) return value;
          while (answer === undefined) serveAll();
          return answer;
        },
        more: {
          memory,
          start_thread: startThread,
          // A page's own thread can't sleep, so it goes round until something changes.
          wait_for_change(pointer, expected, wait) {
            const own = words(memory, pointer), until = performance.now() + Math.min(wait < 0n ? 1 : Number(wait) / 1e6, 1);
            do serveAll();
            while (Atomics.load(own, 0) === expected && performance.now() < until);
          },
        },
      });
      host.attach(memory);
      const { exports } = await WebAssembly.instantiate(module, { rattle: host.rattle, env: outsideOf(module, imports?.env) });
      setUp(exports);
      exports.stackLimit.value = threads.stackTop - threads.stackSize;
      exports.threadLocals.value = startLocals();
      return exports;
    },
  };

  function startLocals() {
    return Math.ceil(pages.take(threads.localsSize + threads.localsAlign) / threads.localsAlign) * threads.localsAlign;
  }
  /** Puts the program's data and arguments in memory, once. */
  function setUp(exports) {
    exports.initialize();
    giveInputs(memory, notes, args, env);
  }
}
