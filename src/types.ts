// Types with their generic arguments filled in, and where their parts lie in memory.
//
// This follows Types.antt and Layout/ in logic/semantics/language/src of the Rattle repo, so a
// value has the same bytes here as in a native program.

import type { Declaration, Fn, Id, Item, MirFile, Node, Ty } from "./mir.ts";
import type { ValType } from "./wasm.ts";

export class Unsupported extends Error {}
export const ENDLESS = "a type that contains itself";
/** A table turned out to be of another trait, or of the same one with other arguments. */
export class OtherTable extends Error {}
export const unsupported = (what: string): never => {
  throw new Unsupported(what);
};

/** A type, a const argument or a witness. Two that are equal are the same object. */
export type Concrete = {
  /** Different for each type. It names the parts by their own keys' numbers, so it stays short. */
  key: string;
  number: number;
  k: "scalar" | "array" | "simd" | "uninit" | "named" | "const" | "witness";
  /** A scalar's MIR name, such as `U32`. */
  scalar: string;
  of: Concrete | null;
  count: number;
  id: Id;
  args: Concrete[];
  value: bigint;
};

/** Numbers that some bytes of a valid value never hold, as `count` of them from `first` on. */
type Niche = { start: number; size: number; first: bigint; count: bigint };
const NO_NICHE: Niche = { start: 0, size: 0, first: 0n, count: 0n };

export type Field = { offset: number; ty: Concrete };
export type Layout = {
  size: number;
  align: number;
  inhabited: boolean;
  niche: Niche;
  /** Each variant's fields by number. */
  variants: Field[][];
  tagStart: number;
  tagSize: number;
  /** What each variant puts in the tag's bytes, if anything. */
  tags: (bigint | null)[];
  /** The variant that every other tag stands for. */
  untagged: number | null;
};

/** How a value is held in wasm locals. A type that takes too many is kept in memory instead. */
export type Flat = {
  leaves: ValType[];
  /** By variant and field, the leaves that hold it. Variants share leaves. */
  fields: number[][][];
};
const MAX_LEAVES = 16;

const SCALARS: Record<string, [size: number, leaves: ValType[]]> = {
  Unit: [0, []], Bool: [1, ["i32"]], U8: [1, ["i32"]], I8: [1, ["i32"]], U16: [2, ["i32"]], I16: [2, ["i32"]],
  U32: [4, ["i32"]], I32: [4, ["i32"]], U64: [8, ["i64"]], I64: [8, ["i64"]], U128: [16, ["i64", "i64"]],
  I128: [16, ["i64", "i64"]], Usize: [8, ["i64"]], Isize: [8, ["i64"]], RawPointer: [8, ["i64"]], NonNull: [8, ["i64"]], F32: [4, ["f32"]],
  F64: [8, ["f64"]], "F32?": [4, ["f32"]], "F64?": [8, ["f64"]],
};

const roundUp = (n: number, align: number) => Math.ceil(n / align) * align;
const power = (size: number) => 1n << BigInt(8 * size);
const mod = (n: bigint, by: bigint) => ((n % by) + by) % by;
const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

export type Env = { get(index: number): Concrete };

export class Program {
  functions = new Map<Id, Item<Fn>>();
  declarations = new Map<Id, Item<Declaration>>();
  private interned = new Map<string, Concrete>();
  private layouts = new Map<Concrete, Layout | null>();
  private flats = new Map<Concrete, Flat | null>();

  /** Whether vectors are kept in wasm's `v128`, and not in a local for each lane. */
  readonly packs: boolean;

  constructor(crates: MirFile[], simd = true) {
    this.packs = simd;
    for (const crate of crates) {
      for (const f of crate.functions) this.functions.set(f.id, f);
      for (const d of crate.declarations) this.declarations.set(d.id, d);
    }
  }

  // ---- Types

