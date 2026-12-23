// A network inside one program: what listens in it can be reached from it, and nothing else is there.
// A page has no other, since browsers give it no sockets. `connectOut(address, events)` can add a way out,
// such as a WebSocket to a server that passes the bytes on.

import { joinLinks } from "./kernel.js";
import { anyOf, fail, isAny, IPV6, nameOf, UNIX } from "./linux.js";

export function loopback({ connectOut = null } = {}) {
  const listeners = new Map(), datagrams = new Map(), names = new Map();
  let nextPort = 49152;

  const home = (family, port) => ({ family, host: family === IPV6 ? "::1" : "127.0.0.1", port });
  /** Where an address is taken, whether by itself or by one that stands for all. */
  const find = (all, address) => all.get(nameOf(address)) ?? (address.family === UNIX ? undefined : all.get(nameOf(anyOf(address.family, address.port))));
  const take = (all, address, own) => {
    if (address.family !== UNIX && !isAny(address) && !/^127\.|^(0*:)*:?0*1$/.test(address.host)) return "EADDRNOTAVAIL";
    if (address.port === 0) {
      while (find(all, { ...address, port: nextPort })) nextPort++;
      address = { ...address, port: nextPort++ };
    }
    if (find(all, address)) return "EADDRINUSE";
    all.set(nameOf(address), own);
    own.address = address;
    return null;
  };
  const toHere = (address) => (address.family !== UNIX && isAny(address) ? home(address.family, address.port) : address);

  return {
    listen(address, events) {
      const own = { events }, error = take(listeners, address, own);
      if (error) events.failed(error);
      else events.ready(own.address);
      return { close: () => own.address && listeners.delete(nameOf(own.address)) };
    },
    connect(address, from, events) {
      const to = toHere(address), listener = find(listeners, to);
      if (!listener) {
        if (connectOut && address.family !== UNIX && !/^127\.|^::1$/.test(to.host)) return connectOut(to, events);
        events.failed("ECONNREFUSED");
        return null;
      }
      const local = from ?? (address.family === UNIX ? { family: UNIX, path: "" } : home(address.family, nextPort++));
      const [mine, theirs] = joinLinks([events, null], address.family === UNIX);
      let isRefused = false;
      const refuse = theirs.reset;
      theirs.reset = () => ((isRefused = true), refuse.call(theirs));
      listener.events.connected(theirs, to, local);
      if (isRefused) events.failed("ECONNREFUSED");
      else events.opened(local, to);
      return mine;
    },
    datagrams(address, events) {
      const own = { events, peer: null }, error = take(datagrams, address, own);
      if (error) events.failed(error);
      else events.ready(own.address);
      const local = () => (isAny(own.address) ? home(address.family, own.address.port) : own.address);
      return {
        send(bytes, to, done) {
          const goal = find(datagrams, toHere(to ?? own.peer));
          if (goal && (!goal.peer || nameOf(goal.peer) === nameOf(local()))) goal.events.received(bytes, local());
          // Nobody there is no error yet, but a connected socket hears of it.
          else if (!goal && own.peer) events.broken("ECONNREFUSED");
          done(null);
        },
        connect(to, done) {
          own.peer = toHere(to);
          done(null, local());
        },
        option() {},
        close: () => own.address && datagrams.delete(nameOf(own.address)),
      };
    },
    /** Datagram sockets that have a path. */
    nameDatagrams(path, own) {
      if (names.has(path)) fail("EADDRINUSE");
      names.set(path, own);
    },
    datagramAt: (path) => names.get(path),
    forgetDatagrams: (own) => own.local && names.get(own.local.path) === own && names.delete(own.local.path),
  };
}
