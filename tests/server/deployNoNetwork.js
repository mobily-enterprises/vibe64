import dns from "node:dns";
import net from "node:net";

// A test of Production's secrets reaches no provider: every provider call goes to its stand-in, and from the moment a
// file calls refuseNetwork every outbound connection this process tries (a socket, fetch, a DNS lookup) is refused and
// kept, so the file can end by proving it tried none.

/**
 * Refuses every outbound connection from now on, and answers the attempts made: `attempts` (each in words), and
 * `restore()` putting Node's own calls back.
 */
function refuseNetwork() {
  const attempts = [];
  const refusal = (what) => {
    attempts.push(what);
    return Object.assign(new Error(`A test reached for the network: ${what}`), { code: "ENETUNREACH" });
  };
  const original = { connect: net.Socket.prototype.connect, fetch: globalThis.fetch, lookup: dns.lookup, promised: dns.promises.lookup };
  net.Socket.prototype.connect = function connect(...args) {
    const [first, second] = args;
    throw refusal(`connect ${typeof first === "object" ? `${first?.host ?? first?.path ?? "?"}:${first?.port ?? ""}` : `${second ?? ""}:${first}`}`);
  };
  globalThis.fetch = async (input) => {
    throw refusal(`fetch ${String(input)}`);
  };
  dns.lookup = (hostname, ...rest) => {
    const callback = rest.at(-1);
    const error = refusal(`lookup ${hostname}`);
    if (typeof callback === "function") process.nextTick(() => callback(error));
  };
  dns.promises.lookup = async (hostname) => {
    throw refusal(`lookup ${hostname}`);
  };
  return {
    attempts,
    restore() {
      net.Socket.prototype.connect = original.connect;
      globalThis.fetch = original.fetch;
      dns.lookup = original.lookup;
      dns.promises.lookup = original.promised;
    }
  };
}

export { refuseNetwork };
