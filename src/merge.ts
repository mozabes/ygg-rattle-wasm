// The last step over the whole module: functions that turned out the same become one, a function with
// a single call goes in its place, and those that nothing uses are left out.

import { encode, inlined, tidyCode, withResults, type Instruction } from "./tidy.ts";
import { typeKey, type TidyFunction } from "./wasm.ts";

const CALL = 0x10;
/** A call's own bytes. A body that takes about as many costs nothing in place of each call. */
const TINY = 8;
/** Browsers spend long on a huge function, so none grows past this many instructions. */
const HUGE = 12_000;

/** Gives the functions that are left, and the number that each has now. `kept` are those that a table or an export names. */
export function merge(functions: TidyFunction[], importCount: number, kept: number[]): { functions: TidyFunction[]; numberOf: (index: number) => number } {
  /** Which function now stands for each. */
  const standsFor = functions.map((_, i) => i);
  const find = (index: number): number => {
    let i = index - importCount;
    if (i < 0) return index;
    while (standsFor[i] !== i) i = standsFor[i] = standsFor[standsFor[i]];
    return i + importCount;
  };
  const redirect = (code: Instruction[]) => code.map((it) => (it.op === CALL && find(it.n) !== it.n ? { ...it, n: find(it.n) } : it));

  /** Functions with the same code, once each call names what stands for the function that it calls. */
  const unify = () => {
    for (let changed = true; changed;) {
      changed = false;
      const byCode = new Map<string, number>();
      functions.forEach((it, i) => {
        if (standsFor[i] !== i) return;
        it.code = redirect(it.code);
        const key = `${typeKey(it)};${it.locals};${Buffer.from(encode(it.code)).toString("latin1")}`;
        const same = byCode.get(key);
        if (same === undefined) return void byCode.set(key, i);
        standsFor[i] = same;
        changed = true;
      });
    }
  };

  /** Puts bodies in place of calls, callees first, and returns whether there were any. */
  const paste = (): boolean => {
    const calls = new Int32Array(functions.length), isKept = new Set(kept.map((it) => find(it) - importCount));
    const isUsed = reachable();
    functions.forEach((it, i) => isUsed[i] && it.code.forEach((own) => own.op === CALL && own.n >= importCount && calls[find(own.n) - importCount]++));
    const done = new Uint8Array(functions.length);
    let changed = false;
    const visit = (i: number) => {
      if (done[i]) return;
      done[i] = 1;
      const own = functions[i];
      let size = own.code.length, hasPasted = false;
      const bodyOf = (index: number): TidyFunction | null => {
        const k = find(index) - importCount;
        if (k < 0 || k === i) return null;
        const body = functions[k];
        const isOnly = calls[k] === 1 && !isKept.has(k);
        if (!isOnly && body.code.length > TINY || size + body.code.length > HUGE) return null;
        // Two that call each other could go on forever.
        if (body.code.some((it) => it.op === CALL && [i, k].includes(find(it.n) - importCount))) return null;
        size += body.code.length;
        hasPasted = true;
        return body;
      };
      for (const it of own.code) if (it.op === CALL && it.n >= importCount) visit(find(it.n) - importCount);
      const next = inlined(own, bodyOf);
      if (!hasPasted) return;
      Object.assign(own, tidyCode(next.code, own, next.locals));
      changed = true;
    };
    functions.forEach((_, i) => isUsed[i] && visit(i));
    return changed;
  };

  const reachable = (): Uint8Array => {
    const isUsed = new Uint8Array(functions.length), left = kept.map((it) => find(it) - importCount).filter((it) => it >= 0);
    while (left.length) {
      const i = left.pop()!;
      if (isUsed[i]) continue;
      isUsed[i] = 1;
      for (const it of functions[i].code) if (it.op === CALL && it.n >= importCount) left.push(find(it.n) - importCount);
    }
    return isUsed;
  };

  unify();
  if (paste()) unify();

  const isUsed = reachable(), numbers = new Int32Array(functions.length), left: TidyFunction[] = [];
  functions.forEach((it, i) => isUsed[i] && standsFor[i] === i && (numbers[i] = left.push(it) - 1));
  const numberOf = (index: number) => {
    const to = find(index);
    return to < importCount ? to : importCount + numbers[to - importCount];
  };
  for (const it of left) it.code = withResults(it.code, [...it.parameters, ...it.locals]).map((own) => (own.op === CALL ? { ...own, n: numberOf(own.n) } : own));
  return { functions: left, numberOf };
}
