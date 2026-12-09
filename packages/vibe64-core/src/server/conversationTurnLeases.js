/**
 * The turn lease methods (`readTurnLease` and `writeTurnLease`) that the storages behind several conversation owners
 * lack, each once. Each owner says what its storage lacks as `missingTurnLeaseMethods`, as JSKIT's
 * createConversationRuntime() does, and assistant-runtime reads it from `assistant.conversations` as it starts. An
 * owner that does not say leaves the whole unknown (undefined), which assistant-runtime refuses rather than taking
 * it for a storage that lacks nothing.
 * @param {ReadonlyArray<{ missingTurnLeaseMethods?: readonly string[] }>} owners
 * @returns {readonly string[] | undefined}
 */
function combinedMissingTurnLeaseMethods(owners) {
  const reported = owners.map(owner => owner.missingTurnLeaseMethods);
  if (!reported.every(Array.isArray)) return undefined;
  return Object.freeze([...new Set(reported.flat())]);
}

/**
 * JSKIT assistant-runtime's setting that says, in staging and production, that an application keeping its own
 * conversations runs as one server, so its conversation storage needs no turn leases.
 */
const CONVERSATIONS_ONE_SERVER_ENV = "JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK";

export { CONVERSATIONS_ONE_SERVER_ENV, combinedMissingTurnLeaseMethods };