  private make(key: string, k: Concrete["k"], parts: Partial<Concrete>): Concrete {
    let made = this.interned.get(key);
    if (!made) {
      made = { key, number: this.interned.size, k, scalar: "", of: null, count: 0, id: "", args: [], value: 0n, ...parts };
      this.interned.set(key, made);
    }
    return made;
  }
  scalar(scalar: string) {
    return this.make(scalar, "scalar", { scalar });
  }
  array(of: Concrete, count: number) {
    return this.make(`[${of.number};${count}]`, "array", { of, count });
  }
  simd(of: Concrete, count: number) {
    return this.make(`<${of.number};${count}>`, "simd", { of, count });
  }
  uninit(of: Concrete) {
    return this.make(`?${of.number}`, "uninit", { of });
  }
  named(id: Id, args: Concrete[]) {
    return this.make(`${id}(${args.map((a) => a.number).join()})`, "named", { id, args });
  }
  witness(id: Id, args: Concrete[]) {
    return this.make(`!${id}(${args.map((a) => a.number).join()})`, "witness", { id, args });
  }
  constant(value: bigint) {
    return this.make(`#${value}`, "const", { value });
  }

  concrete(ty: Ty, env: Env): Concrete {
    switch (ty.k) {
      case "Term": return env.get(ty[0]);
      case "Int": return this.scalar(ty[0]);
      case "Float": return this.scalar(ty[0] === "Binary32" ? "F32" : "F64");
      case "MaybeNan": return this.scalar(ty[0] === "Binary32" ? "F32?" : "F64?");
    }
    return this.scalar(ty.k);
  }

  /** The values of an item's parameters and terms, each found when it is first used. */
  env(terms: Node[], args: Concrete[]): Env {
    const known: (Concrete | undefined)[] = args.slice();
    const env: Env = {
      get: (index) => (known[index] ??= this.term(terms[index - args.length], env)),
    };
    return env;
  }
  term(term: Node, env: Env): Concrete {
    const all = (indices: number[]) => indices.map((i) => env.get(i));
    switch (term.k) {
      case "Type": return this.concrete(term[0], env);
      case "FixedArray": return this.array(this.concrete(term[0], env), Number(term[1]));
      case "FixedSimd": return this.simd(this.concrete(term[0], env), term[1]);
      case "MaybeUninit": return this.uninit(this.concrete(term[0], env));
      case "Named": return this.named(term[0], all(term[1]));
      case "Const": return this.constant(term[0]);
      case "Array": return this.array(env.get(term[0]), Number(env.get(term[1]).value));
      case "Simd": return this.simd(env.get(term[0]), Number(env.get(term[1]).value));
      case "Impl": return this.witness(term[0], all(term[1]));
      case "Part": return this.part(env.get(term[0]), term[1]);
      case "Apply": {
        const to = env.get(term[0]);
        return this.witness(to.id, [...to.args, ...all(term[1])]);
      }
    }
    return unsupported(`the term ${term.k}`);
  }

  // ---- Witnesses

  impl(witness: Concrete): any {
    const item = this.declarations.get(witness.id)?.get().item;
    if (witness?.k !== "witness" || item?.k !== "Impl") throw new OtherTable(`${witness?.key} isn't a witness`);
    return item[0];
  }
  private implEnv(witness: Concrete) {
    return this.env(this.impl(witness).generics.terms, witness.args);
  }
  part(witness: Concrete, index: number): Concrete {
    const { parts } = this.impl(witness);
    if (index >= parts.length) throw new OtherTable(`${witness.key} has no part ${index}`);
    return this.implEnv(witness).get(parts[index]);
  }
  method(witness: Concrete, trait: Id, index: number): { id: Id; args: Concrete[] } {
    const { trait: own, methods } = this.impl(witness);
    if (own !== trait) throw new OtherTable(`${witness.key} is of another trait`);
    const method = methods[index];
    const env = this.implEnv(witness);
    return { id: method.function, args: method.arguments.map((i: number) => env.get(i)) };
  }
  /** A static that holds one of a witness's constants, or the constant itself. */
  constantOf(witness: Concrete, index: number): { static: Id } | { value: bigint } {
    const constant = this.impl(witness).constants[index];
    if (constant.k === "InStatic") return { static: constant[0] };
    const parameter = witness.args[constant[0]];
    return constant.k === "Forwarded" ? this.constantOf(parameter, constant[2]) : { value: parameter.value };
  }

  // ---- Layouts

  private definition(ty: Concrete): any {
    const item = this.declarations.get(ty.id)?.get().item;
    if (item?.k !== "Type") throw new Error(`${ty.key} isn't a type in the MIR`);
    return item[0];
  }

