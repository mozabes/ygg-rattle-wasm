// The last step over each function: it leaves out what does nothing, keeps values on wasm's stack in
// place of locals, and lets locals that are never needed at the same time share one.

import { signed, unsigned, VAL, vectorShape } from "./wasm.ts";
import type { FunctionType, ValType } from "./wasm.ts";

const BLOCK = 0x02, LOOP = 0x03, IF = 0x04, ELSE = 0x05, END = 0x0b, BR = 0x0c, BR_IF = 0x0d, BR_TABLE = 0x0e, RETURN = 0x0f, UNREACHABLE = 0x00;
const CALL = 0x10, CALL_INDIRECT = 0x11, DROP = 0x1a, SELECT = 0x1b, GET = 0x20, SET = 0x21, TEE = 0x22, GLOBAL_GET = 0x23, GLOBAL_SET = 0x24;
const I32_CONST = 0x41, I64_CONST = 0x42, F32_CONST = 0x43, F64_CONST = 0x44, WRAP = 0xa7, EXTEND_U = 0xad, EXTEND_S = 0xac, PREFIX = 0xfc, VECTOR = 0xfd, ATOMIC = 0xfe;

/** What an instruction can't be moved across, or left out for. */
const READS = 1, WRITES = 2, STAYS = 4;
export type Instruction = {
  op: number;
  /** The local, the function that is called, or how many blocks a branch leaves. */
  n: number;
  /** The branches of a table. */
  to?: number[];
  bytes: number[];
  pops: number;
  pushes: number;
  does: number;
};
export const make = (op: number, n: number, pops: number, pushes: number, does = 0, bytes = [op]): Instruction => ({ op, n, bytes, pops, pushes, does });

export type Signatures = { ofFunction(index: number): FunctionType; types: FunctionType[] };

