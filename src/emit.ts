// Moves values between wasm locals and memory.

import type { Linker } from "./link.ts";
import { Unsupported, unsupported, type Concrete, type Flat, type Layout } from "./types.ts";
import { Code, type Op, type ValType } from "./wasm.ts";

/** What `push` puts on the stack, as an i32, and then this many bytes further on. */
export type Address = { push: () => void; offset: number };

/** A value that can be pushed as often as needed. */
export type Value = {
  ty: Concrete;
  /** `null` for one that is in memory, at `address`. */
  flat: Flat | null;
  push: (leaf: number) => void;
  pushAll: () => void;
  address: Address | null;
  /** A leaf's bits, if they are known here. */
  bits?: (leaf: number) => bigint | undefined;
  /** What a leaf points to, if that is kept in locals. Such a leaf can't be pushed. */
  points?: (leaf: number) => Part | undefined;
};
/** A part of a variable that is kept in locals although MIR gives it an address. */
export type Part = {
  of: Kept;
  ty: Concrete;
  locals: number[];
  /** The array that this is an element of. */
  within?: { array: Part; index: number };
};
export type Kept = { key: string };

export const further = (at: Address, by: number): Address => ({ push: at.push, offset: at.offset + by });

/** The size in memory of a leaf of each type. */
const LEAF_SIZE: Record<ValType, number> = { i32: 4, i64: 8, f32: 4, f64: 8, v128: 16 };

/** How wasm sees the lanes of a vector that is kept in `v128`s. */
export function shapeOf(ty: Concrete, laneSize: number): { shape: string; count: number; signed: boolean; isFloat: boolean } {
  const { scalar } = ty.of!, isFloat = scalar[0] === "F";
  return { shape: `${isFloat ? "f" : "i"}${8 * laneSize}x${16 / laneSize}`, count: 16 / laneSize, signed: scalar[0] === "I", isFloat };
}

export class Emitter {
  link: Linker;
  code = new Code();
  parameterCount = 0;
  extra: ValType[] = [];
  private free: Record<ValType, number[]> = { i32: [], i64: [], f32: [], f64: [], v128: [] };
  private taken: [ValType, number][] = [];

  constructor(link: Linker) {
    this.link = link;
  }
  get program() {
    return this.link.program;
  }

  newLocal(type: ValType): number {
    return this.parameterCount + this.extra.push(type) - 1;
  }
  /** A local that is free again when the `scoped` around it ends. */
  temp(type: ValType): number {
    const local = this.free[type].pop() ?? this.newLocal(type);
    this.taken.push([type, local]);
    return local;
  }
  scoped<T>(inner: () => T): T {
    const from = this.taken.length;
    try {
      return inner();
    } finally {
      for (const [type, local] of this.taken.splice(from)) this.free[type].push(local);
    }
  }

  /** Gives a function that takes the locals of `temp` back to how they are now. */
  protected temps(): () => void {
    const { i32, i64, f32, f64, v128 } = this.free;
    const free = { i32: [...i32], i64: [...i64], f32: [...f32], f64: [...f64], v128: [...v128] }, taken = [...this.taken];
    return () => {
      this.free = free;
      this.taken = taken;
    };
  }

  if(then: () => void, otherwise?: () => void) {
    this.code.open("if");
    then();
    if (otherwise) {
      this.code.op("else");
      otherwise();
    }
    this.code.op("end");
  }
  i32(n: number) {
    this.code.constant("i32", BigInt(n));
  }
  /** Sets locals from the stack. */
  setAll(locals: number[]) {
    for (let i = locals.length - 1; i >= 0; i--) this.code.set(locals[i]);
  }
  pushAddress(at: Address) {
    at.push();
    if (at.offset) {
      this.i32(at.offset);
      this.code.op("i32.add");
    }
  }
  /** Takes an i32 from the stack. */
  hold(): Address {
    const local = this.temp("i32");
    this.code.set(local);
    return { push: () => this.code.get(local), offset: 0 };
  }

  // ---- Values