  variants(ty: Concrete): Concrete[][] {
    if (ty.k === "array" || ty.k === "simd") return [Array(ty.count).fill(ty.of!)];
    const definition = this.definition(ty);
    const env = this.env(definition.generics.terms, ty.args);
    return definition.variants.map((fields: Ty[]) => fields.map((it) => this.concrete(it, env)));
  }

  layout(ty: Concrete): Layout {
    const known = this.layouts.get(ty);
    if (known) return known;
    if (known === null) unsupported(ENDLESS);
    this.layouts.set(ty, null);
    const made = this.lay(ty);
    this.layouts.set(ty, made);
    return made;
  }

  private lay(ty: Concrete): Layout {
    const plain = { inhabited: true, niche: NO_NICHE, variants: [], tagStart: 0, tagSize: 0, tags: [], untagged: 0 };
    switch (ty.k) {
      case "scalar": {
        const size = SCALARS[ty.scalar][0];
        let niche = NO_NICHE;
        if (ty.scalar === "Bool") niche = { start: 0, size: 1, first: 2n, count: 254n };
        if (ty.scalar === "NonNull") niche = { start: 0, size: 8, first: 0n, count: 1n };
        return { ...plain, size, align: Math.max(1, size), niche };
      }
      case "uninit": {
        const { size, align } = this.layout(ty.of!);
        return { ...plain, size, align };
      }
      case "array": case "simd": {
        const element = this.layout(ty.of!);
        const size = element.size * ty.count;
        return {
          ...plain, size,
          align: ty.k === "simd" ? size : element.align,
          inhabited: ty.count === 0 || element.inhabited,
          niche: ty.count ? element.niche : NO_NICHE,
        };
      }
      case "named": {
        const definition = this.definition(ty);
        const layout = arrange(definition.repr, this.variants(ty).map((fields) => fields.map((it) => ({ ty: it, layout: this.layout(it) }))));
        const { valid } = definition.repr;
        if (valid) {
          const all = power(layout.size);
          const past = smaller(valid[1] + 1n, all);
          layout.niche = { start: 0, size: layout.size, first: past % all, count: all - (past - valid[0]) };
        }
        if (definition.hidesNiche) layout.niche = NO_NICHE;
        return layout;
      }
    }
    throw new Error(`${ty.key} isn't a type`);
  }

  field(ty: Concrete, variant: number, index: number): Field {
    if (ty.k === "array" || ty.k === "simd") return { offset: index * this.layout(ty.of!).size, ty: ty.of! };
    return this.layout(ty).variants[variant][index];
  }
  variantCount(ty: Concrete): number {
    return ty.k === "named" ? this.layout(ty).variants.length : 1;
  }

  // ---- Wasm locals

  /** Whether a type is a vector that takes one or more whole `v128`s. */
  isPacked(ty: Concrete): boolean {
    if (ty.k !== "simd" || !this.packs || ty.of!.k !== "scalar") return false;
    const { size } = this.layout(ty);
    return size >= 16 && size <= 64 && this.layout(ty.of!).size <= 8;
  }

  /** `null` for a type that is kept in memory. */
  flat(ty: Concrete): Flat | null {
    let made = this.flats.get(ty);
    if (made === undefined) this.flats.set(ty, (made = this.flatten(ty)));
    return made;
  }

