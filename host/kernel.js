// What a program finds behind its descriptors: files, pipes and sockets, as Linux has them.
//
// There is one of these for a program, and every thread's calls come here. `files` has the functions
// of `node:fs`, so it can be that or `memoryFiles()`. `network` is `nodeNetwork()` or `loopback()`.
//
// Nothing here ever waits. A call that would is tried again each time that something it waits for
// changes, and its answer goes to `done`.

import {
  anyOf, decodeAddress, encodeAddress, entryType, ERRORS, fail, IPV4, IPV6, O, POLL, putStat, putStatx, UNIX,
} from "./linux.js";

/** The answer to a call that has to wait. */
export const WAITS = Symbol("waits");

const AT_CWD = -100, AT_NOFOLLOW = 0x100, AT_REMOVEDIR = 0x200, AT_FOLLOW = 0x400, AT_EMPTY_PATH = 0x1000;
const PIPE_ROOM = 65536, SOCKET_ROOM = 1 << 18, MOST_AT_ONCE = 1 << 24, MOST_DESCRIPTORS = 1 << 16;
const encoder = new TextEncoder(), decoder = new TextDecoder();

const answerTo = (error) => {
  const number = ERRORS[error.code];
  if (number) return -number;
  if (typeof error.code === "string" && error.code.startsWith("ERR_")) return -ERRORS.EINVAL;
  if (typeof error.errno === "number" && error.errno < 0) return error.errno;
  // A pointer to outside of the memory.
  if (error instanceof RangeError) return -ERRORS.EFAULT;
  throw error;
};

/** Bytes on their way from one end to the other. */
class Channel {
  parts = [];
  size = 0;
  ended = false;
  constructor(room) {
    this.room = room;
  }
  /** Takes as much as there is room for, and says how much that was. */
  put(bytes) {
    const part = bytes.subarray(0, Math.max(0, this.room - this.size));
    if (part.length) this.parts.push(part.slice());
    this.size += part.length;
    return part.length;
  }
  take(to, isPeek = false) {
    let done = 0;
    for (let i = 0; done < to.length && this.parts.length > i; ) {
      const part = this.parts[i].subarray(0, to.length - done);
      to.set(part, done);
      done += part.length;
      if (isPeek) i++;
      else if (part.length === this.parts[0].length) this.parts.shift();
      else this.parts[0] = this.parts[0].subarray(part.length);
    }
    if (!isPeek) this.size -= done;
    return done;
  }
}

/** What a descriptor stands for. Several may stand for one, after a `dup`. */
class Open {
  count = 0;
  status = O.RDWR;
  waiting = new Set();
  /** Tries again what waits for this. */
  changed() {
    for (const it of [...this.waiting]) it();
  }
  read() {
    return fail("EINVAL");
  }
  write() {
    return fail("EINVAL");
  }
  seek() {
    return fail("ESPIPE");
  }
  get ready() {
    return POLL.IN | POLL.OUT;
  }
  /** How long a read or a write waits, in milliseconds. */
  readLimit = Infinity;
  writeLimit = Infinity;
  close() {}
  stat() {
    return stateOf(0o010600);
  }
}
/** The state of something that is in no file system. */
const stateOf = (mode) => ({
  dev: 0n, ino: 0n, nlink: 1n, mode: BigInt(mode), uid: 0n, gid: 0n, rdev: 0n, size: 0n, blksize: 4096n, blocks: 0n,
  atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n, birthtimeNs: 0n,
});

class File extends Open {
  position = 0;
  entries = null;
  constructor(files, fd, path, status) {
    super();
    Object.assign(this, { files, fd, path, status });
    const mode = entryType(files.fstatSync(fd, { bigint: true }).mode);
    this.isFolder = mode === 4;
    // A terminal or a pipe has no positions, and a device such as /dev/null takes any.
    this.isPlain = mode === 8 || mode === 6;
    this.isDevice = mode === 2;
  }
  read(to, at = null) {
    if (at !== null && !this.isPlain && !this.isDevice) fail(this.isFolder ? "EISDIR" : "ESPIPE");
    // Real files are read by code that may not take shared memory.
    const bytes = new Uint8Array(to.length);
    const count = this.files.readSync(this.fd, bytes, 0, bytes.length, this.isPlain ? at ?? this.position : null);
    to.set(bytes.subarray(0, count));
    if (at === null) this.position += count;
    return count;
  }
  write(bytes, at = null) {
    if (at !== null && !this.isPlain && !this.isDevice) fail("ESPIPE");
    const isAtEnd = this.status & O.APPEND;
    const count = this.files.writeSync(this.fd, bytes, 0, bytes.length, this.isPlain && !isAtEnd ? at ?? this.position : null);
    if (at === null) this.position = isAtEnd && this.isPlain ? Number(this.stat().size) : this.position + count;
    return count;
  }
  seek(offset, from) {
    if (this.isFolder) {
      if (offset || from) fail("EINVAL");
      this.entries = null;
      return (this.position = 0);
    }
    if (this.isDevice) return 0;
    if (!this.isPlain) fail("ESPIPE");
    const start = [0, this.position, Number(this.stat().size)][from] ?? fail("EINVAL");
    if (start + offset < 0) fail("EINVAL");
    return (this.position = start + offset);
  }
  stat() {
    return this.files.fstatSync(this.fd, { bigint: true });
  }
  close() {
    this.files.closeSync(this.fd);
  }
}

/** The input or an output that the program starts with. */
class Standard extends Open {
  constructor(number, outside) {
    super();
    Object.assign(this, { number, outside, status: number ? O.WRONLY : 0 });
    this.input = new Channel(Infinity);
  }
  read(to) {
    if (this.number) fail("EBADF");
    const { outside } = this;
    if (outside.readNow) return outside.readNow(to);
    if (!this.isStarted) {
      this.isStarted = true;
      outside.input((bytes) => (this.input.put(bytes), this.changed()), () => ((this.input.ended = true), this.changed()));
    }
    return this.input.size || !to.length ? this.input.take(to) : this.input.ended ? 0 : WAITS;
  }
  write(bytes) {
    if (!this.number) fail("EBADF");
    this.outside.write(this.number, bytes);
    return bytes.length;
  }
  get ready() {
    if (this.number) return POLL.OUT;
    if (this.outside.readNow) return POLL.IN;
    this.read(new Uint8Array(0));
    return this.input.size || this.input.ended ? POLL.IN : 0;
  }
  stat() {
    return this.outside.stat?.(this.number) ?? stateOf(0o020620);
  }
}