  inLocals(ty: Concrete, flat: Flat, locals: number[]): Value {
    const push = (i: number) => this.code.get(locals[i]);
    return { ty, flat, push, pushAll: () => locals.forEach((_, i) => push(i)), address: null };
  }
  inMemory(ty: Concrete, address: Address): Value {
    const flat = this.program.flat(ty);
    const push = (i: number) => {
      if (flat?.leaves.length !== 1 || i) throw new Error("this value has to be loaded whole");
      this.load(ty, address);
    };
    return { ty, flat, push, pushAll: () => this.load(ty, address), address };
  }
  fieldOf(value: Value, variant: number, index: number): Value {
    const { offset, ty } = this.program.field(value.ty, variant, index);
    if (!value.flat) return this.inMemory(ty, further(value.address!, offset));
    if (this.program.isPacked(value.ty)) {
      if (value.address) return this.inMemory(ty, further(value.address, offset));
      const size = this.program.layout(ty).size, { shape, count, signed } = shapeOf(value.ty, size);
      const pushLane = () => {
        value.push(Math.floor(index / count));
        this.code.lane(`${shape}.extract${size < 4 ? (signed ? "_s" : "_u") : ""}`, index % count);
      };
      return { ty, flat: this.program.flat(ty), push: pushLane, pushAll: pushLane, address: null };
    }
    const leaves = value.flat.fields[variant][index] ?? [];
    const push = (i: number) => value.push(leaves[i]);
    const { bits, points } = value;
    return { ty, flat: this.program.flat(ty), push, pushAll: () => leaves.forEach((_, i) => push(i)), address: null, bits: bits && ((i) => bits(leaves[i])), points: points && ((i) => points(leaves[i])) };
  }
  /** Puts a value in memory. */
  put(value: Value, to: Address) {
    if (!value.flat) this.copy(to, value.address!, this.program.layout(value.ty).size);
    else if (value.address) {
      this.scoped(() => {
        const locals = value.flat!.leaves.map((it) => this.temp(it));
        value.pushAll();
        this.setAll(locals);
        this.store(value.ty, to, (i) => this.code.get(locals[i]));
      });
    } else this.store(value.ty, to, value.push);
  }

  // ---- Memory

  copy(to: Address, from: Address, size: number) {
    if (!size) return;
    this.pushAddress(to);
    this.pushAddress(from);
    this.i32(size);
    this.code.memoryCopy();
  }

  /** Pushes the leaves of a value that isn't kept in memory. */
  load(ty: Concrete, from: Address) {
    const { code, program } = this;
    const flat = program.flat(ty)!;
    if (!flat.leaves.length) return;
    if (ty.k === "scalar" || ty.k === "uninit") {
      const { size } = program.layout(ty);
      const isSigned = ty.scalar === "I8" || ty.scalar === "I16";
      flat.leaves.forEach((leaf, i) => {
        from.push();
        code.load(leaf, Math.min(size, LEAF_SIZE[leaf]), from.offset + 8 * i, isSigned);
      });
      return;
    }
    if (program.isPacked(ty)) {
      return flat.leaves.forEach((leaf, i) => {
        from.push();
        code.load(leaf, 16, from.offset + 16 * i);
      });
    }
    if (program.variantCount(ty) > 1) {
      if (flat.leaves.length === 1) return this.loadVariant(ty, from);
      this.pushAddress(from);
      return code.call(this.link.helper("load", ty));
    }
    const count = ty.k === "named" ? program.layout(ty).variants[0]?.length ?? 0 : ty.count;
    for (let i = 0; i < count; i++) {
      const field = program.field(ty, 0, i);
      this.load(field.ty, further(from, field.offset));
    }
  }

  store(ty: Concrete, to: Address, push: (leaf: number) => void) {
    const { code, program } = this;
    const flat = program.flat(ty)!;
    if (!flat.leaves.length && program.layout(ty).tagSize === 0) return;
    if (ty.k === "scalar" || ty.k === "uninit") {
      const { size } = program.layout(ty);
      flat.leaves.forEach((leaf, i) => {
        to.push();
        push(i);
        code.store(leaf, Math.min(size, LEAF_SIZE[leaf]), to.offset + 8 * i);
      });
      return;
    }
    if (program.isPacked(ty)) {
      return flat.leaves.forEach((leaf, i) => {
        to.push();
        push(i);
        code.store(leaf, 16, to.offset + 16 * i);
      });
    }
    if (program.variantCount(ty) > 1) {
      this.pushAddress(to);
      flat.leaves.forEach((_, i) => push(i));
      return code.call(this.link.helper("store", ty));
    }
    this.storeFields(ty, 0, to, push);
    this.storeTag(program.layout(ty), 0, to);
  }
  private storeFields(ty: Concrete, variant: number, to: Address, push: (leaf: number) => void) {
    this.program.flat(ty)!.fields[variant]?.forEach((leaves, i) => {
      const field = this.program.field(ty, variant, i);
      this.store(field.ty, further(to, field.offset), (leaf) => push(leaves[leaf]));
    });
  }

