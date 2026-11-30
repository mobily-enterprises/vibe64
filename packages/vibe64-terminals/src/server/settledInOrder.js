/**
 * The values of work started together once all of it has ended, or else its first failure in the given order, as the
 * same work run one after another would have stopped on it.
 * @template T
 * @param {Promise<T>[]} work
 * @returns {Promise<T[]>}
 */
async function settledInOrder(work) {
  const outcomes = await Promise.allSettled(work);
  const failed = outcomes.find((outcome) => outcome.status === "rejected");
  if (failed) throw failed.reason;
  return outcomes.map((outcome) => outcome.value);
}

export { settledInOrder };
