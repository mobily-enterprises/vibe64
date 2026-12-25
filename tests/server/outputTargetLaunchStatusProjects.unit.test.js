import assert from "node:assert/strict";
import test from "node:test";

import { currentProjectRequestContext, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createOutputTargetLaunchStatus } from "../../packages/vibe64-terminals/src/server/outputTargetLaunchStatus.js";

// 24 Dec 2026 (security pass): an outputs read waiting for a session's launch lock was shared by session id and
// options alone, and one editor serves every project, whose session ids (start times) are unique only within it. A
// read of project-b's session "same-second" arriving while project-a's read of its own "same-second" waited joined it,
// and got project-a's answer: its Preview's address and access.
test("an outputs read waiting for the launch lock is shared only within its own project, never with another project's session of the same id", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const status = createOutputTargetLaunchStatus({
    state: { previewTestRuns: new Map() },
    launchCoordination: {
      launchStartBusy: () => false,
      // The lock is busy until the test releases it, so both reads wait for it.
      withLaunchStartLock: async (_sessionId, operation) => { await held; return operation(); },
      withLaunchAdmission: (_sessionId, operation) => operation()
    },
    // Each read answers which project it ran in: its session is read from that project alone.
    project: {
      async createRuntime() {
        throw Object.assign(new Error(`read in ${currentProjectRequestContext()?.slug}`), { code: "proof_project" });
      }
    },
    runCommand: async () => ({ ok: false })
  });
  const inProject = (slug) => runWithProjectRequestContext({ slug }, () => status.launchStatus("same-second"));
  const reads = [inProject("project-a"), inProject("project-b"), inProject("project-a")];
  release();
  const [a, b, againA] = await Promise.all(reads);
  assert.equal(a.error, "read in project-a");
  assert.equal(b.error, "read in project-b", "project-b's read never gets project-a's answer");
  assert.equal(againA, a, "a read of the same project's session still shares the one waiting");
});