class PipeEnd extends Open {
  constructor(channel, isReader) {
    super();
    Object.assign(this, { channel, isReader, status: isReader ? 0 : O.WRONLY });
  }
  read(to) {
    if (!this.isReader) fail("EBADF");
    if (this.channel.size || !to.length) {
      const count = this.channel.take(to);
      this.other.changed();
      return count;
    }
    return this.other.count ? WAITS : 0;
  }
  write(bytes) {
    if (this.isReader) fail("EBADF");
    if (!this.other.count) fail("EPIPE");
    // A small write is never split.
    if (bytes.length <= 4096 && this.channel.room - this.channel.size < bytes.length) return WAITS;
    const count = this.channel.put(bytes);
    if (count) this.other.changed();
    return count || (bytes.length ? WAITS : 0);
  }
  get ready() {
    const { channel, other } = this;
    if (this.isReader) return (channel.size ? POLL.IN : 0) | (other.count ? 0 : POLL.HUP);
    return (channel.room - channel.size >= 4096 ? POLL.OUT : 0) | (other.count ? 0 : POLL.ERR);
  }
  close() {
    this.other.changed();
  }
}

class Socket extends Open {
  options = new Map();
  error = null;
  local = null;
  remote = null;
  constructor(network, family) {
    super();
    Object.assign(this, { network, family });
  }
  /** The error that a call hasn't been told of. It is told once. */
  takeError() {
    const { error } = this;
    this.error = null;
    return error;
  }
  /** Options that matter when an address is taken. */
  choices() {
    const isOn = (name) => this.options.get(name)?.[0] === 1;
    return { only6: isOn("ipv6_v6only"), reuseAddress: isOn("reuseaddr"), reusePort: isOn("reuseport") };
  }
  failIfBroken() {
    const error = this.takeError();
    if (error) fail(error);
  }
  stat() {
    return stateOf(0o140777);
  }
}

class Stream extends Socket {
  type = 1;
  /** `new`, `binding`, `bound`, `listening`, `connecting` or `open`. */
  state = "new";
  inbox = new Channel(Infinity);
  queue = [];
  link = null;
  listener = null;
  isReadOver = false;
  isWriteOver = false;

  /** What the network calls as things happen to a connection. */
  events() {
    return {
      opened: (local, remote) => {
        Object.assign(this, { state: "open", local, remote });
        this.changed();
      },
      failed: (code) => {
        Object.assign(this, { state: "new", error: code, link: null });
        this.changed();
      },
      received: (bytes) => {
        if (this.isReadOver) return;
        this.inbox.put(bytes);
        if (this.inbox.size >= SOCKET_ROOM) this.link.pause();
        this.changed();
      },
      ended: () => {
        this.inbox.ended = true;
        this.changed();
      },
      drained: () => this.changed(),
      broken: (code) => {
        Object.assign(this, { error: code, isWriteOver: true, isBroken: true });
        this.inbox.ended = true;
        this.changed();
      },
    };
  }

  bind(address) {
    if (this.state === "bound" && this.asked) return (this.asked = false), 0;
    if (this.state === "binding") return WAITS;
    this.failIfBroken();
    if (this.state !== "new") fail("EINVAL");
    this.state = "binding";
    this.asked = true;
    // The port has to be known now, so this listens at once, and refuses who comes before `listen`.
    this.listener = this.network.listen(address, {
      ready: (local) => {
        Object.assign(this, { state: "bound", local });
        this.changed();
      },
      failed: (code) => {
        Object.assign(this, { state: "new", error: code, listener: null });
        this.changed();
      },
      connected: (link, local, remote) => {
        if (this.state !== "listening" || this.queue.length > this.backlog) return link.reset();
        this.queue.push({ link, local, remote });
        this.changed();
      },
    }, this.choices());
    return this.bindResult();
  }
  bindResult() {
    if (this.state === "binding") return WAITS;
    if (this.state === "bound") return (this.asked = false), 0;
    return fail(this.takeError());
  }
  listen(backlog) {
    if (this.state === "new" && this.family !== UNIX) {
      const bound = this.bind(anyOf(this.family));
      if (bound === WAITS) return WAITS;
    }
    if (this.state === "binding") return WAITS;
    this.failIfBroken();
    if (this.state !== "bound" && this.state !== "listening") fail("EINVAL");
    this.state = "listening";
    this.backlog = Math.min(backlog, 4096);
    return 0;
  }
  accept() {
    if (this.state !== "listening") fail("EINVAL");
    const next = this.queue.shift();
    if (!next) return this.isReadOver ? fail("EINVAL") : WAITS;
    const stream = new Stream(this.network, this.family);
    Object.assign(stream, { ...next, state: "open" });
    next.link.start(stream.events());
    return stream;
  }
  connect(address) {
    if (this.state === "open") {
      if (!this.isConnecting) fail("EISCONN");
      this.isConnecting = false;
      return 0;
    }
    if (this.state === "connecting") return WAITS;
    if (this.isConnecting || this.error) {
      this.isConnecting = false;
      this.failIfBroken();
    }
    if (this.state === "listening") fail("EISCONN");
    const from = this.state === "bound" ? this.local : null;
    this.listener?.close();
    this.listener = null;
    this.state = "connecting";
    this.isConnecting = true;
    this.inbox = new Channel(Infinity);
    const link = this.network.connect(address, from, this.events());
    // It may have failed already.
    if (this.state !== "new") this.link = link;
    for (const [name, value] of this.options) this.link?.option(name, value);
    return this.state === "connecting" ? WAITS : this.connect(address);
  }
  read(to, _at, isPeek = false) {
    if (this.inbox.size) {
      const wasFull = this.inbox.size >= SOCKET_ROOM, count = this.inbox.take(to, isPeek);
      if (!isPeek) this.link.taken?.();
      if (wasFull && this.inbox.size < SOCKET_ROOM) this.link.resume();
      return count;
    }
    this.failIfBroken();
    if (this.isReadOver || this.inbox.ended) return 0;
    return this.state === "open" ? WAITS : fail("ENOTCONN");
  }
  write(bytes) {
    if (this.error) this.failIfBroken();
    if (this.isWriteOver) fail("EPIPE");
    if (this.state !== "open") fail(this.state === "connecting" ? "EAGAIN" : "ENOTCONN");
    if (this.link.isGone) fail("EPIPE");
    const room = SOCKET_ROOM - this.link.queued;
    if (room <= 0) return WAITS;
    const part = bytes.subarray(0, room);
    if (part.length) this.link.send(part.slice());
    return part.length;
  }
  shutdown(how) {
    if (this.state === "listening" && how !== 1) {
      this.isReadOver = true;
      this.changed();
      return 0;
    }
    if (this.state !== "open" || this.isBroken) fail("ENOTCONN");
    if (how !== 1) this.isReadOver = true;
    if (how !== 0 && !this.isWriteOver) {
      this.isWriteOver = true;
      this.link.end();
    }
    this.changed();
    return 0;
  }
  setOption(name, value) {
    this.link?.option(name, value);
  }
  get ready() {
    if (this.state === "listening") return this.queue.length ? POLL.IN : 0;
    if (this.state === "connecting") return 0;
    if (this.error) return POLL.IN | POLL.OUT | POLL.ERR | POLL.HUP;
    if (this.state !== "open") return POLL.OUT | POLL.HUP;
    const isOver = this.inbox.ended || this.isReadOver;
    return (this.inbox.size || isOver ? POLL.IN : 0) | (isOver ? POLL.RDHUP : 0) |
      (this.isWriteOver || this.link.queued < SOCKET_ROOM ? POLL.OUT : 0) | (isOver && this.isWriteOver ? POLL.HUP : 0);
  }
  close() {
    this.listener?.close();
    for (const { link } of this.queue) link.reset();
    if (this.link) this.inbox.size ? this.link.reset() : this.link.close();
    // An attempt that is still under way is given up.
    this.state = "closed";
  }
}

