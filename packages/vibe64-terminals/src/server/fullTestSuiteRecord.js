// When the project's full test suite (every entry of its Verification) last passed on this app, for the "Full test
// suite is due" reminder (projectPasses.js). Nothing else records it: a whole Verification's pass lives only on the
// routing request the next one replaces, and Genesis's passes.json refuses ids it doesn't know. One file of the project's
// own, beside its pass suggestions' settings and apart from them, as those keep no completion times:
// <projectRuntimeRoot>/settings/full-test-suite.json = { schemaVersion: 1, lastPassedAt }. Its writers: a plan's final
// check that passes (assistantRoutingPlanChecks.js), and a person's whole run once every Verification entry passed on the
// same tree (hostChecks.js recordWholeRun). The pass is of a session's tree, which may not be saved yet: enough for a
// reminder.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { serializeByKey, writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { resolveProjectRuntimeRoot } from "@local/vibe64-core/server/projectState";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";

const FULL_TEST_SUITE_FILE = "full-test-suite.json";
const recordUpdates = new Map();

function fullTestSuitePath(projectRuntimeRoot) {
  return path.join(resolveProjectRuntimeRoot({ projectRuntimeRoot }), "settings", FULL_TEST_SUITE_FILE);
}

const isoTime = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : "");

/**
 * The full test suite's last pass on this app, or null when none is recorded or the record can't be read: never throws.
 * @param {string} projectRuntimeRoot
 * @returns {Promise<{ lastPassedAt: string } | null>}
 */
async function readFullTestSuitePass(projectRuntimeRoot) {
  try {
    const lastPassedAt = isoTime(JSON.parse(await readFile(fullTestSuitePath(projectRuntimeRoot), "utf8"))?.lastPassedAt);
    return lastPassedAt ? { lastPassedAt } : null;
  } catch {
    return null;
  }
}

/**
 * Records a pass of the full test suite at `at`, one write per project at a time; the later of the stored and new
 * times stands.
 * @param {string} projectRuntimeRoot
 * @param {Date | string} at
 */
async function recordFullTestSuitePass(projectRuntimeRoot, at) {
  const passedAt = isoTime(at instanceof Date ? at.toISOString() : at);
  if (!passedAt) throw new TypeError("A full test suite pass needs its time.");
  const filePath = fullTestSuitePath(projectRuntimeRoot);
  return serializeByKey(recordUpdates, filePath, async () => {
    const stored = (await readFullTestSuitePass(projectRuntimeRoot))?.lastPassedAt || "";
    const lastPassedAt = stored && Date.parse(stored) > Date.parse(passedAt) ? stored : passedAt;
    await writeJsonFileAtomic(filePath, { schemaVersion: 1, lastPassedAt }, { fileMode: vibe64SharedModes().file });
    return { lastPassedAt };
  });
}

export { readFullTestSuitePass, recordFullTestSuitePass };