  // ---- Tags

  storeTag(layout: Layout, variant: number, to: Address) {
    const tag = layout.tags[variant];
    if (tag == null || !layout.tagSize) return;
    const type = layout.tagSize === 8 ? "i64" : "i32";
    to.push();
    this.code.constant(type, tag);
    this.code.store(type, layout.tagSize, to.offset + layout.tagStart);
  }

  /** Reads which variant is in memory, as an i32. */
  loadVariant(ty: Concrete, from: Address) {
    const layout = this.program.layout(ty);
    if (!layout.tagSize) return this.i32(layout.untagged ?? 0);
    const type = layout.tagSize === 8 ? "i64" : "i32";
    const all = 1n << BigInt(8 * layout.tagSize);
    const tagged = layout.tags.flatMap((tag, i) => (tag === null ? [] : [{ i, tag }]));
    from.push();
    this.code.load(type, layout.tagSize, from.offset + layout.tagStart);
    if (!tagged.length) {
      this.code.op("drop");
      return this.i32(layout.untagged ?? 0);
    }
    const shift = (tagged[0].tag - BigInt(tagged[0].i) + all) % all;
    if (tagged.every(({ i, tag }) => (tag - BigInt(i) + all) % all === shift)) {
      if (shift) {
        this.code.constant(type, shift);
        this.code.op(`${type}.sub`);
      }
      if (layout.untagged === null) {
        if (type === "i64") this.code.op("i32.wrap_i64");
        // Subtracting may have left bits above a small tag.
        if (shift && layout.tagSize < 4) {
          this.i32(Number(all) - 1);
          this.code.op("i32.and");
        }
        return;
      }
      if (shift && layout.tagSize < 4) {
        this.i32(Number(all) - 1);
        this.code.op("i32.and");
      }
      return this.scoped(() => {
        const found = this.temp(type);
        const first = tagged[0].i, count = tagged[tagged.length - 1].i - first + 1;
        this.code.tee(found);
        if (type === "i64") this.code.op("i32.wrap_i64");
        this.i32(layout.untagged!);
        this.code.get(found);
        if (first) {
          this.code.constant(type, BigInt(first));
          this.code.op(`${type}.sub`);
        }
        this.code.constant(type, BigInt(count));
        this.code.op(`${type}.lt_u`);
        this.code.op("select");
      });
    }
    this.scoped(() => {
      const found = this.temp(type);
      this.code.set(found);
      this.i32(layout.untagged ?? 0);
      const variant = this.temp("i32");
      this.code.set(variant);
      for (const { i, tag } of tagged) {
        this.i32(i);
        this.code.get(variant);
        this.code.get(found);
        this.code.constant(type, tag);
        this.code.op(`${type}.eq`);
        this.code.op("select");
        this.code.set(variant);
      }
      this.code.get(variant);
    });
  }

  // ---- Functions that load or store an enum

  emitHelper(kind: "load" | "store", ty: Concrete) {
    const { program, code } = this;
    const { leaves, fields } = program.flat(ty)!;
    const layout = program.layout(ty);
    const at: Address = { push: () => code.get(0), offset: 0 };
    this.parameterCount = kind === "load" ? 1 : 1 + leaves.length;
    const locals = leaves.map((leaf, i) => (kind === "load" ? this.newLocal(leaf) : 1 + i));
    const isVariant = (variant: number) => {
      code.get(locals[0]);
      this.i32(variant);
      code.op("i32.eq");
    };
    if (kind === "load") {
      this.loadVariant(ty, at);
      code.set(locals[0]);
    }
    layout.variants.forEach((own, variant) => {
      if (kind === "load" && !fields[variant].some((it) => it.length)) return;
      isVariant(variant);
      this.if(() => {
        if (kind === "store") {
          this.storeFields(ty, variant, at, (leaf) => code.get(locals[leaf]));
          this.storeTag(layout, variant, at);
        } else {
          own.forEach((field, i) => {
            this.load(field.ty, further(at, field.offset));
            this.setAll(fields[variant][i].map((leaf) => locals[leaf]));
          });
        }
        if (kind === "store") code.op("return");
      });
    });
    if (kind === "load") locals.forEach((it) => code.get(it));
    code.op("end");
    return kind === "load"
      ? { parameters: ["i32"] as ValType[], results: leaves }
      : { parameters: ["i32", ...leaves] as ValType[], results: [] as ValType[] };
  }
}

export { Unsupported, unsupported, type Op };