/** A socket for datagrams, over the network or, for a pair or a path, inside this kernel. */
class Datagrams extends Socket {
  type = 2;
  state = "new";
  inbox = [];
  size = 0;

  received(bytes, from) {
    if (this.size + bytes.length > SOCKET_ROOM || this.isReadOver) return false;
    this.inbox.push({ bytes, from });
    this.size += bytes.length;
    this.changed();
    return true;
  }
  bind(address, isAsked = true) {
    if (this.state === "bound" && this.asked) return (this.asked = false), 0;
    if (this.state === "binding") return WAITS;
    this.failIfBroken();
    if (this.state === "bound") fail("EINVAL");
    this.state = "binding";
    this.asked = isAsked;
    this.port = this.network.datagrams(address, {
      ready: (local) => {
        Object.assign(this, { state: "bound", local });
        this.changed();
      },
      failed: (code) => {
        Object.assign(this, { state: "new", error: code });
        this.changed();
      },
      received: (bytes, from) => this.received(bytes, from),
      broken: (code) => {
        this.error = code;
        this.changed();
      },
    }, this.choices());
    for (const [name, value] of this.options) this.setOption(name, value);
    if (this.state === "binding") return WAITS;
    return this.state === "bound" ? ((this.asked = false), 0) : fail(this.takeError());
  }
  /** One that was never bound gets an address on its first use. */
  isBound() {
    if (this.state === "bound" || this.pair) return true;
    if (this.state === "new") this.failIfBroken();
    if (this.state === "new" && this.family === UNIX) return true;
    return this.state !== "binding" && this.bind(anyOf(this.family), false) !== WAITS;
  }
  connect(address) {
    if (this.connecting) {
      const { code } = this.connecting;
      if (code === undefined) return WAITS;
      this.connecting = null;
      return code ? fail(code) : 0;
    }
    if (!this.isBound()) return WAITS;
    if (this.family === UNIX) {
      this.pair = this.network.datagramAt?.(address.path) ?? fail("ECONNREFUSED");
      this.remote = address;
      return 0;
    }
    const attempt = (this.connecting = {});
    this.port.connect(address, (code, local) => {
      attempt.code = code;
      if (!code) Object.assign(this, { remote: address, local });
      this.changed();
    });
    return this.connect(address);
  }
  send(bytes, to, call) {
    // The network says later whether it took it.
    if (call.sent) return call.sent.code === undefined ? WAITS : call.sent.code ? fail(call.sent.code) : bytes.length;
    if (this.isWriteOver) fail("EPIPE");
    this.failIfBroken();
    if (!to && !this.remote && !this.pair) fail(this.family === UNIX ? "ENOTCONN" : "EDESTADDRREQ");
    if (bytes.length > 65507 && this.family !== UNIX) fail("EMSGSIZE");
    if (!this.isBound()) return WAITS;
    if (this.family === UNIX) {
      const peer = to ? this.network.datagramAt?.(to.path) ?? fail("ECONNREFUSED") : this.pair;
      if (!peer.count) fail("ECONNREFUSED");
      if (bytes.length > SOCKET_ROOM) fail("EMSGSIZE");
      if (peer.received(bytes.slice(), this.local ?? { family: UNIX, path: "" })) return bytes.length;
      peer.readers = (peer.readers ?? new Set()).add(this);
      return WAITS;
    }
    const sent = (call.sent = {});
    this.port.send(bytes.slice(), to, (code) => {
      sent.code = code;
      this.changed();
    });
    return this.send(bytes, to, call);
  }
  write(bytes, _at, call) {
    return this.send(bytes, null, call);
  }
  receive(to, isPeek) {
    const next = this.inbox[0];
    if (!next) {
      this.failIfBroken();
      return this.isReadOver || (this.pair && !this.pair.count) ? { count: 0, from: null } : WAITS;
    }
    const part = next.bytes.subarray(0, to.length);
    to.set(part);
    if (!isPeek) {
      this.inbox.shift();
      this.size -= next.bytes.length;
      for (const it of this.readers ?? []) it.changed();
      this.readers = null;
    }
    return { count: part.length, from: next.from, isCut: part.length < next.bytes.length };
  }
  read(to, _at, isPeek) {
    const got = this.receive(to, isPeek);
    return got === WAITS ? WAITS : got.count;
  }
  shutdown(how) {
    if (!this.remote && !this.pair) fail("ENOTCONN");
    if (how !== 1) this.isReadOver = true;
    if (how !== 0) this.isWriteOver = true;
    this.changed();
    return 0;
  }
  setOption(name, value) {
    this.port?.option(name, value);
  }
  get ready() {
    return (this.inbox.length || this.isReadOver ? POLL.IN : 0) | (this.error ? POLL.ERR : 0) | POLL.OUT;
  }
  close() {
    this.port?.close();
    this.pair?.changed();
    this.network?.forgetDatagrams?.(this);
  }
}

/**
 * `outside` has the program's own input and outputs: `write(number, bytes)`, and `input(push, end)` or,
 * where a read may block everything, `readNow(to)`. `cwd` is an absolute path.
 */
