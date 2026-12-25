import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 24 Dec 2026 (security pass, G24): one editor serves every project, and a session's id (its start time) is unique only
// within its project. Editor-wide in-memory state kept by session id alone let one project's session join, wait for,
// interrupt or lose another project's session's state of the same id: a Stop in one interrupted the other's Preview
// start, one's Preview status showed the other's browser test run, closing one cancelled the other's commands. Such
// state is kept by project and session (projectSessionKey, in vibe64-core's projectRequestContext.js). This rule finds a
// map or set read or written with a bare session id in any package's server code; each one that may stay says why.
const PUBLIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// `<receiver>.get|set|has|delete(<session id>)`, the session id bare or only normalized (toText, String, normalizeText).
const SESSION_ID_KEY = new RegExp(
  String.raw`([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\??\.(?:get|set|has|delete)\(\s*` +
  String.raw`(?:(?:toText|String|normalizeText|text)\()?(?:[A-Za-z_$][\w$]*\??\.)*(?:normalized)?[sS]essionId\)?\s*` +
  String.raw`(?:\|\|[^,)]*)?[,)]`,
  "gu"
);

const PER_CALL = "a map or set made for one call, over one project's sessions";
const PROJECT_KEYED = "kept by project and session itself (projectSessionKey)";
const PER_PROJECT = "held per project, so a session id names one session in it";
/** Each receiver, by file under packages/, that may be keyed by a bare session id, and why. */
const ALLOWED = new Map(Object.entries({
  "vibe64-accounts/src/server/authSessionViews.js|state.authSessions": "sign-in sessions: their own terminal ids, editor-wide by design",
  "vibe64-accounts/src/server/authSessionViews.js|state.cancelledAuthSessions": "sign-in sessions: their own terminal ids",
  "vibe64-accounts/src/server/authSessionViews.js|state.claudeBrowserFiles": "sign-in sessions: their own terminal ids",
  "vibe64-accounts/src/server/authSessionViews.js|state.finalizedCodexAuthSessions": "sign-in sessions: their own terminal ids",
  "vibe64-colleague/src/server/mcp/colleagueMcp.js|connections": "MCP transport sessions: random UUIDs the transport makes",
  "vibe64-core/src/server/plannedRestart.js|names": PER_CALL,
  "vibe64-core/src/server/stateUpgrades/20261224-session-creators.js|predecessors":
    "one project's renewal records, read again for each project the upgrade walks",
  "vibe64-runtime/src/server/sessionListing.js|listed": PER_CALL,
  "vibe64-runtime/src/server/sessionListing.js|unarchivedSessionIds": PER_CALL,
  "vibe64-sessions/src/server/sessionNewerSaved.js|names": PER_CALL,
  "vibe64-sessions/src/server/sessionPolicySlots.js|visibleIds": PER_CALL,
  "vibe64-sessions/src/server/sessionRepositoryUpdates.js|memory": PER_PROJECT,
  "vibe64-sessions/src/server/sessionRepositoryUpdates.js|reads": PER_CALL,
  "vibe64-terminals/src/server/agentCommandProjectBinding.js|bindings": "each id's bindings, kept by project under it",
  "vibe64-terminals/src/server/agentSessionCommand.js|projectBinding": "agentCommandProjectBinding's lookup, by project",
  "vibe64-terminals/src/server/agentPreviewBrowserWorker.js|browserWorkers": "each worker carries its project, and reads filter by it",
  "vibe64-terminals/src/server/agentPreviewCommandState.js|state.browserWorkers": "each worker carries its project, and reads filter by it",
  "vibe64-terminals/src/server/agentPreviewWorkerRegistry.js|state.browserWorkers": "each worker carries its project, and reads filter by it",
  "vibe64-terminals/src/server/outputTargetLaunchStart.js|state.previewTestRuns": PROJECT_KEYED,
  "vibe64-terminals/src/server/outputTargetLaunchStatus.js|state.previewTestRuns": PROJECT_KEYED,
  "vibe64-terminals/src/server/outputTargetPreviewTests.js|state.previewTestRuns": PROJECT_KEYED,
  "vibe64-terminals/src/server/outputTargetTerminalSessions.js|state.previewTestRuns": PROJECT_KEYED,
  "vibe64-terminals/src/server/previewSleepRecord.js|sessionIds": "one project's record of sleeping Previews",
  "vibe64-terminals/src/server/problemReport/problemConsentsService.js|queues":
    "orders one session's changes; each reads and writes its own project's store, so a collision only delays",
  "vibe64-terminals/src/server/projectServices.js|project.closingSessions": PER_PROJECT,
  "vibe64-terminals/src/server/secretQuestions/secretQuestionsService.js|queues":
    "orders one session's changes; each reads and writes its own project's store, so a collision only delays",
  "vibe64-terminals/src/server/serviceSessionWorkInspection.js|actors": PER_CALL,
  "vibe64-terminals/src/server/serviceSessionWorkInspection.js|heads": PER_CALL,
  "vibe64-terminals/src/server/serviceSessionWorkInspection.js|results": PER_CALL,
  "vibe64-terminals/src/server/sessionWorkUpdate.js|results": PER_CALL
}));

async function serverFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => (
    error.code === "ENOENT" ? [] : Promise.reject(error)
  ));
  const nested = await Promise.all(entries.map((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return serverFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  }));
  return nested.flat();
}

test("no package's server code keeps in-memory state by a bare session id, unless it says why it may", async () => {
  const packagesRoot = path.join(PUBLIC_ROOT, "packages");
  const packages = await readdir(packagesRoot);
  const files = (await Promise.all(packages.map((name) => serverFiles(path.join(packagesRoot, name, "src", "server"))))).flat();
  const found = new Set();
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(SESSION_ID_KEY)) found.add(`${path.relative(packagesRoot, file)}|${match[1]}`);
  }
  const unexplained = [...found].filter((key) => !ALLOWED.has(key)).sort();
  assert.deepEqual(unexplained, [], "state kept by a bare session id: key it by projectSessionKey(sessionId), or add it to " +
    "ALLOWED with why another project's session of the same id can never meet it");
  const stale = [...ALLOWED.keys()].filter((key) => !found.has(key)).sort();
  assert.deepEqual(stale, [], "ALLOWED names receivers no longer keyed by a bare session id: remove them");
});
