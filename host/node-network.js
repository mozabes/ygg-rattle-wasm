// The network that Node has: TCP, UDP, and Unix sockets for streams.

import dgram from "node:dgram";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import { IPV6, textOf6, UNIX } from "./linux.js";

const codeOf = (error) => error.code ?? "EIO";
/** Node takes a network interface by its name, and Linux by its number. */
const interfaceOf = (number) => {
  if (!number) return undefined;
  try {
    const name = readdirSync("/sys/class/net").find((it) => Number(readFileSync(`/sys/class/net/${it}/ifindex`, "utf8")) === number);
    return `::%${name ?? number}`;
  } catch {
    return `::%${number}`;
  }
};
const familyOf = (name) => (name === "IPv6" || name === 6 ? IPV6 : 2);

export function nodeNetwork() {
  /** Connections that the program has closed, and that still have something to send. */
  const closing = new Set();

  /** `isOpen` is `false` for one that is still being made. */
  const linkOf = (socket, isOpen) => {
    const held = [];
    let events = null;
    const tell = (act) => (events ? act() : held.push(act));
    socket.on("data", (bytes) => tell(() => events.received(bytes)));
    socket.on("end", () => tell(() => events.ended()));
    socket.on("drain", () => tell(() => events.drained()));
    socket.on("error", (error) => tell(() => (isOpen ? events.broken(codeOf(error)) : events.failed(codeOf(error)))));
    return {
      get queued() {
        return socket.writableLength;
      },
      opened: () => (isOpen = true),
      start(own) {
        events = own;
        for (const it of held.splice(0)) it();
      },
      send: (bytes) => void socket.write(bytes),
      end: () => void socket.end(),
      close() {
        // What was sent still goes out, and what comes after this is refused.
        events = { received: () => socket.destroy(), ended() {}, drained() {}, broken() {}, failed() {} };
        if (!isOpen) return socket.destroy();
        closing.add(socket);
        socket.on("close", () => closing.delete(socket));
        socket.end(() => {
          closing.delete(socket);
          if (socket.readableEnded) socket.destroy();
          else socket.unref();
        });
        socket.resume();
      },
      reset: () => void (socket.resetAndDestroy ? socket.resetAndDestroy() : socket.destroy()),
      pause: () => void socket.pause(),
      resume: () => void socket.resume(),
      option(name, value) {
        if (name === "nodelay") socket.setNoDelay(value[0] !== 0);
        if (name === "keepalive") socket.setKeepAlive(value[0] !== 0);
      },
    };
  };
  const placeOf = (socket, which, family) =>
    family === UNIX ? { family, path: "" } : { family, host: socket[`${which}Address`]?.split("%")[0] ?? "0.0.0.0", port: socket[`${which}Port`] ?? 0 };

  return {
    listen(address, events, { only6, reusePort }) {
      const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: false });
      const { family } = address;
      server.on("error", (error) => events.failed(codeOf(error)));
      server.on("connection", (socket) => {
        // One that nobody takes doesn't keep the program from ending.
        const link = linkOf(socket, true);
        events.connected(link, placeOf(socket, "local", family), placeOf(socket, "remote", family));
      });
      const at = family === UNIX ? { path: address.path } : { host: address.host, port: address.port, ipv6Only: only6, reusePort };
      server.listen(at, () => {
        const own = server.address();
        events.ready(family === UNIX ? address : { family, host: own.address, port: own.port });
      });
      return { close: () => server.listening && server.close() };
    },
    connect(address, from, events) {
      const { family } = address;
      const socket = net.connect(
        family === UNIX ? { path: address.path, allowHalfOpen: true }
        : { host: address.host, port: address.port, family: family === IPV6 ? 6 : 4, allowHalfOpen: true, noDelay: false, ...(from && { localAddress: from.host, localPort: from.port }) },
      );
      const link = linkOf(socket, false);
      link.start(events);
      socket.on("connect", () => {
        link.opened();
        events.opened(placeOf(socket, "local", family), family === UNIX ? address : placeOf(socket, "remote", family));
      });
      return link;
    },
    datagrams(address, events, { only6, reuseAddress, reusePort }) {
      const { family } = address, socket = dgram.createSocket({ type: family === IPV6 ? "udp6" : "udp4", ipv6Only: only6, reuseAddr: reuseAddress, reusePort });
      let isReady = false, isConnected = false;
      const local = () => ({ family, host: socket.address().address, port: socket.address().port });
      socket.on("error", (error) => (isReady ? events.broken(codeOf(error)) : events.failed(codeOf(error))));
      socket.on("message", (bytes, from) => events.received(bytes, { family: familyOf(from.family), host: from.address.split("%")[0], port: from.port }));
      socket.bind({ address: address.host, port: address.port, exclusive: true }, () => {
        isReady = true;
        events.ready(local());
      });
      return {
        send(bytes, to, done) {
          const sent = (error) => done(error ? codeOf(error) : null);
          if (to && !isConnected) socket.send(bytes, to.port, to.host, sent);
          else socket.send(bytes, sent);
        },
        connect(to, done) {
          if (isConnected) socket.disconnect();
          isConnected = false;
          socket.connect(to.port, to.host, (error) => {
            isConnected = !error;
            done(error ? codeOf(error) : null, error ? null : local());
          });
        },
        option(name, value) {
          const word = value[0] | (value[1] << 8);
          const set = () => {
            if (name === "broadcast") socket.setBroadcast(word !== 0);
            if (name === "ip_ttl" || name === "ipv6_unicast_hops") socket.setTTL(word);
            if (name === "ip_multicast_ttl" || name === "ipv6_multicast_hops") socket.setMulticastTTL(word);
            if (name === "ip_multicast_loop" || name === "ipv6_multicast_loop") socket.setMulticastLoopback(word !== 0);
          };
          const [, isV6, what] = /^ip(v6)?_(add|drop)_membership$/.exec(name) ?? [];
          if (what) {
            const group = isV6 ? textOf6(value) : value.subarray(0, 4).join(".");
            const which = isV6 ? interfaceOf(value[16] | (value[17] << 8)) : value.subarray(4, 8).join(".");
            socket[`${what}Membership`](group, which);
          } else if (isReady) set();
          else socket.once("listening", set);
        },
        close: () => socket.close(),
      };
    },
    /** Waits until closed connections have sent what they had, for a while. */
    async settle(limit = 2000) {
      const until = Date.now() + limit;
      while (closing.size && Date.now() < until) await new Promise((done) => setTimeout(done, 1));
      for (const it of closing) it.destroy();
    },
  };
}
