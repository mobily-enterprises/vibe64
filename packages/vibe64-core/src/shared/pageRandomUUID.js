// The one place browser code takes a random UUID. Browsers offer crypto.randomUUID only on secure pages (https or
// localhost), so an editor opened over plain HTTP on another machine has none, while crypto.getRandomValues is on
// every page: an id taken from crypto.randomUUID directly threw there, and the page that needed it failed to start.

/** @param {Uint8Array} bytes 16 random bytes, made a version 4 UUID (RFC 9562) */
function uuidFromRandomBytes(bytes) {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A random version 4 UUID on any page: the browser's own where the page is secure, otherwise one made from
 * crypto.getRandomValues, which every page has.
 * @param {{ crypto?: Crypto }} [root] the page's global object (a frame's window, or a test's)
 * @returns {string}
 */
function pageRandomUUID(root = globalThis) {
  // readable-check: allow method-probe - platform object: browsers offer crypto.randomUUID only on secure (https or localhost) pages
  if (typeof root.crypto?.randomUUID === "function") {
    return root.crypto.randomUUID();
  }
  return uuidFromRandomBytes(root.crypto.getRandomValues(new Uint8Array(16)));
}

export { pageRandomUUID };