const plain: Instruction[] = [];
function decode(code: number[], signatures: Signatures): Instruction[] {
  const out: Instruction[] = [];
  let at = 0;
  // Most operations are a single byte, and all of those can be one object.
  const number = () => {
    let value = 0, scale = 1, byte;
    do {
      byte = code[at++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return value;
  };
  while (at < code.length) {
    const from = at, op = code[at++];
    const add = (n: number, pops: number, pushes: number, does = 0) =>
      out.push(at - from === 1 ? (plain[op] ??= make(op, n, pops, pushes, does)) : make(op, n, pops, pushes, does, code.slice(from, at)));
    const call = (type: FunctionType, more: number, n = 0) => add(n, type.parameters.length + more, type.results.length, READS | WRITES | STAYS);
    if (op === BLOCK || op === LOOP || op === IF) {
      at++;
      add(0, op === IF ? 1 : 0, 0, STAYS);
    } else if (op === ELSE || op === END || op === RETURN || op === UNREACHABLE) add(0, 0, 0, STAYS);
    else if (op === BR) add(number(), 0, 0, STAYS);
    else if (op === BR_IF) add(number(), 1, 0, STAYS);
    else if (op === BR_TABLE) {
      const to = Array.from({ length: number() + 1 }, number);
      add(0, 1, 0, STAYS);
      out[out.length - 1].to = to;
    } else if (op === CALL) {
      const of = number();
      call(signatures.ofFunction(of), 0, of);
    }
    else if (op === CALL_INDIRECT) {
      const type = signatures.types[number()];
      at++;
      call(type, 1);
    } else if (op === DROP) add(0, 1, 0);
    else if (op === SELECT) add(0, 3, 1);
    else if (op === GET) add(number(), 0, 1);
    else if (op === SET) add(number(), 1, 0);
    else if (op === TEE) add(number(), 1, 1, STAYS);
    else if (op === GLOBAL_GET) add(number(), 0, 1, READS);
    else if (op === GLOBAL_SET) add(number(), 1, 0, WRITES | STAYS);
    else if (op >= 0x28 && op <= 0x35) {
      number(), number();
      add(0, 1, 1, READS);
    } else if (op >= 0x36 && op <= 0x3e) {
      number(), number();
      add(0, 2, 0, WRITES | STAYS);
    } else if (op === 0x40) {
      at++;
      add(0, 1, 1, READS | WRITES | STAYS);
    } else if (op === I32_CONST || op === I64_CONST) {
      number();
      add(0, 0, 1);
    } else if (op === F32_CONST || op === F64_CONST) {
      at += op === F32_CONST ? 4 : 8;
      add(0, 0, 1);
    } else if (op === PREFIX) {
      const what = number();
      if (what < 8) add(0, 1, 1);
      else {
        // `memory.init` names a segment, and `memory.copy` a second memory.
        if (what === 8) number();
        at += what === 10 ? 2 : 1;
        add(0, 3, 0, READS | WRITES | STAYS);
      }
    } else if (op === VECTOR) {
      const what = number(), { imm, pops } = vectorShape(what);
      if (imm === "memory") number(), number();
      else at += imm;
      if (what === 11) add(0, 2, 0, WRITES | STAYS);
      else add(0, pops, 1, imm === "memory" ? READS : 0);
    } else if (op === ATOMIC) {
      const what = number();
      number();
      if (what !== 3) number();
      // Nothing moves across one, since another thread may be waiting for what comes before it.
      const [pops, pushes] = what === 3 ? [0, 0] : what < 0x10 ? [2, 1] : what < 0x17 ? [1, 1] : what < 0x1e ? [2, 0] : what < 0x48 ? [2, 1] : [3, 1];
      add(0, pops, pushes, READS | WRITES | STAYS);
    } else {
      // Division can stop the program.
      const divides = (op >= 0x6d && op <= 0x70) || (op >= 0x7f && op <= 0x82);
      const takesOne = op === 0x45 || op === 0x50 || (op >= 0x67 && op <= 0x69) || (op >= 0x79 && op <= 0x7b) ||
        (op >= 0x8b && op <= 0x91) || (op >= 0x99 && op <= 0x9f) || op >= 0xa7;
      if (op < 0x45 || op > 0xc4) throw new Error(`no such operation: ${op}`);
      add(0, takesOne ? 1 : 2, 1, divides ? STAYS : 0);
    }
  }
  return out;
}

const isLocal = (op: number) => op === GET || op === SET || op === TEE;
const isOpener = (op: number) => op === BLOCK || op === LOOP || op === IF;
const leaves = (op: number) => op === BR || op === BR_TABLE || op === RETURN || op === UNREACHABLE;

/** Leaves out what comes after a jump, in the same block. */
function withoutUnreached(code: Instruction[]): Instruction[] {
  const out: Instruction[] = [];
  let skipping = false, depth = 0;
  for (const it of code) {
    if (skipping) {
      if (isOpener(it.op)) depth++;
      else if (depth) depth -= it.op === END ? 1 : 0;
      else if (it.op === END || it.op === ELSE) skipping = false;
      if (skipping) continue;
    }
    out.push(it);
    if (leaves(it.op)) skipping = true;
  }
  return out;
}

class Bits {
  words: Uint32Array;
  constructor(size: number) {
    this.words = new Uint32Array(size);
  }
  has(i: number) {
    return ((this.words[i >> 5] >>> (i & 31)) & 1) === 1;
  }
  add(i: number) {
    this.words[i >> 5] |= 1 << (i & 31);
  }
  delete(i: number) {
    this.words[i >> 5] &= ~(1 << (i & 31));
  }
  addAll({ words }: Bits) {
    const own = this.words;
    for (let i = 0; i < own.length; i++) own[i] |= words[i];
  }
  copy({ words }: Bits) {
    const own = this.words;
    for (let i = 0; i < own.length; i++) own[i] = words[i];
    return this;
  }
  equals({ words }: Bits) {
    const own = this.words;
    for (let i = 0; i < own.length; i++) if (own[i] !== words[i]) return false;
    return true;
  }
}

/**
 * Goes over the code backward, and says at each instruction which locals are still needed after it.
 * Gives those that are needed at the start, which wasm sets to zero.
 */
function backward(code: Instruction[], count: number, visit: (at: number, live: Bits) => void): Bits {
  const words = (count + 31) >> 5, opener = new Int32Array(code.length).fill(-1), open: number[] = [];
  // What a loop needs at its start, which a branch back to it needs too.
  const starts = new Map<number, Bits>();
  code.forEach((it, i) => {
    if (isOpener(it.op)) open.push(i);
    if (it.op === LOOP) starts.set(i, new Bits(words));
    if (it.op === END && open.length) opener[i] = open.pop()!;
  });
  // One for each depth, which is used again and again.
  const frames: { target: Bits; after: Bits; other: Bits; hasOther: boolean }[] = [], live = new Bits(words);
  const pass = (visit?: (at: number, live: Bits) => void) => {
    let isSettled = true, depth = 0;
    live.words.fill(0);
    for (let i = code.length - 1; i >= 0; i--) {
      const it = code[i];
      visit?.(i, live);
      switch (it.op) {
        case GET:
          live.add(it.n);
          break;
        case SET: case TEE:
          live.delete(it.n);
          break;
        case END: {
          const frame = (frames[depth] ??= { target: live, after: new Bits(words), other: new Bits(words), hasOther: false });
          depth++;
          frame.after.copy(live);
          frame.target = starts.get(opener[i]) ?? frame.after;
          frame.hasOther = false;
          break;
        }
        case ELSE: {
          const frame = frames[depth - 1];
          frame.other.copy(live);
          frame.hasOther = true;
          live.copy(frame.after);
          break;
        }
        case IF: {
          const frame = frames[--depth];
          live.addAll(frame.hasOther ? frame.other : frame.after);
          break;
        }
        case BLOCK:
          depth--;
          break;
        case LOOP: {
          depth--;
          const start = starts.get(i)!;
          if (live.equals(start)) break;
          start.addAll(live);
          isSettled = false;
          break;
        }
        case BR:
          live.copy(frames[depth - 1 - it.n].target);
          break;
        case BR_IF:
          live.addAll(frames[depth - 1 - it.n].target);
          break;
        case BR_TABLE:
          live.words.fill(0);
          for (const n of it.to!) live.addAll(frames[depth - 1 - n].target);
          break;
        case RETURN: case UNREACHABLE:
          live.words.fill(0);
      }
    }
    return isSettled;
  };
  while (starts.size && !pass());
  pass(visit);
  return live;
}

/** One round of leaving things out, or `null` if there was nothing. */
function round(code: Instruction[], count: number): Instruction[] | null {
  const gone = new Uint8Array(code.length), sets = new Int32Array(count), gets = new Int32Array(count);
  let changed = false;
  for (const it of code) {
    if (it.op === GET) gets[it.n]++;
    else if (it.op === SET || it.op === TEE) sets[it.n]++;
  }
  // What can stand for a local: a small constant, another local, or that made 64 bits wide.
  const standIn = new Map<number, Instruction[]>(), madeOf = new Map<number, number[]>(), narrowed = new Int32Array(count);
  code.forEach((it, i) => {
    if (it.op === GET && code[i + 1]?.op === WRAP) narrowed[it.n]++;
  });
  // Several values are often put on the stack first and set after, so where each is made is found by going back.
  const madeAt = new Int32Array(count);
  let next = -1, firstSet = 0;
  code.forEach((it, i) => {
    if (it.op !== SET) return;
    if (code[i - 1].op !== SET) {
      next = i - 1;
      firstSet = i;
    }
    const at = next, last = code[at], own = last?.op === EXTEND_U ? code[at - 1] : last;
    next = own && (isConstant(own) || own.op === GET) ? at - (own === last ? 1 : 2) : -1;
    if (at < 0 || !own || sets[it.n] !== 1) return;
    madeAt[it.n] = at;
    if (own.op === GET) for (let k = firstSet; k < i; k++) if (code[k].n === own.n) return;
    if (isConstant(last)) {
      if (last.bytes.length <= 3) standIn.set(it.n, [last]);
    } else if (own.op === GET && own.n !== it.n && (own === last || 2 * narrowed[it.n] >= gets[it.n])) {
      standIn.set(it.n, own === last ? [own] : [own, last]);
    }
  });
  // A copy of a copy is made of both.
  for (const local of standIn.keys()) {
    let from = local;
    for (let i = 0; i < standIn.size; i++) {
      const own = standIn.get(from)?.[0];
      if (own?.op !== GET) break;
      const others = madeOf.get((from = own.n));
      if (others) others.push(local);
      else madeOf.set(from, [local]);
    }
  }
  const isLast = new Uint8Array(code.length), isDead = new Uint8Array(code.length);
  const atStart = backward(code, count, (i, live) => {
    const it = code[i];
    if (it.op === GET) isLast[i] = live.has(it.n) ? 0 : 1;
    else if (it.op === SET || it.op === TEE) {
      isDead[i] = live.has(it.n) ? 0 : 1;
      // It has to stay the same for as long as something stands for it.
      for (const other of madeOf.get(it.n) ?? []) if (live.has(other)) standIn.delete(other);
    }
  });
  for (const local of [...standIn.keys()]) if (atStart.has(local)) standIn.delete(local);
  if (standIn.size) {
    const out: Instruction[] = [];
    const put = (it: Instruction, depth: number) => {
      const by = it.op === GET && depth < count ? standIn.get(it.n) : undefined;
      if (by) for (const own of by) put(own, depth + 1);
      else out.push(it);
    };
    // Without setting such a local, and without working out what it was set to.
    code.forEach((it, i) => {
      const by = it.op === SET ? standIn.get(it.n) : undefined;
      if (!by) return;
      const to = madeAt[it.n] + 1;
      gone.fill(1, to - by.length, to);
      gone[i] = 1;
    });
    code.forEach((it, i) => gone[i] || put(it, 0));
    return out;
  }

  // Each value on the stack, with where its code starts, if that is all in one piece.
  type Value = { from: number; end: number; does: number };
  // `at` is where a local was last set, `height` how much was on the stack then, and `value` what it was set to.
  type Known = { at: number; height: number; value: Value | undefined; branches: number };
  const stack: Value[] = [], blocks: { height: number; known: Map<number, Known> }[] = [{ height: 0, known: new Map() }];
  const moved = new Map<number, [from: number, end: number]>(), isAlso = new Uint8Array(code.length), lastSet = new Int32Array(count).fill(-1), lastGet = new Int32Array(count).fill(-1);
  // When the stack last had only this much on it, and the values that wait on it.
  const lows: number[] = [], waits: [from: number, to: number][] = [];
  // How far back the last of each kind of effect was.
  let lastWrite = -1, lastControl = -1, branches = 0;
  const cut = (from: number, end: number) => {
    gone.fill(1, from, end + 1);
    changed = true;
  };
  const isWhole = (value: Value) => {
    for (let k = value.from; k <= value.end; k++) if (gone[k] || moved.has(k)) return false;
    return true;
  };
  for (let i = 0; i < code.length; i++) {
    const it = code[i], block = blocks[blocks.length - 1];
    if (it.op === GET && isLast[i]) {
      const known = block.known.get(it.n);
      if (known && lastSet[it.n] === known.at && lastGet[it.n] < known.at && !gone[known.at] && (known.branches === branches || (sets[it.n] === 1 && gets[it.n] === 1))) {
        const { value } = known;
        if (known.height === stack.length && canWait(known.at, known.height)) {
          // It can wait on the stack.
          cut(known.at, known.at);
          cut(i, i);
          stack.push({ from: -1, end: i, does: STAYS });
          waits.push([known.at, i]);
          continue;
        }
        if (value && value.from >= 0 && canMove(value, known.at)) {
          cut(value.from, known.at);
          moved.set(i, [value.from, value.end]);
          stack.push({ from: -1, end: i, does: STAYS });
          continue;
        }
      }
    }
    if (it.op === GET) lastGet[it.n] = i;
    const taken = it.pops ? stack.splice(Math.max(stack.length - it.pops, block.height)) : [];
    if (it.pops) lows[stack.length] = i;
    if (it.op === SET || it.op === TEE) {
      const value = taken[0];
      if (isDead[i]) {
        if (it.op === TEE) {
          cut(i, i);
          stack.push(value && value.end === i - 1 ? { ...value, end: i, from: -1 } : { from: -1, end: i, does: STAYS });
          lastSet[it.n] = i;
          continue;
        }
        if (value && value.from >= 0 && value.end === i - 1 && !(value.does & STAYS) && isWhole(value)) cut(value.from, i);
        else {
          code[i] = make(DROP, 0, 1, 0);
          changed = true;
        }
        continue;
      }
      lastSet[it.n] = i;
      if (it.op === SET) block.known.set(it.n, { at: i, height: stack.length, value: value?.end === i - 1 ? value : undefined, branches });
    } else if (it.op === DROP) {
      const value = taken[0];
      if (value && value.from >= 0 && value.end === i - 1 && !(value.does & STAYS) && isWhole(value)) cut(value.from, i);
    }
    if (it.op === SET) {
      const value = taken[0];
      // Its value was put on the stack early, and can be worked out here instead.
      if (value && value.from >= 0 && value.end < i - 1 && canMove(value, value.end)) {
        cut(value.from, value.end);
        moved.set(i, [value.from, value.end]);
        isAlso[i] = 1;
      }
    }
    if (it.does & WRITES) lastWrite = i;
    if (it.op === BR || it.op === BR_IF || it.op === BR_TABLE) branches++;
    if (isOpener(it.op) || it.op === ELSE || it.op === END || it.op === BR_IF || leaves(it.op)) lastControl = i;
    if (isOpener(it.op)) blocks.push({ height: stack.length, known: new Map() });
    else if (it.op === ELSE || it.op === END) {
      stack.length = Math.min(stack.length, block.height);
      if (it.op === END) blocks.pop();
      else block.known = new Map();
      if (!blocks.length) break;
    }
    if (it.pushes) {
      let from = i, does = it.does;
      for (let k = taken.length - 1; k >= 0; k--) {
        from = taken[k].from >= 0 && taken[k].end === from - 1 ? taken[k].from : -1;
        does |= taken[k].does;
        if (from < 0) break;
      }
      if (taken.length < it.pops) from = -1;
      for (let k = 0; k < it.pushes; k++) stack.push({ from: it.pushes === 1 ? from : -1, end: i, does });
    }
  }
  if (!changed) return null;
  const out: Instruction[] = [];
  code.forEach((it, i) => {
    const from = moved.get(i);
    if (from) for (let k = from[0]; k <= from[1]; k++) out.push(code[k]);
    if (!gone[i] && (!from || isAlso[i])) out.push(it);
  });
  return out;

  /** Whether nothing since `at` could change what a value is, and working it out changes nothing. */
  function canMove(value: Value, at: number) {
    if (value.does & STAYS || lastControl > at || (value.does & READS && lastWrite > at) || !isWhole(value)) return false;
    for (let k = value.from; k <= value.end; k++) {
      const { op, n } = code[k];
      if (op === TEE || (op === GET && lastSet[n] > at)) return false;
    }
    return true;
  }
  /** Whether a value could stay on the stack since `from`: nothing went below it, and what else waits ended before or is inside. */
  function canWait(from: number, height: number) {
    for (let h = 0; h < height; h++) if ((lows[h] ?? -1) > from) return false;
    for (let k = waits.length - 1; k >= 0 && waits[k][1] > from; k--) if (waits[k][0] < from) return false;
    return true;
  }
}

/** Lets locals share where they are never needed at the same time. Parameters keep their places. */
function share(code: Instruction[], parameters: number, types: ValType[]): { code: Instruction[]; locals: ValType[] } {
  const count = types.length, words = (count + 31) >> 5;
  const uses = new Float64Array(count), wanted: number[][] = [], beside: Bits[] = [];
  for (let i = 0; i < count; i++) wanted.push([]), beside.push(new Bits(words));
  const atStart = backward(code, count, (i, live) => {
    const it = code[i];
    if (it.op !== GET && it.op !== SET && it.op !== TEE) return;
    uses[it.n]++;
    if (it.op === GET) return;
    const from = it.op === SET && code[i - 1].op === GET ? code[i - 1].n : -1;
    const own = from >= 0 && live.has(from);
    if (from >= 0) wanted[it.n].push(from), wanted[from].push(it.n);
    // A copy may share with what it is a copy of.
    if (own) live.delete(from);
    beside[it.n].addAll(live);
    if (own) live.add(from);
  });
  const isUsed = (i: number) => uses[i] > 0;
  const each = (bits: Bits, then: (i: number) => void) => {
    bits.words.forEach((word, k) => {
      for (; word; word &= word - 1) then(k * 32 + 31 - Math.clz32(word & -word));
    });
  };
  // Parameters have their values at the start, and what is read before it is set has to be zero there.
  for (let i = 0; i < parameters; i++) {
    beside[i].addAll(atStart);
    for (let k = 0; k < parameters; k++) beside[i].add(k);
  }
  for (let i = 0; i < count; i++) if (atStart.has(i)) beside[i].addAll(atStart);
  for (let i = 0; i < count; i++) each(beside[i], (k) => beside[k].add(i));

  type Place = { type: ValType; uses: number; taken: Bits };
  const places: Place[] = [], placeOf: Place[] = [];
  const put = (i: number, place: Place) => {
    placeOf[i] = place;
    place.uses += uses[i];
    place.taken.addAll(beside[i]);
  };
  for (let i = 0; i < parameters; i++) put(i, (places[i] = { type: types[i], uses: 0, taken: new Bits(words) }));
  for (let i = parameters; i < count; i++) {
    if (!isUsed(i)) continue;
    const fits = (place: Place | undefined) => place && place.type === types[i] && !place.taken.has(i);
    let place = wanted[i].map((it) => placeOf[it]).find(fits) ?? places.find(fits);
    if (!place) places.push((place = { type: types[i], uses: 0, taken: new Bits(words) }));
    put(i, place);
  }
  // The numbers of the first 128 take one byte, and those of a type side by side take one entry.
  const own = places.slice(parameters), totals = new Map<ValType, number>();
  for (const it of own) totals.set(it.type, (totals.get(it.type) ?? 0) + 1);
  own.sort((a, b) => totals.get(a.type)! - totals.get(b.type)! || (a.type < b.type ? -1 : a.type > b.type ? 1 : b.uses - a.uses));
  const numbers = new Map([...places.slice(0, parameters), ...own].map((it, i) => [it, i]));
  const out: Instruction[] = [];
  code.forEach((it) => {
    if (it.op !== GET && it.op !== SET && it.op !== TEE) return out.push(it);
    const n = numbers.get(placeOf[it.n])!, last = out[out.length - 1];
    if (it.op === SET && last.op === GET && last.n === n) return out.pop();
    if (it.op === GET && last?.op === SET && last.n === n) return (out[out.length - 1] = make(TEE, n, 1, 1, STAYS));
    out.push(make(it.op, n, it.pops, it.pushes, it.does));
  });
  return { code: out, locals: own.map((it) => it.type) };
}

const isConstant = (it: Instruction | undefined) => it?.op === I32_CONST || it?.op === I64_CONST;
function valueOf({ bytes }: Instruction): bigint {
  let bits = 0n;
  for (let i = bytes.length - 1; i > 0; i--) bits = (bits << 7n) | BigInt(bytes[i] & 127);
  return BigInt.asIntN(7 * (bytes.length - 1), bits);
}
const constant = (is64: boolean, value: bigint) =>
  make(is64 ? I64_CONST : I32_CONST, 0, 0, 1, 0, [is64 ? I64_CONST : I32_CONST, ...signed(BigInt.asIntN(is64 ? 64 : 32, value))]);

// From `eqz` on, in the order of wasm's numbers.
const COMPARE: ((a: bigint, b: bigint, u: (n: bigint) => bigint) => boolean)[] = [
  (a, b) => a === b, (a, b) => a !== b, (a, b) => a < b, (a, b, u) => u(a) < u(b), (a, b) => a > b, (a, b, u) => u(a) > u(b),
  (a, b) => a <= b, (a, b, u) => u(a) <= u(b), (a, b) => a >= b, (a, b, u) => u(a) >= u(b),
];
const WORK: Record<number, (a: bigint, b: bigint) => bigint> = { 0: (a, b) => a + b, 1: (a, b) => a - b, 2: (a, b) => a * b, 7: (a, b) => a & b, 8: (a, b) => a | b, 9: (a, b) => a ^ b };

// In the order of `COMPARE`: what is true just when each isn't.
const OPPOSITE = [1, 0, 8, 9, 6, 7, 4, 5, 2, 3];
const EQZ = 0x45, EQZ_64 = 0x50, F32_EQ = 0x5b, F64_EQ = 0x61;
const opposite = (op: number): number | null =>
  op > EQZ && op < EQZ_64 ? 0x46 + OPPOSITE[op - 0x46] : op > EQZ_64 && op < F32_EQ ? 0x51 + OPPOSITE[op - 0x51]
  : op === F32_EQ || op === F64_EQ ? op + 1 : op === F32_EQ + 1 || op === F64_EQ + 1 ? op - 1 : null;
const isTest = (it: Instruction | undefined) => !!it && it.op >= EQZ && it.op <= 0x66;
const isBit = (it: Instruction | undefined) => isTest(it) || it?.op === I32_CONST && it.bytes.length === 2 && it.bytes[1] < 2;

/** The locals that only ever hold 0 or 1, going by what is worked out right before each is set. */
function bitsOf(code: Instruction[], parameters: number, types: ValType[]): Uint8Array {
  const is = new Uint8Array(types.length);
  for (let i = parameters; i < types.length; i++) is[i] = types[i] === "i32" ? 1 : 0;
  code.forEach((it, i) => {
    if ((it.op === SET || it.op === TEE) && !isBit(code[i - 1])) is[it.n] = 0;
  });
  return is;
}

/**
 * Keeps an i64 as an i32 if that is all that is ever needed of it, as with most addresses. The others
 * need their upper half in few places, and it is known to be zero.
 */
function narrower(code: Instruction[], parameters: number, types: ValType[]): { code: Instruction[]; types: ValType[] } {
  const count = types.length, wraps = new Int32Array(count), wide = new Int32Array(count), isShort = new Uint8Array(count).fill(1);
  code.forEach((it, i) => {
    if (!isLocal(it.op) || types[it.n] !== "i64") return;
    if (it.op !== SET) code[i + 1]?.op === WRAP ? wraps[it.n]++ : wide[it.n]++;
    if (it.op === GET) return;
    const last = code[i - 1], value = last.op === I64_CONST ? valueOf(last) : -1n;
    if (last.op !== EXTEND_U && (value < 0n || value >= 1n << 32n)) isShort[it.n] = 0;
  });
  const isNarrow = (n: number) => n >= parameters && wraps[n] > 0 && (!wide[n] || (isShort[n] === 1 && wraps[n] > wide[n]));
  if (!types.some((_, i) => isNarrow(i))) return { code, types };
  const out: Instruction[] = [], wrap = make(WRAP, 0, 1, 1), extend = make(EXTEND_U, 0, 1, 1);
  code.forEach((it, i) => {
    if (it.op === WRAP && isLocal(code[i - 1].op) && code[i - 1].op !== SET && isNarrow(code[i - 1].n)) return;
    if (!isLocal(it.op) || !isNarrow(it.n)) return out.push(it);
    if (it.op !== GET) out.push(wrap);
    out.push(it);
    if (it.op !== SET && code[i + 1]?.op !== WRAP) out.push(extend);
  });
  return { code: out, types: types.map((it, i) => (isNarrow(i) ? "i32" : it)) };
}

/** Shorter ways to write the same. */
function shorter(code: Instruction[], parameters: number, types: ValType[]): Instruction[] {
  const out: Instruction[] = [], bits = bitsOf(code, parameters, types);
  const isTruth = (it: Instruction | undefined) => isBit(it) || (it?.op === GET || it?.op === TEE) && bits[it.n] === 1;
  for (const it of code) {
    const last = out[out.length - 1], { op } = it;
    if (op === EQZ && last) {
      const other = opposite(last.op);
      if (other !== null) {
        out[out.length - 1] = make(other, 0, 2, 1);
        continue;
      }
      if (last.op === EQZ && isTruth(out[out.length - 2])) {
        out.pop();
        continue;
      }
    }
    if (op === EQZ_64 && last?.op === EXTEND_U) {
      out[out.length - 1] = make(EQZ, 0, 1, 1);
      continue;
    }
    if (op === IF || op === BR_IF) {
      // Any number but zero will do.
      for (let test = last; test; test = out[out.length - 1]) {
        if (test.op === EQZ && out[out.length - 2]?.op === EQZ) out.length -= 2;
        else if (test.op === 0x47 && isConstant(out[out.length - 2]) && valueOf(out[out.length - 2]) === 0n) out.length -= 2;
        else break;
      }
      out.push(it);
      continue;
    }
    if (op === WRAP && last?.op === 0x29) {
      // The lower half comes first in memory.
      out[out.length - 1] = make(0x28, 0, 1, 1, READS, [0x28, Math.min(2, last.bytes[1]), ...last.bytes.slice(2)]);
      continue;
    }
    // A store takes only the lower bits.
    if ((op === 0x3a && (last?.op === 0xc0 || last?.op === 0xc1)) || (op === 0x3b && last?.op === 0xc1)) out.pop();
    else if ((op === 0x3a || op === 0x3b) && last?.op === 0x71 && isConstant(out[out.length - 2])) {
      const mask = op === 0x3a ? 255n : 65535n;
      if ((valueOf(out[out.length - 2]) & mask) === mask) out.length -= 2;
    }
    if (op === WRAP && (last?.op === EXTEND_U || last?.op === EXTEND_S)) {
      out.pop();
      continue;
    }
    if (!isConstant(last)) {
      out.push(it);
      continue;
    }
    const b = valueOf(last), is64 = last.op === I64_CONST, bits = is64 ? 64 : 32;
    const compare = op - (is64 ? 0x51 : 0x46), work = op - (is64 ? 0x7c : 0x6a);
    const before = out[out.length - 2], isPair = before?.op === last.op;
    const put = (taken: number, ...made: Instruction[]) => {
      out.length -= taken;
      out.push(...made);
    };
    if (!is64 && isTruth(before) && op >= 0x46 && op <= 0x73) {
      // The same as the bit, or its opposite.
      const same = (op === 0x46 && b === 1n) || (op === 0x47 && b === 0n) || (op === 0x71 && b === 1n) || (op === 0x73 && b === 0n);
      const other = (op === 0x47 && b === 1n) || (op === 0x46 && b === 0n) || (op === 0x73 && b === 1n);
      if (same) {
        out.pop();
        continue;
      }
      if (other) {
        const turned = opposite(before.op);
        put(turned === null ? 1 : 2, make(turned ?? EQZ, 0, turned === null ? 1 : 2, 1));
        continue;
      }
    }
    if (is64 && before?.op === EXTEND_U && COMPARE[compare] && b >= 0n && b < 1n << 32n) {
      // Both fit in an i32, without a sign.
      put(2, constant(false, b), make(0x46 + (compare < 2 ? compare : compare | 1), 0, 2, 1));
      continue;
    }
    if (it.op === (is64 ? 0x7c : 0x6a) || it.op === (is64 ? 0x7d : 0x6b)) {
      // Adds what was added before.
      const earlier = out[out.length - 3], isAdd = work === 0, wasAdd = before?.op === (is64 ? 0x7c : 0x6a);
      if (earlier?.op === last.op && (wasAdd || before?.op === (is64 ? 0x7d : 0x6b))) {
        const total = (wasAdd ? valueOf(earlier) : -valueOf(earlier)) + (isAdd ? b : -b);
        put(3, ...(BigInt.asIntN(bits, total) === 0n ? [] : [constant(is64, total), make(is64 ? 0x7c : 0x6a, 0, 2, 1)]));
        continue;
      }
    }
    if (op === WRAP) put(1, constant(false, b));
    else if (op === EXTEND_U) put(1, constant(true, BigInt.asUintN(32, b)));
    else if (op === EXTEND_S) put(1, constant(true, b));
    else if (op === (is64 ? 0x50 : 0x45)) put(1, constant(false, b === 0n ? 1n : 0n));
    else if (isPair && COMPARE[compare]) put(2, constant(false, COMPARE[compare](valueOf(before), b, (n) => BigInt.asUintN(bits, n)) ? 1n : 0n));
    else if (isPair && WORK[work]) put(2, constant(is64, WORK[work](valueOf(before), b)));
    else if (compare === 0 && b === 0n) put(1, make(is64 ? 0x50 : 0x45, 0, 1, 1));
    // Adding, taking away or shifting by nothing, and multiplying by one.
    else if ((b === 0n && (work === 0 || work === 1 || work === 8 || (work >= 10 && work <= 12))) || (b === 1n && work === 2)) out.pop();
    else out.push(it);
  }
  return out;
}

/** Leaves out branches that are never taken, jumps to what comes next anyway, and blocks that nothing leaves. */
function straighter(code: Instruction[]): Instruction[] {
  const open: number[] = [], ends = new Map<number, number>(), elses = new Map<number, number>(), targets = new Map<number, number[]>();
  code.forEach((it, i) => {
    if (isOpener(it.op)) open.push(i);
    else if (it.op === ELSE) elses.set(open[open.length - 1], i);
    else if (it.op === END && open.length) ends.set(open.pop()!, i);
    else if (it.op === BR || it.op === BR_IF) targets.set(i, [open[open.length - 1 - it.n] ?? -1]);
    else if (it.op === BR_TABLE) targets.set(i, it.to!.map((n) => open[open.length - 1 - n] ?? -1));
  });
  const gone = new Uint8Array(code.length), becomes = new Map<number, Instruction[]>();
  const cut = (from: number, to: number) => gone.fill(1, from, to);
  for (const [at, end] of [...ends].sort((a, b) => a[0] - b[0])) {
    if (code[at].op !== IF || gone[at]) continue;
    const other = elses.get(at), last = code[at - 1];
    if (last.op === I32_CONST) {
      gone[at - 1] = 1;
      becomes.set(at, [make(BLOCK, 0, 0, 0, STAYS, [BLOCK, 0x40])]);
      if (valueOf(last) !== 0n) other !== undefined && cut(other, end);
      else cut(at + 1, other === undefined ? end : other + 1);
    } else if (other === undefined && end === at + 1) {
      becomes.set(at, [make(DROP, 0, 1, 0)]);
      gone[end] = 1;
    } else if (other === end - 1) gone[other] = 1;
    else if (other === at + 1) {
      becomes.set(at, [make(0x45, 0, 1, 1), code[at]]);
      gone[other] = 1;
    }
  }
  const elseEnds = new Map([...elses].map(([at, other]) => [other, ends.get(at)!]));
  for (const [i, [target]] of targets) {
    if (code[i].op !== BR || gone[i] || target < 0 || code[target].op === LOOP) continue;
    // Where the program goes without the jump.
    let next = i + 1;
    while (next < ends.get(target)! && (gone[next] || code[next].op === END || code[next].op === ELSE)) next = (!gone[next] && elseEnds.get(next)) || next + 1;
    if (next === ends.get(target)) gone[i] = 1;
  }
  const isTarget = new Set<number>();
  for (const [i, to] of targets) if (!gone[i]) for (const it of to) isTarget.add(it);
  for (const [at, end] of ends) {
    if (gone[at]) continue;
    const op = becomes.get(at)?.[0].op ?? code[at].op;
    if ((op === BLOCK || op === LOOP) && !isTarget.has(at)) gone[at] = gone[end] = 1;
  }
  const out: Instruction[] = [], kept: number[] = [];
  const depth = (target: number) => (target < 0 ? kept.length : kept.length - 1 - kept.lastIndexOf(target));
  code.forEach((it, i) => {
    if (gone[i]) return;
    if (isOpener(it.op) && becomes.get(i)?.[0].op !== DROP) kept.push(i);
    else if (it.op === END) kept.pop();
    const to = targets.get(i)?.map(depth);
    if (!to) out.push(...(becomes.get(i) ?? [it]));
    else if (it.op === BR_TABLE) out.push({ ...it, to, bytes: [BR_TABLE, ...unsigned(to.length - 1), ...to.flatMap((n) => unsigned(n))] });
    else out.push(it.n === to[0] ? it : { ...it, n: to[0], bytes: [it.op, ...unsigned(to[0])] });
  });
  return out;
}

/** The locals that are used, numbered without gaps, if that leaves much fewer. */
function numbered(code: Instruction[], parameters: number, types: ValType[]): { code: Instruction[]; types: ValType[] } {
  const numbers = new Int32Array(types.length).fill(-1), kept = types.slice(0, parameters);
  for (let i = 0; i < parameters; i++) numbers[i] = i;
  for (const it of code) if (isLocal(it.op) && numbers[it.n] < 0) numbers[it.n] = kept.push(types[it.n]) - 1;
  if (kept.length + 32 > 0.8 * types.length) return { code, types };
  return { code: code.map((it) => (isLocal(it.op) && numbers[it.n] !== it.n ? make(it.op, numbers[it.n], it.pops, it.pushes, it.does) : it)), types: kept };
}

/** `if` around a lone jump, as one conditional jump. */
function withConditionalJumps(code: Instruction[]): Instruction[] {
  const out: Instruction[] = [];
  for (let i = 0; i < code.length; i++) {
    const [it, jump, end] = code.slice(i, i + 3);
    if (it.op === IF && jump.op === BR && end.op === END && jump.n > 0) {
      out.push(make(BR_IF, jump.n - 1, 1, 0, STAYS, [BR_IF, ...unsigned(jump.n - 1)]));
      i += 2;
    } else out.push(it);
  }
  return out;
}

const MOST_ROUNDS = 6;
export type Tidied = { code: Instruction[]; locals: ValType[] };
export const tidy = (bytes: number[], type: FunctionType, locals: ValType[], signatures: Signatures) => tidyCode(decode(bytes, signatures), type, locals);
export function tidyCode(decoded: Instruction[], type: FunctionType, locals: ValType[]): Tidied {
  const parameters = type.parameters.length;
  let { code, types } = numbered(straighter(shorter(withoutUnreached(decoded), parameters, [...type.parameters, ...locals])), parameters, [...type.parameters, ...locals]);
  for (let i = 0; i < MOST_ROUNDS; i++) {
    // What is worked out by now can show that a branch is never taken.
    if (i === 2 || i === 4) code = withoutUnreached(straighter(code));
    const next = round(code, types.length);
    if (!next) break;
    ({ code, types } = narrower(shorter(next, parameters, types), parameters, types));
    ({ code, types } = numbered(code, parameters, types));
  }
  code = shorter(straighter(code), parameters, types);
  const shared = share(code, parameters, types);
  return { code: withConditionalJumps(shared.code), locals: shared.locals };
}
export function encode(code: Instruction[]): number[] {
  const out: number[] = [];
  for (const it of code) {
    if (isLocal(it.op) || it.op === CALL) out.push(it.op, ...unsigned(it.n));
    else for (const byte of it.bytes) out.push(byte);
  }
  return out;
}

/** A function's code with some bodies in place of the calls to them, those that `bodyOf` gives. */
export function inlined(of: FunctionType & Tidied, bodyOf: (index: number) => (FunctionType & Tidied) | null): Tidied {
  const out: Instruction[] = [], locals = [...of.locals];
  const local = (type: ValType) => of.parameters.length + locals.push(type) - 1;
  for (const it of of.code) {
    const body = it.op === CALL ? bodyOf(it.n) : null;
    if (!body) {
      out.push(it);
      continue;
    }
    const types = [...body.parameters, ...body.locals], own = types.map(local), results = body.results.map(local);
    for (let i = body.parameters.length - 1; i >= 0; i--) out.push(make(SET, own[i], 1, 0));
    // In a loop, the locals still have what the last turn left there.
    const atStart = backward(body.code, types.length, () => {});
    for (let i = body.parameters.length; i < types.length; i++) if (atStart.has(i)) out.push(...zero(types[i]), make(SET, own[i], 1, 0));
    out.push(make(BLOCK, 0, 0, 0, STAYS, [BLOCK, 0x40]));
    let depth = 0;
    const leave = () => {
      for (let i = results.length - 1; i >= 0; i--) out.push(make(SET, results[i], 1, 0));
    };
    body.code.forEach((inner, i) => {
      if (inner.op === RETURN) {
        leave();
        return out.push(make(BR, depth, 0, 0, STAYS, [BR, ...unsigned(depth)]));
      }
      if (isLocal(inner.op)) return out.push(make(inner.op, own[inner.n], inner.pops, inner.pushes, inner.does));
      if (isOpener(inner.op)) depth++;
      else if (inner.op === END) depth--;
      // Its last `end` comes after what it gives, if anything gets there.
      if (i === body.code.length - 1 && !leaves(body.code[i - 1]?.op)) leave();
      out.push(inner);
    });
    for (const result of results) out.push(make(GET, result, 0, 1));
  }
  return { code: out, locals };
}
const zero = (type: ValType): Instruction[] => {
  if (type === "v128") return [constant(false, 0n), make(VECTOR, 0, 1, 1, 0, [VECTOR, 15])];
  if (type === "i32" || type === "i64") return [constant(type === "i64", 0n)];
  const op = type === "f32" ? F32_CONST : F64_CONST;
  return [make(op, 0, 0, 1, 0, [op, ...Array(type === "f32" ? 4 : 8).fill(0)])];
};

/**
 * Where every way out of a block sets the same local, the block gives the value and one `set` after it
 * is enough. Nothing else here knows blocks that give something, so this comes after all of it.
 */
export function withResults(code: Instruction[], types: ValType[]): Instruction[] {
  type Open = { at: number; exits: number[]; other: number; isPlain: boolean };
  const open: Open[] = [], gone = new Uint8Array(code.length), becomes = new Map<number, Instruction>(), after = new Map<number, Instruction>();
  /** The `set` that comes right before, going by what was moved so far. */
  const setBefore = (i: number): { at: number; n: number; isMoved: boolean } | null => {
    const last = i - 1;
    const moved = after.get(last);
    if (moved) return { at: last, n: moved.n, isMoved: true };
    return last >= 0 && !gone[last] && code[last].op === SET ? { at: last, n: code[last].n, isMoved: false } : null;
  };
  const targetOf = (n: number): Open | undefined => open[open.length - 1 - n];
  code.forEach((it, i) => {
    if (isOpener(it.op)) return void open.push({ at: i, exits: [], other: -1, isPlain: it.op !== LOOP });
    if (it.op === ELSE) open[open.length - 1].other = i;
    else if (it.op === BR) targetOf(it.n)?.exits.push(i);
    else if (it.op === BR_IF) {
      const target = targetOf(it.n);
      if (target) target.isPlain = false;
    } else if (it.op === BR_TABLE) for (const n of it.to!) {
      const target = targetOf(n);
      if (target) target.isPlain = false;
    }
    if (it.op !== END) return;
    const block = open.pop();
    if (!block || !block.isPlain || (code[block.at].op === IF && block.other < 0)) return;
    const ends = [...block.exits];
    for (const end of [i, block.other]) if (end >= 0 && !leaves(code[end - 1].op)) ends.push(end);
    const sets = ends.map(setBefore), n = sets[0]?.n;
    if (sets.length < 2 || n === undefined || sets.some((set) => set?.n !== n)) return;
    for (const set of sets) set!.isMoved ? after.delete(set!.at) : (gone[set!.at] = 1);
    const { op } = code[block.at];
    becomes.set(block.at, make(op, 0, op === IF ? 1 : 0, 0, STAYS, [op, VAL[types[n]]]));
    after.set(i, make(SET, n, 1, 0));
  });
  const out: Instruction[] = [];
  code.forEach((it, i) => {
    const last = out[out.length - 1];
    if (it.op === GET && last?.op === SET && last.n === it.n) out[out.length - 1] = make(TEE, it.n, 1, 1, STAYS);
    else if (!gone[i]) out.push(becomes.get(i) ?? it);
    const set = after.get(i);
    if (set) out.push(set);
  });
  return out;
}