  private flatten(ty: Concrete): Flat | null {
    if (ty.k === "scalar") return { leaves: SCALARS[ty.scalar][1], fields: [] };
    if (ty.k === "uninit") {
      const { size } = this.layout(ty);
      if (size === 0) return { leaves: [], fields: [] };
      if (size === 1 || size === 2 || size === 4) return { leaves: ["i32"], fields: [] };
      return size % 8 === 0 && size <= 32 ? { leaves: Array(size / 8).fill("i64"), fields: [] } : null;
    }
    // Its lanes aren't leaves, so `Emitter.fieldOf` takes them out.
    if (this.isPacked(ty)) return { leaves: Array(this.layout(ty).size / 16).fill("v128"), fields: [[]] };
    if ((ty.k === "array" || ty.k === "simd") && ty.count > MAX_LEAVES && this.layout(ty).size > 0) return null;
    if (ty.k === "array" && this.layout(ty).size === 0) return { leaves: [], fields: [Array(Math.min(ty.count, 1)).fill([])] };

    const variants = this.variants(ty);
    const leaves: ValType[] = variants.length > 1 ? ["i32"] : [];
    const fields: number[][][] = [];
    for (const types of variants) {
      const used = new Set<number>(variants.length > 1 ? [0] : []);
      const own: number[][] = [];
      for (const field of types) {
        const flat = this.flat(field);
        if (!flat) return null;
        own.push(flat.leaves.map((leaf) => {
          let at = leaves.findIndex((it, i) => it === leaf && !used.has(i));
          if (at < 0) at = leaves.push(leaf) - 1;
          used.add(at);
          return at;
        }));
        if (leaves.length > MAX_LEAVES) return null;
      }
      fields.push(own);
    }
    return { leaves, fields };
  }
}

// ---- The rules for structs and enums, from Layout/Rules.antt

type Part = { ty: Concrete; layout: Layout };
type Case = {
  index: number; discriminant: bigint; order: number[]; parts: Part[];
  size: number; align: number; niche: Niche; hasNoValues: boolean;
};
type Plan = {
  size: number; align: number; start: (it: Case) => number; tagStart: number; tagSize: number;
  tagOf: (it: Case) => bigint | null; untagged: number | null; niche: Niche;
};

const takesNoRoom = (it: Part) => it.layout.size === 0 && it.layout.align === 1;

function place(order: number[], start: number, parts: Part[]): number[] {
  const offsets: number[] = [];
  for (const number of order.length ? order : parts.keys()) {
    const { size, align } = parts[number].layout;
    offsets[number] = roundUp(start, align);
    start = offsets[number] + size;
  }
  return offsets;
}
const endOf = (offsets: number[], parts: Part[]) =>
  offsets.reduce((end, offset, i) => Math.max(end, offset + parts[i].layout.size), 0);

function lastBest<T>(items: T[], score: (it: T) => number | bigint): T | undefined {
  let best: T | undefined;
  for (const it of items) if (best === undefined || score(it) >= score(best)) best = it;
  return best;
}

function bestNiche(size: number, niches: Niche[]): Niche {
  const most = niches.reduce((n, it) => (it.count > n ? it.count : n), 1n);
  const equals = niches.filter((it) => it.count >= most);
  const first = lastBest(equals, (it) => size - it.start);
  const last = lastBest(equals, (it) => it.start);
  if (!first || !last) return NO_NICHE;
  return first.start > 0 && size - (first.start + first.size) < last.start ? last : first;
}

function longestGap(count: bigint, used: bigint[]): [first: bigint, size: bigint] {
  if (!used.length) return [1n, count - 1n];
  const steps = (from: bigint, to: bigint) => (to + count - from - 1n) % count;
  const greatest = used.reduce((a, b) => (b > a ? b : a), 0n);
  const free = (n: bigint) => used.reduce((least, to) => smaller(least, steps(n, to)), count);
  const best = lastBest(used, (n) => free(n) * count + steps(n, greatest))!;
  return [(best + 1n) % count, free(best)];
}

function takesTheEnd(gap: Niche, wanted: bigint): boolean {
  const count = power(gap.size);
  const end = gap.first + gap.count;
  const firstValid = end % count, lastValid = (gap.first + count - 1n) % count;
  const fromZero = (n: bigint) => smaller(n % count, count - (n % count));
  if (wanted === 1n && !(firstValid === 0n && lastValid === 1n)) return fromZero(end - 1n) <= fromZero(gap.first);
  if (firstValid > lastValid) return false;
  return firstValid + lastValid < count ? wanted <= firstValid : count < lastValid + wanted;
}