export function createKernel({ files, network, outside, cwd = "/", now = () => performance.now() }) {
  let memory;
  const table = [0, 1, 2].map((number) => {
    const open = new Standard(number, outside);
    open.count = 1;
    return { open, closes: false };
  });
  /** Calls that give up at some time. */
  const limited = new Set();

  // ---- What a call is given

  const at = (pointer) => Number(BigInt.asUintN(53, pointer));
  const int = (it) => Number(BigInt.asIntN(32, it));
  const long = (it) => Number(BigInt.asIntN(64, it));
  const positive = (it) => (long(it) < 0 ? fail("EINVAL") : long(it));
  const bytes = (pointer, size) => new Uint8Array(memory.buffer, at(pointer), Math.min(at(size), MOST_AT_ONCE));
  const view = (pointer, size) => new DataView(memory.buffer, at(pointer), size);
  const string = (pointer) => {
    const all = new Uint8Array(memory.buffer, at(pointer));
    const end = all.indexOf(0);
    return all.slice(0, end < 0 ? all.length : end);
  };
  const descriptor = (number) => table[int(number)] ?? fail("EBADF");
  const open = (number) => descriptor(number).open;
  const fileOf = (number) => {
    const it = open(number);
    return it instanceof File ? it : fail("EINVAL");
  };
  const socket = (number) => {
    const it = open(number);
    return it instanceof Socket ? it : fail("ENOTSOCK");
  };
  /** A path from the program's current folder, or from a descriptor's. */
  const path = (pointer, folder = BigInt(AT_CWD)) => {
    const own = string(pointer);
    if (!own.length) fail("ENOENT");
    if (own.length > 4095) fail("ENAMETOOLONG");
    let from = "";
    if (own[0] !== 47) {
      if (int(folder) === AT_CWD) from = cwd;
      else {
        const it = open(folder);
        if (!it.isFolder) fail("ENOTDIR");
        from = placeOf(it);
      }
      if (!from.endsWith("/")) from += "/";
    }
    const text = decoder.decode(own);
    // A name that isn't UTF-8 stays as bytes.
    if (globalThis.Buffer && encoder.encode(text).some((it, i) => it !== own[i])) return Buffer.concat([Buffer.from(from), own]);
    return from + text;
  };
  const placeOf = (folder) => files.folderPath?.(folder.fd) ?? folder.path;
  const vectors = (list, count) => {
    const all = view(list, 16 * at(count));
    return Array.from({ length: at(count) }, (_, i) => bytes(all.getBigUint64(16 * i, true), all.getBigUint64(16 * i + 8, true)));
  };
  const joined = (parts) => {
    const all = new Uint8Array(parts.reduce((n, it) => n + it.length, 0));
    parts.reduce((n, it) => (all.set(it, n), n + it.length), 0);
    return all;
  };
  /** Reads into several places as if they were one. */
  const scattered = (parts, read) => {
    const all = new Uint8Array(parts.reduce((n, it) => n + it.length, 0));
    const count = read(all);
    if (count === WAITS) return WAITS;
    parts.reduce((n, it) => (n < count && it.set(all.subarray(n, Math.min(count, n + it.length))), n + it.length), 0);
    return count;
  };

  const add = (open, closes = false, from = 0) => {
    let number = from;
    while (table[number]) number++;
    if (number >= MOST_DESCRIPTORS) fail("EMFILE");
    table[number] = { open, closes };
    open.count++;
    return number;
  };
  const drop = (number) => {
    const { open } = table[number];
    table[number] = undefined;
    if (--open.count === 0) {
      open.close();
      open.changed();
    }
  };

  // ---- Waiting

  /** Tries until there is an answer. `late` is what it gives when the time is up. */
  function until(done, on, limit, late, attempt) {
    const first = attempt();
    if (first !== WAITS) return first;
    if (limit <= 0) return late();
    let timer;
    const finish = (answer) => {
      for (const it of on) it.waiting.delete(again);
      limited.delete(entry);
      clearTimeout(timer);
      done(BigInt(answer));
    };
    const safely = (make) => {
      try {
        return make();
      } catch (error) {
        return answerTo(error);
      }
    };
    const again = () => {
      const answer = safely(attempt);
      if (answer !== WAITS) finish(answer);
    };
    const entry = { at: now() + limit, end: () => finish(safely(late)) };
    for (const it of on) it.waiting.add(again);
    if (limit !== Infinity) {
      limited.add(entry);
      timer = setTimeout(entry.end, Math.min(limit, 0x7fffffff));
    }
    return WAITS;
  }
  const again = () => fail("EAGAIN");
  const limitOf = (it, limit) => (it.status & O.NONBLOCK ? 0 : limit);

  /** Only a descriptor that was opened for it can read, or write. */
  const toRead = (number) => {
    const it = open(number);
    return (it.status & O.ACCESS) === O.WRONLY ? fail("EBADF") : it;
  };
  const toWrite = (number) => {
    const it = open(number);
    return (it.status & O.ACCESS) === 0 ? fail("EBADF") : it;
  };
  const reads = (done, it, attempt) => until(done, [it], limitOf(it, it.readLimit), again, attempt);
  /** A write that waits goes on until all is written, as on Linux. */
  const writes = (done, it, all, position) => {
    let written = 0;
    const call = {};
    const partly = () => (written ? written : again());
    return until(done, [it], limitOf(it, it.writeLimit), partly, () => {
      for (;;) {
        let count;
        try {
          count = it.write(all.subarray(written), position, call);
        } catch (error) {
          if (written) return written;
          throw error;
        }
        if (count === WAITS) return WAITS;
        written += count;
        if (written >= all.length || !count || it.status & O.NONBLOCK) return written;
      }
    });
  };

  // ---- The calls

  const flagsFor = (flags) => {
    const own = files.constants;
    let out = flags & O.ACCESS;
    for (const name of ["CREAT", "EXCL", "TRUNC", "APPEND", "NONBLOCK", "DIRECTORY", "NOFOLLOW"]) if ((flags & O[name]) === O[name]) out |= own[`O_${name}`] ?? 0;
    return out;
  };
  const openFile = (where, flags, mode) => {
    const kept = flags & (O.ACCESS | O.APPEND | O.NONBLOCK);
    return add(new File(files, files.openSync(where, flagsFor(flags), mode), where, kept), !!(flags & O.CLOEXEC));
  };
  const statAt = (folder, pointer, flags) => {
    if (flags & AT_EMPTY_PATH && !string(pointer).length) return open(folder).stat();
    return files[flags & AT_NOFOLLOW ? "lstatSync" : "statSync"](path(pointer, folder), { bigint: true });
  };
  const putAddress = (address, to, sizeAt) => {
    if (!to || !sizeAt) return;
    const all = encodeAddress(address), size = view(sizeAt, 4);
    bytes(to, BigInt(Math.min(size.getUint32(0, true), all.length))).set(all.subarray(0, size.getUint32(0, true)));
    size.setUint32(0, all.length, true);
  };
  const addressAt = (from, size, family) => {
    const address = decodeAddress(bytes(from, size).slice());
    if (address.family !== family) fail("EAFNOSUPPORT");
    if (family === UNIX && address.path && address.path[0] !== "\0" && address.path[0] !== "/") address.path = `${cwd.replace(/\/$/, "")}/${address.path}`;
    return address;
  };
  const makeSocket = (family, type) => {
    const kind = type & 15;
    if (![UNIX, IPV4, IPV6].includes(family) || !network) fail("EAFNOSUPPORT");
    if (kind !== 1 && kind !== 2) fail("EPROTONOSUPPORT");
    const it = kind === 1 ? new Stream(network, family) : new Datagrams(network, family);
    if (type & O.NONBLOCK) it.status |= O.NONBLOCK;
    return it;
  };
  const pipe = (to, flags) => {
    const channel = new Channel(PIPE_ROOM), ends = [true, false].map((it) => new PipeEnd(channel, it));
    ends.forEach((it, i) => {
      it.other = ends[1 - i];
      it.status |= flags & O.NONBLOCK;
    });
    const numbers = ends.map((it) => add(it, !!(flags & O.CLOEXEC)));
    numbers.forEach((it, i) => view(to, 8).setInt32(4 * i, it, true));
    return 0;
  };
  const accept = (done, number, address, size, flags) => {
    const it = socket(number);
    if (!(it instanceof Stream)) fail("EOPNOTSUPP");
    return reads(done, it, () => {
      const stream = it.accept();
      if (stream === WAITS) return WAITS;
      stream.status |= flags & O.NONBLOCK;
      putAddress(stream.remote, address, size);
      return add(stream, !!(flags & O.CLOEXEC));
    });
  };
  const poll = (done, list, count, limit) => {
    const all = view(list, 8 * count);
    const entries = Array.from({ length: count }, (_, i) => ({ number: all.getInt32(8 * i, true), wants: all.getUint16(8 * i + 4, true), at: 8 * i + 6 }));
    const opens = entries.flatMap(({ number }) => table[number]?.open ?? []);
    return until(done, opens, limit, () => 0, () => {
      let found = 0;
      for (const { number, wants, at } of entries) {
        const it = table[number]?.open;
        const ready = number < 0 ? 0 : it ? it.ready & (wants | POLL.ERR | POLL.HUP) : POLL.NVAL;
        view(list, 8 * count).setUint16(at, ready, true);
        if (ready) found++;
      }
      return found || WAITS;
    });
  };
  const receive = (done, number, to, size, flags, address, sizeAt) =>
    receiveInto(done, number, (read) => read(bytes(to, size)), flags, address, sizeAt);
  const receiveInto = (done, number, into, flags, address, sizeAt, onCut = null) => {
    const it = socket(number), isPeek = !!(flags & 2);
    const attempt = () => into((target) => {
      if (it instanceof Stream) return it.read(target, null, isPeek);
      const got = it.receive(target, isPeek);
      if (got === WAITS) return WAITS;
      if (got.from) putAddress(got.from, address, sizeAt);
      if (got.isCut) onCut?.();
      return got.count;
    });
    return flags & 0x40 ? until(done, [it], 0, again, attempt) : reads(done, it, attempt);
  };
  const send = (done, it, all, flags, to) => {
    if (it instanceof Stream || !to) return writes(done, it, all, null);
    const call = {};
    return until(done, [it], flags & 0x40 ? 0 : limitOf(it, it.writeLimit), again, () => it.send(all, to, call));
  };
  const rename = (from, to, flags) => {
    if (flags & ~1) fail("EINVAL");
    if (flags & 1) {
      // Linking fails if there is something there already, so nothing can come between.
      if (!files.lstatSync(from).isDirectory()) {
        files.linkSync(from, to);
        files.unlinkSync(from);
        return 0;
      }
      if (files.lstatSync(to, { throwIfNoEntry: false })) fail("EEXIST");
    }
    files.renameSync(from, to);
    return 0;
  };
  const readLink = (where, to, size) => {
    const all = encoder.encode(files.readlinkSync(where)).subarray(0, at(size));
    bytes(to, size).set(all);
    return all.length;
  };
  const setTimes = (folder, pointer, times, flags) => {
    const ns = [0, 1].map((i) => {
      const own = times ? view(times + BigInt(16 * i), 16) : null, part = own ? own.getBigInt64(8, true) : 0x3fffffffn;
      return part === 0x3ffffffen ? null : part === 0x3fffffffn ? BigInt(Date.now()) * 1000000n : own.getBigInt64(0, true) * 1000000000n + part;
    });
    const old = pointer ? statAt(folder, pointer, flags) : open(folder).stat();
    const [accessed, changed] = [ns[0] ?? old.atimeNs, ns[1] ?? old.mtimeNs].map((it) => Number(it) / 1e9);
    if (!pointer) files.futimesSync(fileOf(folder).fd, accessed, changed);
    else files[flags & AT_NOFOLLOW ? "lutimesSync" : "utimesSync"](path(pointer, folder), accessed, changed);
    return 0;
  };
  const listFolder = (number, to, size) => {
    const it = open(number);
    if (!it.isFolder) fail("ENOTDIR");
    it.entries ??= [".", "..", ...files.readdirSync(placeOf(it), globalThis.Buffer ? { encoding: "buffer" } : undefined)];
    const target = view(to, at(size));
    let end = 0;
    while (it.position < it.entries.length) {
      const own = it.entries[it.position], name = typeof own === "string" ? encoder.encode(own) : own;
      const length = (19 + name.length + 8) & ~7;
      if (end + length > target.byteLength) break;
      const where = typeof own === "string" ? `${placeOf(it)}/${own}` : Buffer.concat([Buffer.from(`${placeOf(it)}/`), own]);
      const state = files.lstatSync(where, { bigint: true, throwIfNoEntry: false });
      it.position++;
      target.setBigUint64(end, state?.ino ?? 0n, true);
      target.setBigInt64(end + 8, BigInt(it.position), true);
      target.setUint16(end + 16, length, true);
      target.setUint8(end + 18, state ? entryType(state.mode) : 0);
      for (let i = 0; i < length - 19; i++) target.setUint8(end + 19 + i, name[i] ?? 0);
      end += length;
    }
    if (!end && it.position < it.entries.length) fail("EINVAL");
    return end;
  };
  const remove = (where, flags) => (files[flags & AT_REMOVEDIR ? "rmdirSync" : "unlinkSync"](where), 0);
  const giveTo = (to, from, count, readAt, writeAt) => {
    // From one descriptor to another, in one step for each piece.
    const room = new Uint8Array(Math.min(at(count), 1 << 16));
    const offset = (pointer) => (pointer ? long(view(pointer, 8).getBigInt64(0, true)) : null);
    let total = 0;
    while (total < at(count)) {
      const start = offset(readAt), part = room.subarray(0, at(count) - total);
      const got = open(from).read(part, start === null ? null : start + total);
      if (got === WAITS) return total || again();
      if (!got) break;
      const goal = offset(writeAt), put = open(to).write(part.subarray(0, got), goal === null ? null : goal + total);
      if (put === WAITS) return total || again();
      total += put;
      if (put < got) break;
    }
    for (const pointer of [readAt, writeAt]) if (pointer) view(pointer, 8).setBigInt64(0, BigInt(offset(pointer) + total), true);
    return total;
  };
  const limitAt = (value) => {
    const own = new DataView(value.buffer), ms = Number(own.getBigInt64(0, true)) * 1000 + Number(own.getBigInt64(8, true)) / 1000;
    return ms || Infinity;
  };
  const DEFAULTS = {
    keepidle: 7200, keepintvl: 75, keepcnt: 9, ip_ttl: 64, ipv6_unicast_hops: 64, ip_multicast_ttl: 1, ip_multicast_loop: 1, ipv6_multicast_hops: 1, ipv6_multicast_loop: 1, rcvbuf: SOCKET_ROOM, sndbuf: SOCKET_ROOM,
  };

  const calls = {
    read: (done, number, to, size) => {
      const it = toRead(number);
      return reads(done, it, () => it.read(bytes(to, size)));
    },
    readv: (done, number, list, count) => {
      const it = toRead(number);
      return reads(done, it, () => scattered(vectors(list, count), (all) => it.read(all)));
    },
    pread64: (_, number, to, size, position) => toRead(number).read(bytes(to, size), positive(position)),
    preadv: (_, number, list, count, position) => scattered(vectors(list, count), (all) => toRead(number).read(all, positive(position))),
    preadv2: (done, number, list, count, position, _high, flags) => {
      if (int(flags)) fail("EOPNOTSUPP");
      return position === -1n ? calls.readv(done, number, list, count) : calls.preadv(done, number, list, count, position);
    },
    write: (done, number, from, size) => {
      const it = toWrite(number);
      return writes(done, it, bytes(from, size).slice(), null);
    },
    writev: (done, number, list, count) => writes(done, toWrite(number), joined(vectors(list, count)), null),
    pwrite64: (_, number, from, size, position) => toWrite(number).write(bytes(from, size).slice(), positive(position)),
    pwritev: (_, number, list, count, position) => toWrite(number).write(joined(vectors(list, count)), positive(position)),
    pwritev2: (done, number, list, count, position, _high, flags) => {
      const DSYNC = 2, SYNC = 4, APPEND = 16, it = toWrite(number), what = int(flags);
      if (what & ~(DSYNC | SYNC | APPEND)) fail("EOPNOTSUPP");
      const old = it.status, all = joined(vectors(list, count));
      if (what & APPEND) it.status |= O.APPEND;
      try {
        const written = position === -1n ? writes(done, it, all, null) : it.write(all, positive(position));
        if (what & (DSYNC | SYNC) && it instanceof File) files.fsyncSync(it.fd);
        return written;
      } finally {
        it.status = old;
      }
    },
    lseek: (_, number, offset, from) => open(number).seek(long(offset), int(from)),
    open: (_, where, flags, mode) => openFile(path(where), int(flags), int(mode)),
    openat: (_, folder, where, flags, mode) => openFile(path(where, folder), int(flags), int(mode)),
    close: (_, number) => (descriptor(number), drop(int(number)), 0),
    dup: (_, number) => add(open(number)),
    dup2: (_, from, to) => calls.dup3(_, from, to, 0n, true),
    dup3: (_, from, to, flags, mayBeSame = false) => {
      const it = open(from), number = int(to);
      if (from === to) return mayBeSame ? number : fail("EINVAL");
      if (number < 0 || number >= MOST_DESCRIPTORS) fail("EBADF");
      it.count++;
      if (table[number]) drop(number);
      table[number] = { open: it, closes: !!(int(flags) & O.CLOEXEC) };
      return number;
    },
    fcntl_dupfd: (_, number, _what, from) => add(open(number), false, int(from)),
    fcntl_dupfd_cloexec: (_, number, _what, from) => add(open(number), true, int(from)),
    fcntl_getfd: (_, number) => (descriptor(number).closes ? 1 : 0),
    fcntl_setfd: (_, number, _what, flags) => ((descriptor(number).closes = !!(int(flags) & 1)), 0),
    fcntl_getfl: (_, number) => open(number).status,
    fcntl_setfl: (_, number, _what, flags) => {
      const it = open(number), changing = O.APPEND | O.NONBLOCK;
      it.status = (it.status & ~changing) | (int(flags) & changing);
      return 0;
    },
    ioctl_fionbio: (_, number, _what, value) => {
      const it = open(number);
      it.status = view(value, 4).getInt32(0, true) ? it.status | O.NONBLOCK : it.status & ~O.NONBLOCK;
      return 0;
    },
    ioctl_tcgets: (_, number) => (open(number) instanceof Standard && outside.isTerminal?.(open(number).number) ? 0 : fail("ENOTTY")),
    pipe: (_, to) => pipe(to, 0),
    pipe2: (_, to, flags) => pipe(to, int(flags)),

    stat: (_, where, to) => (putStat(view(to, 144), statAt(BigInt(AT_CWD), where, 0)), 0),
    lstat: (_, where, to) => (putStat(view(to, 144), statAt(BigInt(AT_CWD), where, AT_NOFOLLOW)), 0),
    fstat: (_, number, to) => (putStat(view(to, 144), open(number).stat()), 0),
    newfstatat: (_, folder, where, to, flags) => (putStat(view(to, 144), statAt(folder, where, int(flags))), 0),
    statx: (_, folder, where, flags, _mask, to) => (putStatx(view(to, 256), statAt(folder, where, int(flags))), 0),
    access: (_, where, mode) => (files.accessSync(path(where), int(mode)), 0),
    faccessat: (_, folder, where, mode) => (files.accessSync(path(where, folder), int(mode)), 0),
    faccessat2: (_, folder, where, mode) => (files.accessSync(path(where, folder), int(mode)), 0),
    fsync: (_, number) => (files.fsyncSync(fileOf(number).fd), 0),
    fdatasync: (_, number) => (files.fdatasyncSync(fileOf(number).fd), 0),
    ftruncate: (_, number, size) => {
      const it = fileOf(number);
      if (!(it.status & O.ACCESS) || long(size) < 0) fail("EINVAL");
      files.ftruncateSync(it.fd, long(size));
      return 0;
    },
    truncate: (_, where, size) => (files.truncateSync(path(where), long(size)), 0),
    getdents64: (_, number, to, size) => listFolder(number, to, size),
    mkdir: (_, where, mode) => (files.mkdirSync(path(where), int(mode)), 0),
    mkdirat: (_, folder, where, mode) => (files.mkdirSync(path(where, folder), int(mode)), 0),
    unlink: (_, where) => remove(path(where), 0),
    rmdir: (_, where) => remove(path(where), AT_REMOVEDIR),
    unlinkat: (_, folder, where, flags) => remove(path(where, folder), int(flags)),
    rename: (_, from, to) => rename(path(from), path(to), 0),
    renameat: (_, a, from, b, to) => rename(path(from, a), path(to, b), 0),
    renameat2: (_, a, from, b, to, flags) => rename(path(from, a), path(to, b), int(flags)),
    link: (_, from, to) => (files.linkSync(path(from), path(to)), 0),
    linkat: (_, a, from, b, to, flags) => {
      const source = path(from, a);
      files.linkSync(int(flags) & AT_FOLLOW ? files.realpathSync(source) : source, path(to, b));
      return 0;
    },
    symlink: (_, target, where) => (files.symlinkSync(decoder.decode(string(target)), path(where)), 0),
    symlinkat: (_, target, folder, where) => (files.symlinkSync(decoder.decode(string(target)), path(where, folder)), 0),
    readlink: (_, where, to, size) => readLink(path(where), to, size),
    readlinkat: (_, folder, where, to, size) => readLink(path(where, folder), to, size),
    chmod: (_, where, mode) => (files.chmodSync(path(where), int(mode)), 0),
    fchmod: (_, number, mode) => (files.fchmodSync(fileOf(number).fd, int(mode)), 0),
    fchmodat: (_, folder, where, mode) => (files.chmodSync(path(where, folder), int(mode)), 0),
    chown: (_, where, user, group) => (files.chownSync(path(where), int(user), int(group)), 0),
    lchown: (_, where, user, group) => (files.lchownSync(path(where), int(user), int(group)), 0),
    fchown: (_, number, user, group) => (files.fchownSync(fileOf(number).fd, int(user), int(group)), 0),
    utimensat: (_, folder, where, times, flags) => setTimes(folder, where, times, int(flags)),
    sendfile: (_, to, from, position, count) => giveTo(to, from, count, position, 0n),
    copy_file_range: (_, from, readAt, to, writeAt, count) => giveTo(to, from, count, readAt, writeAt),
    chdir: (_, where) => {
      const next = path(where);
      if (!files.statSync(next).isDirectory()) fail("ENOTDIR");
      cwd = files.realpathSync(next);
      return 0;
    },
    getcwd: (_, to, size) => {
      const all = encoder.encode(`${cwd}\0`);
      if (all.length > at(size)) fail("ERANGE");
      bytes(to, size).set(all);
      return all.length;
    },
    getuid: () => files.userId?.() ?? 0,

    socket: (_, family, type) => add(makeSocket(int(family), int(type)), !!(int(type) & O.CLOEXEC)),
    socketpair: (_, family, type, _protocol, to) => {
      if (int(family) !== UNIX) fail("EOPNOTSUPP");
      const both = [0, 1].map(() => makeSocket(UNIX, int(type)));
      if (both[0] instanceof Stream) {
        const own = { family: UNIX, path: "" };
        joinLinks(both.map((it) => it.events()), true).forEach((link, i) => Object.assign(both[i], { link, state: "open", local: own, remote: own }));
      } else both.forEach((it, i) => (it.pair = both[1 - i]));
      both.forEach((it, i) => view(to, 8).setInt32(4 * i, add(it, !!(int(type) & O.CLOEXEC)), true));
      return 0;
    },
    bind: (done, number, address, size) => {
      const it = socket(number), where = addressAt(address, size, it.family);
      if (it instanceof Datagrams && it.family === UNIX) {
        if (it.local) fail("EINVAL");
        (network.nameDatagrams ?? (() => fail("EOPNOTSUPP")))(where.path, it);
        it.local = where;
        return 0;
      }
      return until(done, [it], Infinity, again, () => it.bind(where));
    },
    listen: (done, number, backlog) => {
      const it = socket(number);
      if (!(it instanceof Stream)) fail("EOPNOTSUPP");
      return until(done, [it], Infinity, again, () => it.listen(Number(BigInt.asUintN(32, backlog))));
    },
    accept: (done, number, address, size) => accept(done, number, address, size, 0),
    accept4: (done, number, address, size, flags) => accept(done, number, address, size, int(flags)),
    accept4_no_address: (done, number, _a, _b, flags) => accept(done, number, 0n, 0n, int(flags)),
    connect: (done, number, address, size) => {
      const it = socket(number);
      if (!size) fail("EINVAL");
      const to = addressAt(address, size, it.family);
      if (it.state === "connecting" && it.status & O.NONBLOCK) fail("EALREADY");
      const isDatagrams = it instanceof Datagrams;
      return until(done, [it], isDatagrams ? Infinity : limitOf(it, it.writeLimit), () => fail("EINPROGRESS"), () => it.connect(to));
    },
    shutdown: (_, number, how) => socket(number).shutdown(int(how)),
    getsockname: (_, number, to, size) => {
      const it = socket(number);
      putAddress(it.local ?? (it.family === UNIX ? { family: UNIX, path: "" } : anyOf(it.family)), to, size);
      return 0;
    },
    getpeername: (_, number, to, size) => {
      const it = socket(number);
      if (!it.remote && !it.pair) fail("ENOTCONN");
      putAddress(it.remote ?? { family: UNIX, path: "" }, to, size);
      return 0;
    },
    sendto: (done, number, from, size, flags, address, addressSize) => {
      const it = socket(number);
      return send(done, it, bytes(from, size).slice(), int(flags), address ? addressAt(address, addressSize, it.family) : null);
    },
    recvfrom: (done, number, to, size, flags, address, sizeAt) => receive(done, number, to, size, int(flags), address, sizeAt),
    recvfrom_no_address: (done, number, to, size, flags) => receive(done, number, to, size, int(flags), 0n, 0n),
    // Descriptors and the rest that can come along with a message aren't supported.
    sendmsg: (done, number, header, flags) => {
      const own = view(header, 56), it = socket(number), size = own.getUint32(8, true), name = own.getBigUint64(0, true);
      if (own.getBigUint64(40, true)) fail("EOPNOTSUPP");
      return send(done, it, joined(vectors(own.getBigUint64(16, true), own.getBigUint64(24, true))), int(flags), name && size ? addressAt(name, BigInt(size), it.family) : null);
    },
    recvmsg: (done, number, header, flags) => {
      const own = view(header, 56), parts = vectors(own.getBigUint64(16, true), own.getBigUint64(24, true));
      own.setBigUint64(40, 0n, true);
      own.setInt32(48, 0, true);
      return receiveInto(done, number, (read) => scattered(parts, read), int(flags), own.getBigUint64(0, true), header + 8n, () => view(header, 56).setInt32(48, 0x20, true));
    },
    poll: (done, list, count, limit) => poll(done, list, int(count), int(limit) < 0 ? Infinity : int(limit)),
    ppoll: (done, list, count, time) => {
      const own = time ? view(time, 16) : null;
      return poll(done, list, int(count), own ? Number(own.getBigInt64(0, true)) * 1000 + Number(own.getBigInt64(8, true)) / 1e6 : Infinity);
    },
  };

  /** Options that have a call each, such as `setsockopt_nodelay`. */
  const option = (name, args) => {
    const [number, , , value, size] = args, it = socket(number), own = name.slice(11);
    if (name.startsWith("setsockopt_")) {
      const given = bytes(value, size).slice();
      if (own === "rcvtimeo") it.readLimit = limitAt(given);
      if (own === "sndtimeo") it.writeLimit = limitAt(given);
      if (/ttl$|hops$/.test(own) && (new DataView(given.buffer).getInt32(0, true) > 255 || given[0] === 0 && !/multicast/.test(own))) fail("EINVAL");
      if (/^(reuse|keepalive|broadcast|nodelay|quickack)|_loop$|v6only$/.test(own)) given.set([given.some((it) => it) ? 1 : 0, 0, 0, 0].slice(0, given.length));
      // Linux doubles these, for its own needs.
      if (/^(snd|rcv)buf$/.test(own)) {
        const word = new DataView(given.buffer);
        word.setInt32(0, Math.max(own === "sndbuf" ? 4608 : 2304, 2 * Math.min(word.getInt32(0, true), 212992)), true);
      }
      it.setOption(own, given);
      it.options.set(own, given);
      return 0;
    }
    const sizeAt = view(size, 4), room = sizeAt.getUint32(0, true);
    const word = own === "error" ? ERRORS[it.takeError()] ?? 0 : own === "type" ? it.type : DEFAULTS[own] ?? 0;
    let out = new Uint8Array(new Int32Array([word]).buffer);
    if (own !== "error" && own !== "type") out = it.options.get(own) ?? (/timeo$/.test(own) ? new Uint8Array(16) : /linger/.test(own) ? new Uint8Array(8) : out);
    bytes(value, BigInt(Math.min(room, out.length))).set(out.subarray(0, room));
    sizeAt.setUint32(0, Math.min(room, out.length), true);
    return 0;
  };

  return {
    attach(its) {
      memory = its;
    },
    has: (name) => name in calls || /^[gs]etsockopt_/.test(name),
    /** Gives the answer, or `WAITS` if it goes to `done` later. */
    call(name, args, done) {
      try {
        const answer = calls[name] ? calls[name](done, ...args) : option(name, args);
        return answer === WAITS ? WAITS : BigInt(answer);
      } catch (error) {
        return BigInt(answerTo(error));
      }
    },
    /** Ends what has waited too long. This is for a host that has no time to let its timers run. */
    tick() {
      for (const it of [...limited]) if (it.at <= now()) it.end();
    },
    /** When the next `tick` has something to do. */
    get next() {
      return Math.min(Infinity, ...[...limited].map((it) => it.at));
    },
    /** Whether the outputs are still where the program found them. */
    get hasOwnOutputs() {
      return [1, 2].every((it) => table[it]?.open instanceof Standard && table[it].open.number === it);
    },
    /** Closes everything, as when a program ends. */
    close() {
      table.forEach((it, number) => it && drop(number));
    },
  };
}

