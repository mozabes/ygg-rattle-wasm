# Plan

The goal: Rattle code in the browser that draws to a canvas with WebGPU, itself, with no messages
to another thread. First a compiler, then bindings, then particles with a rule that is proved.

## How it works

- **Values.** A small struct or enum is several wasm locals. A large one, or an array, is in a
  stack kept in wasm's memory. `usize` and pointers stay 64-bit, and wrap to 32 at each access.
- **Layouts** follow `logic/semantics/language/src/Layout`, niches included, so bytes match x86's.
- **Generics.** Each function is copied for each set of types. A `dyn` calls through a table.
- **System calls** (`write`, the clock, exit) and `extern "C"` functions are imports from JS.
- **WebGPU.** JS keeps the GPU objects, and Rattle holds numbers for them. Buffers upload straight
  from wasm's memory.
- **Testing.** Each program runs as wasm and as native x86, and the output has to match. The
  tests in Rattle's own repo are the largest source of programs.

## To do

### 1. Structs and memory
- [x] Layouts, with niches and tags
- [x] Structs, tuples, enums and arrays as values
- [x] Load, store, places, stack storage, copying and filling memory
- [x] Statics and constants
- [x] `#![dialect(Rust)]`, with overflow panics

### 2. Generics and the standard library
- [x] Copy generic functions, methods and associated types
- [x] Function pointers and `dyn`
- [x] 128-bit integers, atomics, SIMD in plain code
- [x] Heap, `Vec`, `String`, `println!`
- [x] Rattle's own test programs give the output that they should: 734 do, and the rest need
  threads, files, a network, C code or more than 4 GiB

### 3. The browser
- [x] `extern "C"` as JS imports
- [x] WebGPU bindings: a Rattle module and a small JS file
- [x] A triangle, checked in Chrome

### 4. ygg-rattle-particle-demo
- [x] Particles simulated and drawn from Rattle
- [x] A page on ygg-ui
- [x] Speed measured, and the slow parts of the compiler fixed: inlining made a step 3 times faster

### 5. Proofs
- [x] Get Rattle's prover running here
- [x] Prove that a particle never leaves the box

### Later
- ygg-animation-rattle: a reader and evaluator for `.ygga`, checked against golden frames
- Contracts on the WebGPU bindings
- Threads, wasm SIMD
- Keep more of what is in the stack in memory in wasm locals
