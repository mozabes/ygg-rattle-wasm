# ygg-rattle-wasm

Compiles [Rattle](https://github.com/anthropics/rattle) to WebAssembly.

Rattle itself only targets x86-64 Linux. This reads the MIR that `rattle mir` writes and turns it
into wasm, so it needs no changes to Rattle's compiler. It has no dependencies.

```sh
npm run build -- examples/add.rt   # writes build/add.wasm
npm run mir -- examples/add.rt     # prints the MIR
npm test
```

It needs Node 22.6 or later and a built Rattle compiler at `../rattle/rattle/build/rattle`. Set
`RATTLE_HOME` if it is somewhere else.

## What works

Functions of integers up to 64 bits, floats and bools, with loops, `match` and calls. Every
function in the file that you compile is exported.

Not yet: structs and tuples, memory (references, slices, statics), generics, traits, closures,
128-bit integers, SIMD and imports from JS. Using one is an error that names the function and what
it needs.

## Good to know

- **No proof covers the wasm.** Rattle's theorem is about its x86 output.
- **Plain Rattle has no run-time checks.** Overflow, or an `as` that changes the number, is
  something you prove can't happen. This tool runs no proofs, so there it gives a wrong answer
  silently. `#![dialect(Rust)]` checks as Rust does, but needs structs, so it mostly doesn't
  compile yet.
- **`usize` is 64 bits**, since Rattle fixes that before it writes MIR. JS sees it as a `BigInt`.
- **JS sees a `u32` as signed.** Use `>>> 0`.
- **MIR's format isn't stable.** The reader follows Rattle's initial release (3237c14).

## Layout

| File | What it does |
|---|---|
| `src/mir.ts` | Reads MIR files |
| `src/print.ts` | Prints MIR |
| `src/compile.ts` | MIR to wasm |
| `src/wasm.ts` | Writes wasm's binary format |
| `src/rattle.ts` | Runs the Rattle compiler |

The test runs each function in `examples/scalars.rt` as wasm, as a native program, and in Rattle's
interpreter, which stops at undefined behavior.
