// Linux's numbers, and how it lays out what it gives a program.

export const ERRORS = {
  EPERM: 1, ENOENT: 2, EIO: 5, ENXIO: 6, EBADF: 9, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EFAULT: 14, EBUSY: 16, EEXIST: 17,
  EXDEV: 18, ENODEV: 19, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENFILE: 23, EMFILE: 24, ENOTTY: 25, ETXTBSY: 26, EFBIG: 27,
  ENOSPC: 28, ESPIPE: 29, EROFS: 30, EMLINK: 31, EPIPE: 32, ERANGE: 34, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39,
  ELOOP: 40, ENOTSOCK: 88, EDESTADDRREQ: 89, EMSGSIZE: 90, EPROTOTYPE: 91, ENOPROTOOPT: 92, EPROTONOSUPPORT: 93,
  EOPNOTSUPP: 95, ENOTSUP: 95, EAFNOSUPPORT: 97, EADDRINUSE: 98, EADDRNOTAVAIL: 99, ENETUNREACH: 101, ECONNABORTED: 103,
  ECONNRESET: 104, ENOBUFS: 105, EISCONN: 106, ENOTCONN: 107, ETIMEDOUT: 110, ECONNREFUSED: 111, EHOSTUNREACH: 113,
  EALREADY: 114, EINPROGRESS: 115,
};

/** An error by its name in Linux, as `node:fs` throws them too. */
export class SystemError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
export const fail = (code) => {
  throw new SystemError(code);
};

export const O = {
  WRONLY: 1, RDWR: 2, ACCESS: 3, CREAT: 0o100, EXCL: 0o200, TRUNC: 0o1000, APPEND: 0o2000, NONBLOCK: 0o4000,
  DIRECTORY: 0o200000, NOFOLLOW: 0o400000, CLOEXEC: 0o2000000,
};
export const POLL = { IN: 1, OUT: 4, ERR: 8, HUP: 16, NVAL: 32, RDHUP: 0x2000 };
export const UNIX = 1, IPV4 = 2, IPV6 = 10;

const encoder = new TextEncoder(), decoder = new TextDecoder();

// ---- Files

/** Fills a `struct stat` from what `node:fs` gives with `bigint: true`. */
export function putStat(to, s) {
  const longs = { 0: s.dev, 8: s.ino, 16: s.nlink, 40: s.rdev, 48: s.size, 56: s.blksize, 64: s.blocks };
  for (const [at, value] of Object.entries(longs)) to.setBigUint64(Number(at), BigInt.asUintN(64, value), true);
  [s.mode, s.uid, s.gid].forEach((it, i) => to.setUint32(24 + 4 * i, Number(it), true));
  [s.atimeNs, s.mtimeNs, s.ctimeNs].forEach((it, i) => putTime(to, 72 + 16 * i, it));
}
/** A time from nanoseconds, which may be before 1970. */
export function putTime(to, at, ns) {
  const part = BigInt.asIntN(64, ((ns % 1000000000n) + 1000000000n) % 1000000000n);
  to.setBigInt64(at, (ns - part) / 1000000000n, true);
  to.setBigInt64(at + 8, part, true);
}
export function putStatx(to, s) {
  const major = (dev) => Number(((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n)), minor = (dev) => Number((dev & 0xffn) | ((dev >> 12n) & 0xffffff00n));
  const words = { 0: 0xfff, 4: s.blksize, 16: s.nlink, 20: s.uid, 24: s.gid, 128: major(s.rdev), 132: minor(s.rdev), 136: major(s.dev), 140: minor(s.dev) };
  for (const [at, value] of Object.entries(words)) to.setUint32(Number(at), Number(value), true);
  to.setUint16(28, Number(s.mode), true);
  for (const [at, value] of [[32, s.ino], [40, s.size], [48, s.blocks]]) to.setBigUint64(at, value, true);
  for (const [at, ns] of [[64, s.atimeNs], [80, s.birthtimeNs], [96, s.ctimeNs], [112, s.mtimeNs]]) putTime(to, at, ns);
}

/** A directory entry's type from its file's mode. */
export const entryType = (mode) => (Number(mode) >> 12) & 15;

// ---- Addresses

/** An IPv6 address's bytes from its text. */
function bytesOf6(text) {
  const [head, tail] = text.split("%")[0].split("::");
  const words = (part) => (part ? part.split(":") : []).flatMap((it) => {
    if (!it.includes(".")) return [parseInt(it, 16)];
    const [a, b, c, d] = it.split(".").map(Number);
    return [(a << 8) | b, (c << 8) | d];
  });
  const first = words(head), last = words(tail);
  return [...first, ...Array(8 - first.length - last.length).fill(0), ...last].flatMap((it) => [it >> 8, it & 255]);
}
export const textOf6 = (bytes) => Array.from({ length: 8 }, (_, i) => ((bytes[2 * i] << 8) | bytes[2 * i + 1]).toString(16)).join(":");

/** An address is `{ family, host, port }`, or `{ family, path }`. Its text for a `Map`, whichever way it was written. */
export const nameOf = (address) =>
  address.family === UNIX ? address.path : `${address.family === IPV6 ? textOf6(bytesOf6(address.host)) : address.host} ${address.port}`;
export const isAny = ({ family, host }) => (family === IPV6 ? bytesOf6(host).every((it) => !it) : host === "0.0.0.0");
export const anyOf = (family, port = 0) => ({ family, host: family === IPV6 ? "::" : "0.0.0.0", port });

export function encodeAddress(address) {
  const { family } = address;
  if (family === UNIX) {
    const path = encoder.encode(address.path ?? "");
    // A name in the file system ends with a zero, and an abstract one starts with it.
    return new Uint8Array([UNIX, 0, ...path, ...(path.length && path[0] ? [0] : [])]);
  }
  const out = new Uint8Array(family === IPV6 ? 28 : 16);
  out.set([family, 0, address.port >> 8, address.port & 255]);
  if (family === IPV6) out.set(bytesOf6(address.host), 8);
  else out.set(address.host.split(".").map(Number), 4);
  return out;
}
export function decodeAddress(bytes) {
  const family = bytes[0] | (bytes[1] << 8);
  if (family === UNIX) {
    const path = bytes.subarray(2), end = path[0] ? path.indexOf(0) : -1;
    return { family, path: decoder.decode(end < 0 ? path : path.subarray(0, end)) };
  }
  if (bytes.length < (family === IPV6 ? 28 : 16)) fail("EINVAL");
  const port = (bytes[2] << 8) | bytes[3];
  if (family === IPV4) return { family, host: [...bytes.subarray(4, 8)].join("."), port };
  if (family === IPV6) return { family, host: textOf6(bytes.subarray(8, 24)), port };
  return fail("EAFNOSUPPORT");
}
