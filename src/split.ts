// Gives each separate use of a variable a variable of its own.
//
// Rattle keeps one variable for many short-lived values. One that is assigned once can stand for its
// value, so it helps to tell these apart.

import type { Fn, Node } from "./mir.ts";

/** The statements whose first field is the local that they assign. */
export const ASSIGNS = new Set(["Assign", "Vector", "Bulk", "Call", "ReadConstant", "WithStorage"]);

type Found = { type: number; defs: { node: Node; to: number }[]; seen: { node: Node; to: number }[]; reads: number; isBad: boolean };

/** The statement lists inside a statement. */
function listsOf(s: Node): Node[][] {
  switch (s.k) {
    case "Block": case "Loop": return [s[0]];
    case "WithStorage": return [s[2]];
    case "Cond": return [s[1], s[2]];
    case "Switch": return [...s[1].map((it: any) => it.body), s[2]];
  }
  return [];
}
function readsOf(node: any, to: Node[], isList: (it: any) => boolean) {
  if (isList(node)) return;
  if (Array.isArray(node)) node.forEach((it) => readsOf(it, to, isList));
  else if (node && typeof node === "object" && !(node instanceof Uint8Array)) {
    if (node.k === "Copy") to.push(node as Node);
    else Object.values(node).forEach((it) => readsOf(it, to, isList));
  }
}

const done = new WeakSet<Fn>();
export function splitVariables(fn: Fn) {
  if (done.has(fn)) return;
  done.add(fn);
  // A body that opens a table numbers more variables after these.
  if (fn.entry.k !== "Start") return;
  const first = fn.parameters.length;
  const count = new Map<number, number>();
  let opensTable = false;
  const inside = new Map<Node, Set<number>>();
  const gather = (list: Node[]): Set<number> => {
    const all = new Set<number>();
    for (const s of list) {
      if (s.k === "WithWitness") opensTable = true;
      const own = new Set<number>();
      for (const it of listsOf(s)) gather(it).forEach((local) => own.add(local));
      inside.set(s, own);
      own.forEach((it) => all.add(it));
      if (!ASSIGNS.has(s.k)) continue;
      count.set(s[0], (count.get(s[0]) ?? 0) + 1);
      all.add(s[0]);
    }
    return all;
  };
  gather(fn.body);
  const found = new Map<number, Found>();
  for (const [local, times] of count) if (times > 1 && local >= first) found.set(local, { type: local - first, defs: [], seen: [], reads: 0, isBad: false });
  if (opensTable || !found.size) return;

  let next = first + fn.variables.length;
  // A read after an assignment in the same list gets that value, if nothing between assigns it again.
  const walk = (list: Node[], before: Map<number, number>) => {
    const now = new Map(before);
    for (const s of list) {
      const lists = listsOf(s), reads: Node[] = [];
      Object.values(s).forEach((it) => readsOf(it, reads, (part) => lists.includes(part)));
      for (const node of reads) {
        const it = found.get(node[0]);
        if (!it) continue;
        it.reads++;
        const to = now.get(node[0]);
        if (to !== undefined) it.seen.push({ node, to });
      }
      for (const local of inside.get(s)!) now.delete(local);
      if (s.k === "WithStorage") {
        now.delete(s[0]);
        const it = found.get(s[0]);
        if (it) it.isBad = true;
      }
      for (const it of lists) walk(it, now);
      if (s.k === "WithStorage" || !ASSIGNS.has(s.k)) continue;
      const it = found.get(s[0]);
      if (!it) continue;
      it.defs.push({ node: s, to: next });
      now.set(s[0], next++);
    }
  };
  walk(fn.body, new Map());
  const types = [...fn.variables];
  for (const { type, defs, seen, reads, isBad } of found.values()) {
    for (const { to } of defs) types[to - first] = fn.variables[type];
    if (isBad || reads !== seen.length) continue;
    for (const { node, to } of [...defs, ...seen]) node[0] = to;
  }
  fn.variables = types;
}