/**
 * Two ends of a connection inside this program. Each gives what it is sent to the other's events. On a
 * Unix socket, one end knows at once that the other is gone, and on TCP it only hears when it sends.
 */
export function joinLinks(events, isUnix = false) {
  const links = events.map((_, i) => ({
    events: events[i], held: [], queued: 0, isOver: false,
    /** An end that nobody has yet keeps what comes until then. */
    start(own) {
      this.events = own;
      for (const it of this.held.splice(0)) it();
    },
    get isGone() {
      return isUnix && links[1 - i].isOver;
    },
    tell(act) {
      if (this.events) act();
      else this.held.push(act);
    },
    send(bytes) {
      const other = links[1 - i];
      if (other.isOver) return this.tell(() => this.events.broken("ECONNRESET"));
      this.queued += bytes.length;
      other.unread = (other.unread ?? 0) + bytes.length;
      other.tell(() => other.events.received(bytes));
    },
    /** The program has read some, so the other end has room again. */
    taken() {
      const other = links[1 - i];
      if (!other.queued) return;
      other.queued = 0;
      other.tell(() => other.events.drained());
    },
    end() {
      const other = links[1 - i];
      if (!other.isOver) other.tell(() => other.events.ended());
    },
    close() {
      this.end();
      this.isOver = true;
    },
    reset() {
      const other = links[1 - i];
      this.isOver = true;
      if (!other.isOver) other.tell(() => other.events.broken("ECONNRESET"));
    },
    pause() {},
    resume() {},
    option() {},
  }));
  return links;
}
