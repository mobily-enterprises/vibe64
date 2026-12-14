// Plan allowance reads itself once a minute while shown, and a server read may start a one-shot Claude
// (Vibe64AgentPlanUsage.vue), so a reconnect leaves it to that poll and to Vue Query's reconnect, which honour its age.
const OWN_POLL_READS = new Set(["vibe64-agent-plan-usage"]);

/**
 * A Vibe64 read: its key starts with "vibe64", "vibe64." (the GitHub and integration panels') or "vibe64-" (the plan
 * line's and passes'); `vibe64LiveQueryRecovery.vitest.js` fails on a Vibe64 key this leaves out. The command
 * resources' keys ("vibe64.sessions.create", "vibe64.issueEditor"…) match too: they are disabled queries, which a
 * refetch never sends.
 */
function isVibe64LiveQuery(query = {}) {
  const resource = Array.isArray(query.queryKey) ? query.queryKey[0] : "";
  return typeof resource === "string" && /^vibe64(?:$|[.-])/u.test(resource) && !OWN_POLL_READS.has(resource);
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
