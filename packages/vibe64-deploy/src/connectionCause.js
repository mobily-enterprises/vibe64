// What a provider's client says when a request got no answer at all. Node's fetch fails with `TypeError("fetch failed")`
// and keeps the real reason (a name that doesn't resolve, a refused connection, a certificate) on `cause`, each address's
// own where it tried several: the person needs that reason to know what to fix.

/**
 * The reasons a connection gave under fetch's own "fetch failed", as ` (ENOTFOUND api.example.com)`, or "" when it gave none.
 * @param {any} error the failure fetch threw
 */
function causeOf(error) {
  const cause = error?.cause;
  const words = (cause?.errors ?? (cause ? [cause] : []))
    .map((one) => [one.code, one.address ?? one.hostname].filter(Boolean).join(" "))
    .filter(Boolean);
  return words.length > 0 ? ` (${words.join(", ")})` : "";
}

export { causeOf };
