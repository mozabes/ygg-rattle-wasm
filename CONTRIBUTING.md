# Contributing

Thanks for your interest in `ygg-rattle-wasm`!

This is a personal project that I build for myself, on my own timeline. Issues and pull requests are welcome, but I may take a while to answer, or say no.

## Issues

The most useful report is a small Rattle program, what it prints natively, and what it prints as wasm.

## Pull requests

1. **Open an issue first** for anything large.
2. **One thing per pull request.**
3. **Add a test.** A program in `examples/`, a function in `examples/scalars.rt`, or a case in `test/host.test.ts`.
4. **No runtime dependencies.**

## Checks

CI runs `npm run typecheck` and `npm run test:host`. It can't build Rattle, so if you change the compiler, also run these with a built one:

```bash
npm test
npm run programs
```
