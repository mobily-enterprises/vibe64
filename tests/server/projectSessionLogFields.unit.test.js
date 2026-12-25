import assert from "node:assert/strict";
import test from "node:test";

import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { __testables as loggingTestables } from "../../packages/vibe64-core/src/server/logging.js";

// 24 Dec 2026 (security pass, G24): one editor serves every project, and a session's id (its start time) is unique only
// within its project. Editor-wide maps kept by session id alone let one project's session wait for, interrupt or lose
// the state of another project's session of the same id. Each test acts in project-a's session and expects project-b's
// session of the same id to be left alone.
const SAME_ID = "2026-12-24_10-00-00";
const inA = (operation) => runWithProjectRequestContext({ slug: "project-a" }, operation);

test("an editor event about a session names the project its request runs in, so its readers never take it for another's", async () => {
  const { operationalLogFields } = loggingTestables;
  assert.equal((await inA(() => operationalLogFields({ event: "vibe64.test", sessionId: SAME_ID }))).projectSlug, "project-a");
  assert.equal((await inA(() => operationalLogFields({ event: "vibe64.test", sessionId: SAME_ID, projectSlug: "" }))).projectSlug,
    "project-a");
  assert.equal((await inA(() => operationalLogFields({ sessionId: SAME_ID, projectSlug: "project-b" }))).projectSlug, "project-b");
  assert.equal("projectSlug" in await inA(() => operationalLogFields({ event: "vibe64.test" })), false, "an event about no session");
  assert.equal("projectSlug" in operationalLogFields({ sessionId: SAME_ID }), false, "outside any project it names none");
});
