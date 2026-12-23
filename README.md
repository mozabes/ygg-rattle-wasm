# ygg-rattle-wasm

Compiles [Rattle](https://github.com/anthropics/rattle), Anthropic's verified language, to
WebAssembly. Programs run in browsers and in Node, with threads, files, sockets and WebGPU.

Rattle itself only targets x86-64 Linux. This reads the MIR that `rattle mir` writes and turns it
into wasm, so it needs no changes to Rattle's compiler. The compiler and what it runs programs with
have no dependencies.

This is a personal project. It isn't made or endorsed by Anthropic, and **Rattle's proofs don't
cover the wasm**: its theorem is about its x86 output.

## Start

You need:

- Node 22.6 or later.
- A built Rattle compiler, so x86-64 Linux. Building it takes hours; its own README says how. This
  looks for it at `../rattle/rattle/build/rattle`, and `RATTLE_HOME` can name another `rattle` folder.

The wasm that comes out runs anywhere that wasm does.

```sh
npm run start -- examples/threads.rt        # compiles a program and runs it in Node
npm run start -- examples/files.rt FOLDER   # what follows the file goes to the program
npm run build -- examples/threads.rt        # writes build/threads.wasm
npm run mir -- examples/add.rt              # prints the MIR
npm run build                               # without a file, says what the options are

npm run build:examples && npm run examples  # the examples in a page, at localhost:5205
```

## What works

The language, both dialects of it, and the standard library: `Vec`, `String`, maps, `println!`,
closures, `dyn`, `async`, 128-bit integers, SIMD, threads,
locks, channels, files, pipes, TCP, UDP and Unix sockets, arguments and environment variables.
Of the tests in Rattle's own repo that can run here, 858 of 861 programs give the output that
they should.

What doesn't:

- **More than 4 GiB of memory.** Shared memory also needs its limit set ahead: `--max-memory`, which
  is 1 GiB if you leave it out.
- **Signals, other processes, file locks**, and sending descriptors over a socket.
- **File times** are kept to about a microsecond.
- **C libraries and inline assembly.**

A call that isn't supported gives the program an error. `npm run start -- --missing FILE` shows them.

## Running a program

In Node, a program gets the real files and network unless you give it others:

```js
import { memoryFiles, run } from "ygg-rattle-wasm/node";

const status = await run(bytes, { args: ["program", "/notes"], files: memoryFiles({ "/notes/a.txt": "one" }) });
```

In a page it gets files in memory, and a network that only reaches the program itself, since browsers
have no sockets:

```js
import { memoryFiles, open, run } from "ygg-rattle-wasm/page";

const files = memoryFiles({ "/in.txt": "one" });
await run(fetch("program.wasm"), { files, write: (fd, bytes) => console.log(new TextDecoder().decode(bytes)) });
files.text("/out.txt");

// Or call its functions, on the page's own thread.
const { exports, stop } = await open(fetch("program.wasm"), { threads: 4 });
exports.mandelbrot(800, 4);
```

The package isn't on npm. Import `host/node.js` and `host/page.js` from a clone, or install the
folder.

### Threads

A program that starts threads or uses sockets gets shared memory by itself. All others compile as if there were no
threads, with plain memory. `--no-threads` prevents shared memory, and then starting a thread fails; `--threads`
forces it.

Each thread is a worker. For shared memory, a page has to be served with these headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

A page's own thread can't sleep, so while an `open` program waits there, it spins. Keep those
waits short, or use `run`, which puts a program with threads in a worker.

## Drawing from Rattle

`ygg_web` (in `web/`) has WebGPU for Rattle. Its calls go from wasm to a small JS file and then to
the browser, all on the page's own thread, and buffers upload straight from wasm's memory.
There are textures, bind groups, stencil, multisampling and passes that draw to a texture.

```rust
let mut frame = Frame::begin([0.05, 0.05, 0.08, 1.0]);
frame.pipeline(&scene.pipeline);
frame.bind(&scene.group);
frame.draw(3, 1);
```

`examples/triangle.rt` is a whole program, and `npm run examples` shows it too.

A page's program exports functions with `#[unsafe(no_mangle)] pub extern "C" fn`, and declares what
it calls in JS in `unsafe extern "C"`. It also needs a `main`, even an empty one, since that is what
gives a crate its allocator.

A program of several crates names the others with `--with NAME=ROOT`.

## Proofs

`npm run prove -- FOLDER` runs Rattle's prover on a crate, without Bazel. The folder has `src/`, and
`specs/` and `proofs/` if it needs them. The crate may only use `core`, whose own proofs aren't
checked again. The first run takes about half a minute, and later ones a second or two.

## Good to know

- **Plain Rattle has no run-time checks.** Overflow, or an `as` that changes the number, is
  something you prove can't happen. This tool runs no proofs, so there it gives a wrong answer
  silently. `#![dialect(Rust)]` checks as Rust does.
- **`usize` is 64 bits**, since Rattle fixes that before it writes MIR. In `extern "C"` functions
  it is a plain number in JS, as pointers are.
- **JS sees a `u32` as signed.** Use `>>> 0`.
- **MIR's format isn't stable.** The reader follows Rattle's initial release (3237c14).

## What it optimizes

- **Values:** a variable that is set once stands for its value, so copies and constants take no code.
  Branches that a constant decides are left out.
- **Memory:** a variable that needs an address in MIR stays in locals if nothing really takes it.
- **Calls:** small functions are pasted in place of a call, and larger ones inside loops.
- **Vectors:** a `Simd` of 16, 32 or 64 bytes is one, two or four of wasm's `v128`s, and most operations on it
  are one instruction for each. What wasm lacks is done one lane at a time, as are smaller vectors.
  `--no-simd` does that everywhere, for browsers from before 2023.
- **Size:** `tidy.ts` keeps values on wasm's stack, lets locals share a place, and drops blocks and jumps
  that do nothing. `merge.ts` makes one function of those with the same code, and puts a function with a
  single call in its place. `--no-names` leaves out what functions are called, which only errors and profilers show.

A large program, an animation player, takes 0.47 MB gzipped and runs as fast as when it took 0.83 MB, before
vectors and `merge.ts`. `wasm-opt -O3` still takes 11% off that. Code written with `Simd` runs 1.4 to 1.7 times as
fast as one lane at a time, and 2.5 to 3 times as fast as a plain loop, in two small tests: a polynomial over floats
and counting a byte.

Plain loops aren't turned into vectors.

## Layout

| File | What it does |
|---|---|
| `src/mir.ts` | Reads MIR files |
| `src/print.ts` | Prints MIR |
| `src/types.ts` | Types and their layouts, and which code a trait's method is |
| `src/compile.ts` | One function's MIR to wasm |
| `src/split.ts` | Gives each separate use of a variable a variable of its own |
| `src/emit.ts` | Loads, stores and temporary locals |
| `src/tidy.ts` | The last step over each function: less code, and fewer locals |
| `src/merge.ts` | The last step over the whole module: equal functions, and those with a single call |
| `src/link.ts` | The whole module: which functions, statics, tables, imports and exports |
| `src/wasm.ts` | Writes wasm's binary format |
| `src/rattle.ts` | Runs the Rattle compiler |
| `src/prove.ts` | Runs the prover |
| `src/cli.ts` | The command line |
| `host/node.js`, `host/page.js` | Run a program, in Node or in a page |
| `host/host.js` | A program's imports: the clock, random numbers, and the way to the rest |
| `host/kernel.js` | The system calls: descriptors, files, pipes and sockets |
| `host/threads.js` | Workers, and how a thread's system calls are answered while it sleeps |
| `host/memory-files.js`, `host/loopback.js` | Files and a network that are only in memory |
| `runtime/` | Arithmetic that wasm lacks, in Rattle |
| `web/` | `ygg_web`, and `gpu.js`, the page's half of it |

## Tests

```sh
npm run typecheck
npm run test:host    # the module writer, and threads, files and sockets in Node and Chromium; needs no Rattle
npm test             # the same, and each function in examples/scalars.rt
npm run programs     # Rattle's own test programs, or only those whose names have the text given
```

`npm test` compares each function in `examples/scalars.rt` as wasm, as a native program, and in
Rattle's interpreter, which stops at undefined behavior. `test:host` uses programs that were
compiled before; `npm run fixtures` compiles them again.

## License

[MIT](LICENSE). Rattle is Anthropic's, under Apache 2.0. Wasm that you compile has parts of Rattle's
standard library in it, so that license applies to those parts, as it does to the programs in
[`test/fixtures`](test/fixtures).
