function isVibe64LiveQuery(query = {}) {
  const queryKey = Array.isArray(query.queryKey) ? query.queryKey : [];
  return queryKey[0] === "vibe64";
}

/**
 * Reads every Vibe64 query on screen again at once, and marks the others stale so they read when next used. A read
 * that started before is cancelled, since its answer may predate what the page missed. The reads start before the
 * page's own connect handlers run (the main client provider attaches this when the app starts), so a handler that
 * needs a fresh read joins one of these (`refetchEndpointResource`) instead of sending another; Vue Query's own
 * invalidation would start them a tick later and cancel the handlers' reads instead.
 * @param {import("@jskit-ai/kernel/client/types").ClientQueryClient} queryClient
 */
function invalidateVibe64LiveQueries(queryClient) {
  void queryClient.invalidateQueries({ predicate: isVibe64LiveQuery, refetchType: "none" });
  return queryClient.refetchQueries({ predicate: isVibe64LiveQuery, type: "active" });
}

/**
 * Vue Query's `refetchOnReconnect`: when the browser comes back online the realtime socket connects again and
 * `invalidateVibe64LiveQueries` reads the Vibe64 queries, so Vue Query reads only the others.
 */
function refetchOnBrowserReconnect(query) {
  return !isVibe64LiveQuery(query);
}

/**
 * A retry wait spread between half and all of `ms`, so the pages that lost the editor together do not all send
 * their reads again at the same moment when it comes back.
 */
function withRetryJitter(ms, random = Math.random) {
  return Math.round(ms / 2 + (ms / 2) * random());
}

export {
  invalidateVibe64LiveQueries,
  isVibe64LiveQuery,
  refetchOnBrowserReconnect,
  withRetryJitter
};
