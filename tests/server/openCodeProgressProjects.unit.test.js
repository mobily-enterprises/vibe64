import assert from "node:assert/strict";
import test from "node:test";

import { currentProjectRequestContext, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createOpenCodeConversationPresentation } from "../../packages/vibe64-terminals/src/server/openCodeConversationPresentation.js";

// 24 Dec 2026 (security pass): OpenCode's progress publishes were kept by session id alone, and one editor serves every
// project, whose session ids (start times) are unique only within it. Project-b's progress, arriving while project-a's
// session of the same id had a publish waiting, replaced it, and was published as project-a's session's progress.
test("an OpenCode session's progress is never published as another project's session of the same id", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const published = [];
  const presentation = createOpenCodeConversationPresentation({
    getAssistantManager: () => null,
    publishSessionChanged: async (sessionId, { payload }) => {
      published.push([currentProjectRequestContext()?.slug || "", sessionId, payload.assistantProgress]);
    },
    turns: new Map(),
    temporaryConversations: new Map(),
    logger: null
  });
  const progress = (slug, summary) => runWithProjectRequestContext({ slug }, async () => {
    presentation.publishOpenCodeProgress("same-second", summary);
  });
  await progress("project-a", "a's first step");
  // Within the publish interval: project-a's next waits for it.
  await progress("project-a", "a's second step");
  await progress("project-b", "b's first step");
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  assert.deepEqual(published.map(([, , summary]) => summary), ["a's first step", "b's first step", "a's second step"],
    "project-b's progress never replaces project-a's waiting one");
  assert.deepEqual(published.slice(0, 2).map(([slug]) => slug), ["project-a", "project-b"]);
});
