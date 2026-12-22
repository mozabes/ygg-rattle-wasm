// Prints MIR for reading.
import type { Fn, Node, Place, Ty } from "./mir.ts";

export const tyName = (t: Ty): string =>
  t.k === "Int" ? t[0].toLowerCase()
  : t.k === "Float" ? (t[0] === "Binary32" ? "f32" : "f64")
  : t.k === "MaybeNan" ? (t[0] === "Binary32" ? "f32?" : "f64?")
  : t.k === "Term" ? `t${t[0]}`
  : t.k.toLowerCase();

export function printFn(fn: Fn, nameOf: (id: string) => string): string {
  const out: string[] = [];
  const show = (v: any): string => {
    if (Array.isArray(v)) return `[${v.map(show).join(", ")}]`;
    if (typeof v === "string") return /^[0-9a-f]{16}$/.test(v) ? nameOf(v) : v;
    if (v === null || typeof v !== "object") return String(v);
    if ("projections" in v) return showPlace(v as Place);
    return showNode(v as Node);
  };
  const showPlace = (p: Place) => `*${show(p.pointer)} as ${tyName(p.ty)}${p.projections.map((x) => "." + show(x)).join("")}`;
  const fields = (n: Node) => Object.keys(n).filter((k) => k !== "k").map((k) => n[+k]);
  const TYPES = new Set(["Unit", "Bool", "Usize", "Isize", "RawPointer", "NonNull", "Int", "Float", "MaybeNan", "Term"]);
  const showNode = (n: Node): string => {
    if (n.k === "Copy") return `%${n[0]}`;
    if (n.k === "Constant" || n.k === "WideConstant") return `${n[1]}${tyName(n[0])}`;
    if (n.k === "Operand") return show(n[0]);
    if (n.k === "Function") return nameOf(n[0]) + (n[1].length ? `<${n[1].map(show).join(", ")}>` : "");
    if (TYPES.has(n.k)) return tyName(n);
    const all = fields(n);
    return all.length ? `${n.k}(${all.map(show).join(", ")})` : n.k;
  };
  const lines = (body: Node[], pad: string) => {
    for (const s of body) {
      const line = (text: string) => out.push(pad + text);
      const nested = (b: Node[]) => lines(b, pad + "  ");
      if (s.k === "Assign") line(`%${s[0]} = ${show(s[1])}`);
      else if (s.k === "Call") line(`%${s[0]} = call ${show(s[1])}(${s[2].map(show).join(", ")})`);
      else if (s.k === "Store") line(`${showPlace(s[0])} = ${show(s[1])}`);
      else if (s.k === "Cond") {
        line(`if ${show(s[0])} {`);
        nested(s[1]);
        if (s[2].length) { line("} else {"); nested(s[2]); }
        line("}");
      } else if (s.k === "Switch") {
        line(`switch ${show(s[0])} {`);
        for (const a of s[1]) { line(`${a.keys.join(" | ")} =>`); nested(a.body); }
        line("_ =>"); nested(s[2]); line("}");
      } else if (s.k === "Block" || s.k === "Loop") { line(`${s.k.toLowerCase()} {`); nested(s[0]); line("}"); }
      else if (s.k === "WithStorage") { line(`storage %${s[0]}: ${tyName(s[1])} {`); nested(s[2]); line("}"); }
      else if (s.k === "WithWitness") { line(`witness ${show(s[0])} ${nameOf(s[1])} {`); nested(s[4]); line("}"); }
      else line(`${s.k.toLowerCase()} ${fields(s).map(show).join(" ")}`.trimEnd());
    }
  };
  const locals = [...fn.parameters, ...fn.variables];
  out.push(`fn ${fn.name}${fn.generics.parameterCount ? `<${fn.generics.parameterCount}>` : ""}(${fn.parameters.map((t, i) => `%${i}: ${tyName(t)}`).join(", ")}) -> ${tyName(fn.result)} {`);
  if (fn.generics.terms.length) out.push("  terms " + fn.generics.terms.map((t, i) => `t${i + fn.generics.parameterCount} = ${show(t)}`).join("; "));
  if (fn.variables.length) out.push("  let " + locals.slice(fn.parameters.length).map((t, i) => `%${i + fn.parameters.length}: ${tyName(t)}`).join(", "));
  lines(fn.body, "  ");
  out.push("}");
  return out.join("\n");
}