function arrange(repr: any, variants: Part[][]): Layout {
  const cases = variants.map((parts, index): Case => {
    const order: number[] = repr.orders[index] ?? [];
    const offsets = place(order, 0, parts);
    const align = Math.max(1, Number(repr.align), ...parts.map((it) => it.layout.align));
    const size = roundUp(endOf(offsets, parts), align);
    const niches = parts.map(({ layout: { niche } }, i) => ({ ...niche, start: niche.start + offsets[i] }));
    return {
      index, order, parts, size, align,
      discriminant: repr.discriminants[index] ?? BigInt(index),
      niche: bestNiche(size, niches),
      hasNoValues: parts.some((it) => !it.layout.inhabited),
    };
  });
  const align = Math.max(1, ...cases.map((it) => it.align));
  const present = cases.filter((it) => !(it.hasNoValues && it.parts.every(takesNoRoom)));
  const discriminants = cases.filter((it) => !it.hasNoValues).map((it) => it.discriminant);

  const tagInFront = (size: number): Plan => {
    const own = Math.max(size, align);
    const number = (n: bigint) => mod(n, power(size));
    const last = Math.max(0, ...cases.map((it) => endOf(place(it.order, size, it.parts), it.parts)));
    const [first, count] = longestGap(power(size), discriminants.map(number));
    return {
      size: roundUp(Math.max(size, last), own), align: own, start: () => size, tagStart: 0, tagSize: size,
      tagOf: (it) => (it.hasNoValues ? null : number(it.discriminant)), untagged: null,
      niche: { start: 0, size, first, count },
    };
  };

  const tagSize = () => {
    const fits = (size: number) => {
      const below = discriminants.some((n) => n < 0n);
      const limit = below ? power(size) / 2n : power(size);
      return discriminants.every((n) => n >= -limit && n < limit);
    };
    let room = 32;
    for (const it of cases) {
      const parts = it.order.length ? it.order.map((i) => it.parts[i]) : it.parts;
      room = Math.min(room, parts.find((part) => !takesNoRoom(part))?.layout.align ?? 32);
    }
    const narrowest = [1, 2, 4].find(fits) ?? 8;
    return room <= 16 ? Math.max(narrowest, Math.min(room, 8)) : narrowest;
  };

  const tagInNiche = (): Plan | null => {
    const host = lastBest(cases, (it) => it.size);
    if (!host) return null;
    const gap = host.niche;
    const guests = present.filter((it) => it !== host).map((it) => it.index);
    const lowest = Math.min(cases.length, ...guests);
    const count = BigInt(Math.max(0, ...guests) + 1 - lowest);
    if (count > gap.count) return null;
    const left = gap.count - count;
    const atEnd = takesTheEnd(gap, count);
    const firstTag = gap.first + (atEnd ? left : 0n);
    const size = roundUp(host.size, align);
    const start = (it: Case) => (it === host || it.size <= gap.start ? 0 : roundUp(gap.start + gap.size, it.align));
    if (!cases.every((it) => start(it) + it.size <= size)) return null;
    return {
      size, align, start, tagStart: gap.start, tagSize: gap.size, untagged: host.index,
      tagOf: (it) =>
        it !== host && it.index >= lowest && it.index < lowest + Number(count)
          ? (firstTag + BigInt(it.index - lowest)) % power(gap.size) : null,
      niche: { start: gap.start, size: gap.size, first: gap.first + (atEnd ? 0n : count), count: left },
    };
  };

  let plan: Plan;
  if (repr.tag) plan = tagInFront(Number(repr.tag.slice(1)) / 8);
  else if (present.length <= 1) {
    const only = present[0];
    plan = {
      size: roundUp(Math.max(0, ...cases.map((it) => it.size)), align), align, start: () => 0, tagStart: 0, tagSize: 0,
      tagOf: () => null, untagged: only?.index ?? null, niche: only?.niche ?? NO_NICHE,
    };
  } else {
    plan = tagInFront(tagSize());
    const other = tagInNiche();
    if (other && (other.size < plan.size || (other.size === plan.size && other.niche.count > plan.niche.count))) plan = other;
  }
  return {
    size: plan.size, align: plan.align, inhabited: !cases.every((it) => it.hasNoValues), niche: plan.niche,
    variants: cases.map((it) => {
      const offsets = place(it.order, plan.start(it), it.parts);
      return it.parts.map((part, i) => ({ offset: offsets[i], ty: part.ty }));
    }),
    tagStart: plan.tagStart, tagSize: plan.tagSize, tags: cases.map(plan.tagOf), untagged: plan.untagged,
  };
}
