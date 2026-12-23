# ygg-rattle-wasm

Compiles [Rattle](https://github.com/anthropics/rattle) to WebAssembly.

Rattle itself only targets x86-64 Linux. This reads the MIR that `rattle mir` writes and turns it
into wasm, so it needs no changes to Rattle's compiler. It has no dependencies.

```sh
npm run start -- FILE.rt            # compiles a program and runs it in Node
npm run build -- examples/add.rt    # writes build/add.wasm
npm run mir -- examples/add.rt      # prints the MIR
npm test
npm run programs                    # runs Rattle's own test programs
```

It needs Node 22.6 or later and a built Rattle compiler at `../rattle/rattle/build/rattle`. Set
`RATTLE_HOME` if it is somewhere else.

## What works

The language, both dialects of it, and the standard library: `Vec`, `String`, maps, `println!`,
closures, `dyn`, `async`, 128-bit integers and SIMD (as plain code, one lane at a time). Of the
tests in Rattle's own repo, 734 programs give the output that they should.

What doesn't:

- **Threads.** Starting one fails, as on a system that has run out of them.
- **Files, sockets and arguments.** Only output, input, the clock and random numbers are there.
- **More than 4 GiB of memory**, and memory is never given back to the browser.

## Drawing from Rattle

`ygg_web` (in `web/`) has WebGPU for Rattle. Its calls go from wasm to a small JS file and then to
the browser, all on the page's own thread, and buffers upload straight from wasm's memory.
There are textures, bind groups, stencil, multisampling and passes that draw to a texture, which
`ygg-animation-rattle` uses.

```rust
let mut frame = Frame::begin([0.05, 0.05, 0.08, 1.0]);
frame.pipeline(&scene.pipeline);
frame.bind(&scene.group);
frame.draw(3, 1);
```

`examples/triangle.rt` is a whole program. To see it, build it, run
`python3 -m http.server 5203` here and open `localhost:5203/examples/triangle.html`.

A page's program exports functions with `#[unsafe(no_mangle)] pub extern "C" fn`, and declares what
it calls in JS in `unsafe extern "C"`. It also needs a `main`, even an empty one, since that is what
gives a crate its allocator.

A program of several crates names the others with `--with NAME=ROOT`.
[ygg-rattle-particle-demo](https://github.com/mozabes/ygg-rattle-particle-demo) is one.

## Proofs

`npm run prove -- FOLDER` runs Rattle's prover on a crate, without Bazel. The folder has `src/`, and
`specs/` and `proofs/` if it needs them. The crate may only use `core`, whose own proofs aren't
checked again. The first run takes about half a minute, and later ones a second or two.

## Good to know

- **No proof covers the wasm.** Rattle's theorem is about its x86 output.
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
- **Size:** `tidy.ts` keeps values on wasm's stack, lets locals share a place, and drops blocks and jumps
  that do nothing. On the ygg-animation player it cuts the gzipped file from 1.7 MB to 0.6 MB.

`wasm-opt -O3` no longer makes the player clearly faster, though it still makes it smaller.
No SIMD is made by itself.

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
| `src/link.ts` | The whole module: which functions, statics, tables, imports and exports |
| `src/wasm.ts` | Writes wasm's binary format |
| `src/rattle.ts` | Runs the Rattle compiler |
| `src/prove.ts` | Runs the prover |
| `src/host.js` | What a program asks its system for, in a page or in Node |
| `runtime/` | Arithmetic that wasm lacks, in Rattle |
| `web/` | `ygg_web`, and `gpu.js`, the page's half of it |

`npm test` runs each function in `examples/scalars.rt` as wasm, as a native program, and in
Rattle's interpreter, which stops at undefined behavior.
