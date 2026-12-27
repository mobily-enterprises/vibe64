/**
 * Runs `each` on every item, at most `limit` at once, and settles each in the items' order, as Promise.allSettled
 * would: a set that grows (records kept, repositories listed) never opens one file or request per item at the same
 * moment.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R> | R} each
 * @returns {Promise<PromiseSettledResult<R>[]>}
 */
async function mapAtMost(items, limit, each) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = { status: "fulfilled", value: await each(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export { mapAtMost };
