// Files in memory, with the part of `node:fs` that the kernel uses. A page can fill them before a program
// runs, and read them after.

import { fail } from "./linux.js";

const constants = {
  O_CREAT: 0o100, O_EXCL: 0o200, O_TRUNC: 0o1000, O_APPEND: 0o2000, O_NONBLOCK: 0o4000, O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000,
};
const FILE = 0o100000, FOLDER = 0o040000, LINK = 0o120000, KIND = 0o170000;
const encoder = new TextEncoder(), decoder = new TextDecoder();

/** `initial` has what each path holds, as text or bytes. Folders are made as needed. */
export function memoryFiles(initial = {}) {
  let numbers = 1n;
  const now = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n;
  const make = (kind, mode) => {
    const time = now();
    return {
      ino: numbers++, mode: kind | (mode & 0o7777), links: kind === FOLDER ? 2 : 1, atime: time, mtime: time, ctime: time, birth: time,
      ...(kind === FOLDER ? { entries: new Map() } : kind === LINK ? { target: "" } : { bytes: new Uint8Array(0), size: 0 }),
    };
  };
  const root = make(FOLDER, 0o755), open = [];
  const isFolder = (it) => (it.mode & KIND) === FOLDER;

  /** Finds the folder that a path's last name is in, and what has that name, if anything. */
  function find(path, follow = true, depth = 0) {
    if (depth > 40) fail("ELOOP");
    const names = path.split("/").filter((it) => it && it !== ".");
    const above = [];
    let at = root;
    for (let i = 0; i < names.length; i++) {
      const name = names[i], isLast = i === names.length - 1;
      if (!isFolder(at)) fail("ENOTDIR");
      if (name === "..") {
        at = above.pop()?.folder ?? root;
        if (isLast) return { folder: above.at(-1)?.folder ?? root, name: "..", node: at };
        continue;
      }
      if (name.length > 255) fail("ENAMETOOLONG");
      const node = at.entries.get(name);
      if (node && (node.mode & KIND) === LINK && (!isLast || follow || path.endsWith("/"))) {
        const here = `/${above.map((it) => it.name).join("/")}`;
        const target = node.target.startsWith("/") ? node.target : `${here}/${node.target}`;
        return find([target, ...names.slice(i + 1)].join("/") + (path.endsWith("/") ? "/" : ""), follow, depth + 1);
      }
      if (isLast) {
        if (node && path.endsWith("/") && !isFolder(node)) fail("ENOTDIR");
        return { folder: at, name, node, path: `/${[...above.map((it) => it.name), name].join("/")}` };
      }
      if (!node) fail("ENOENT");
      above.push({ folder: at, name });
      at = node;
    }
    return { folder: root, name: "", node: root, path: "/" };
  }
  const existing = (path, follow = true) => find(path, follow).node ?? fail("ENOENT");
  const touch = (node) => (node.mtime = node.ctime = now());
  const add = (path, node) => {
    const { folder, name, node: old } = find(path, false);
    if (old) fail("EEXIST");
    folder.entries.set(name, node);
    if (isFolder(node)) folder.links++;
    touch(folder);
  };
  const resize = (node, size) => {
    if (size > 2 ** 31) fail("EFBIG");
    if (size > node.bytes.length) {
      const larger = new Uint8Array(Math.max(size, 2 * node.bytes.length));
      larger.set(node.bytes.subarray(0, node.size));
      node.bytes = larger;
    }
    // What a file loses is zeros if it grows again.
    if (size < node.size) node.bytes.fill(0, size, node.size);
    node.size = size;
  };
  const opened = (fd) => open[fd] ?? fail("EBADF");
  const statOf = (it) => ({
    dev: 1n, ino: it.ino, nlink: BigInt(it.links), mode: BigInt(it.mode), uid: 0n, gid: 0n, rdev: 0n,
    size: BigInt(it.size ?? (it.target === undefined ? 4096 : encoder.encode(it.target).length)), blksize: 4096n, blocks: BigInt(Math.ceil((it.size ?? 0) / 512)),
    atimeNs: it.atime, mtimeNs: it.mtime, ctimeNs: it.ctime, birthtimeNs: it.birth, isDirectory: () => isFolder(it),
  });
  const setTimes = (it, atime, mtime) => {
    const ns = (seconds) => BigInt(Math.round(seconds * 1e6)) * 1000n;
    Object.assign(it, { atime: ns(atime), mtime: ns(mtime), ctime: now() });
  };
  const setMode = (it, mode) => {
    it.mode = (it.mode & KIND) | (mode & 0o7777);
    it.ctime = now();
  };

  const fs = {
    constants,
    openSync(path, flags, mode = 0o666) {
      const { O_CREAT, O_EXCL, O_TRUNC, O_DIRECTORY, O_NOFOLLOW } = constants, writes = flags & 3;
      const found = find(path, !(flags & O_NOFOLLOW) && !(flags & O_EXCL && flags & O_CREAT));
      let { node } = found;
      if (node && flags & O_CREAT && flags & O_EXCL) fail("EEXIST");
      if (!node) {
        if (!(flags & O_CREAT)) fail("ENOENT");
        if (path.endsWith("/")) fail("EISDIR");
        node = make(FILE, mode & ~0o022);
        found.folder.entries.set(found.name, node);
        touch(found.folder);
      } else if ((node.mode & KIND) === LINK) fail("ELOOP");
      if (isFolder(node) && (writes || flags & O_CREAT)) fail("EISDIR");
      if (!isFolder(node) && flags & O_DIRECTORY) fail("ENOTDIR");
      if (flags & O_TRUNC && writes && node.size) {
        resize(node, 0);
        touch(node);
      }
      let fd = 0;
      while (open[fd]) fd++;
      open[fd] = { node, flags };
      return fd;
    },
    closeSync(fd) {
      opened(fd);
      open[fd] = undefined;
    },
    readSync(fd, to, offset, length, position) {
      const { node } = opened(fd);
      if (isFolder(node)) fail("EISDIR");
      const part = node.bytes.subarray(Math.min(position, node.size), Math.min(position + length, node.size));
      to.set(part, offset);
      return part.length;
    },
    writeSync(fd, from, offset, length, position) {
      const { node } = opened(fd), start = position ?? node.size;
      if (length && start + length > node.size) resize(node, start + length);
      node.bytes.set(from.subarray(offset, offset + length), start);
      if (length) touch(node);
      return length;
    },
    ftruncateSync(fd, size) {
      const { node } = opened(fd);
      resize(node, size);
      touch(node);
    },
    truncateSync(path, size) {
      const node = existing(path);
      if (isFolder(node)) fail("EISDIR");
      resize(node, size);
      touch(node);
    },
    fsyncSync: (fd) => void opened(fd),
    fdatasyncSync: (fd) => void opened(fd),
    fstatSync: (fd) => statOf(opened(fd).node),
    statSync: (path) => statOf(existing(path)),
    lstatSync(path, options) {
      if (options?.throwIfNoEntry !== false) return statOf(existing(path, false));
      const { node } = find(path, false);
      return node && statOf(node);
    },
    accessSync: (path) => void existing(path),
    readdirSync(path) {
      const node = existing(path);
      return isFolder(node) ? [...node.entries.keys()] : fail("ENOTDIR");
    },
    mkdirSync: (path, mode = 0o777) => add(path.replace(/\/+$/, "") || "/", make(FOLDER, mode & ~0o022)),
    rmdirSync(path) {
      const { folder, name, node } = find(path, false);
      if (!node) fail("ENOENT");
      if (!isFolder(node)) fail("ENOTDIR");
      if (/(^|\/)\.$/.test(path)) fail("EINVAL");
      if (node.entries.size) fail("ENOTEMPTY");
      if (node === root) fail("EBUSY");
      folder.entries.delete(name);
      folder.links--;
      touch(folder);
    },
    unlinkSync(path) {
      const { folder, name, node } = find(path, false);
      if (!node) fail("ENOENT");
      if (isFolder(node)) fail("EISDIR");
      folder.entries.delete(name);
      node.links--;
      touch(folder);
    },
    renameSync(from, to) {
      const a = find(from, false), b = find(to, false);
      if (!a.node) fail("ENOENT");
      if (a.node === b.node) return;
      if (isFolder(a.node)) {
        if (`${b.path}/`.startsWith(`${a.path}/`)) fail("EINVAL");
        if (b.node && !isFolder(b.node)) fail("ENOTDIR");
        if (b.node?.entries.size) fail("ENOTEMPTY");
        a.folder.links--;
        if (!b.node) b.folder.links++;
      } else if (b.node && isFolder(b.node)) fail("EISDIR");
      if (b.node && !isFolder(b.node)) b.node.links--;
      a.folder.entries.delete(a.name);
      b.folder.entries.set(b.name, a.node);
      touch(a.folder);
      touch(b.folder);
    },
    linkSync(from, to) {
      const node = existing(from, false);
      if (isFolder(node)) fail("EPERM");
      add(to, node);
      node.links++;
      node.ctime = now();
    },
    symlinkSync(target, path) {
      const node = make(LINK, 0o777);
      node.target = target;
      add(path, node);
    },
    readlinkSync: (path) => existing(path, false).target ?? fail("EINVAL"),
    realpathSync: (path) => (existing(path), nameFrom(root, existing(path)) ?? "/"),
    chmodSync: (path, mode) => setMode(existing(path), mode),
    fchmodSync: (fd, mode) => setMode(opened(fd).node, mode),
    // Everything belongs to the one user that there is.
    chownSync: (path) => void existing(path),
    lchownSync: (path) => void existing(path, false),
    fchownSync: (fd) => void opened(fd),
    utimesSync: (path, atime, mtime) => setTimes(existing(path), atime, mtime),
    lutimesSync: (path, atime, mtime) => setTimes(existing(path, false), atime, mtime),
    futimesSync: (fd, atime, mtime) => setTimes(opened(fd).node, atime, mtime),

    // ---- For the page

    /** Writes a whole file, and makes the folders above it. */
    write(path, content) {
      let folder = root;
      const names = path.split("/").filter(Boolean), last = names.pop() ?? fail("EISDIR");
      for (const name of names) {
        if (!folder.entries.has(name)) folder.entries.set(name, make(FOLDER, 0o755));
        folder = folder.entries.get(name);
        if (!isFolder(folder)) fail("ENOTDIR");
      }
      const node = folder.entries.get(last) ?? make(FILE, 0o644);
      if (isFolder(node)) fail("EISDIR");
      folder.entries.set(last, node);
      node.bytes = typeof content === "string" ? encoder.encode(content) : content.slice();
      node.size = node.bytes.length;
      touch(node);
    },
    read(path) {
      const node = existing(path);
      return isFolder(node) ? fail("EISDIR") : node.bytes.slice(0, node.size);
    },
    text: (path) => decoder.decode(fs.read(path)),
  };
  /** A folder's path without links. */
  function nameFrom(folder, node, path = "") {
    if (folder === node) return path || "/";
    for (const [name, it] of folder.entries) {
      const found = it === node ? `${path}/${name}` : isFolder(it) ? nameFrom(it, node, `${path}/${name}`) : null;
      if (found) return found;
    }
    return null;
  }
  fs.mkdirSync("/tmp");
  for (const [path, content] of Object.entries(initial)) fs.write(path, content);
  return fs;
}
