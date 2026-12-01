import dgram from "node:dgram";
import dns from "node:dns";

// The lookup the mobilynet client's connections take (client.js): DNS's addresses without those this machine has no
// route to.

/**
 * Whether this machine has a route to an address: a UDP socket connected to it, which sends nothing, is refused at once
 * where the kernel has none (ENETUNREACH), as getaddrinfo's own ordering checks (RFC 6724, rule 1).
 * @param {string} address @param {number} family
 * @returns {Promise<boolean>}
 */
function routable(address, family) {
  return new Promise((resolve) => {
    let socket = null;
    const done = (reachable) => {
      try {
        socket?.close();
      } catch {
        // Closed already.
      }
      resolve(reachable);
    };
    try {
      socket = dgram.createSocket(family === 6 ? "udp6" : "udp4");
      socket.once("error", () => done(false));
      socket.connect(9, address, (error) => done(!error));
    } catch {
      done(false);
    }
  });
}

/**
 * The lookup mobilynet's connections take: DNS's addresses without those this machine has no route to (all of them
 * when it has a route to none, for the connection to say why). Node tries the addresses of a host in turn, each for at
 * most its attempt time (500 ms), giving up on one that is slow to connect and trying the next. Where the next is one
 * it can't reach, the request fails, at undici's connect timeout (10 s), although the first would have answered: on 23
 * Nov an editor on a machine with no IPv6 route ("mobilynet did not answer: fetch failed" six times in 20 minutes
 * of a Deploy, each read answered at once when tried again) gave up on mobilynet's IPv4 address while it was too busy
 * to see its connection in time, and tried its IPv6 one.
 * @param {typeof dns.lookup} [resolve] DNS's own (a test's)
 */
function routableLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, async (error, addresses) => {
      if (error) return callback(error);
      const reachable = await Promise.all(addresses.map((one) => routable(one.address, one.family)));
      const kept = addresses.filter((one, index) => reachable[index]);
      const answer = kept.length > 0 ? kept : addresses;
      if (options?.all) return callback(null, answer);
      return callback(null, answer[0].address, answer[0].family);
    });
  };
}

export { routableLookup };
