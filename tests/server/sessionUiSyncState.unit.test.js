import assert from "node:assert/strict";
import test from "node:test";

import {
  readSessionUiSyncStateForSession,
  writeSessionUiSyncPreviewState
} from "../../packages/vibe64-core/src/server/sessionUiSyncState.js";

// A session's id is unique only in its project: two projects' sessions started in the same second share one
// (Runtime's createAvailableSessionId checks one project's sessions). What each session's editors report is read by
// its project and id, so the AI's Preview command never takes another project's page.
const SESSION = "20261223T101500000Z";

test("each project's session of one id reads its own Preview state, and none is read without its project", () => {
  writeSessionUiSyncPreviewState({ originId: "tab:shop", projectSlug: "shop-ui-sync", route: "/cart", sessionId: SESSION, title: "Cart" });
  writeSessionUiSyncPreviewState({ originId: "tab:blog", projectSlug: "blog-ui-sync", route: "/posts/7", sessionId: SESSION, title: "Post" });

  assert.equal(readSessionUiSyncStateForSession({ projectSlug: "shop-ui-sync", sessionId: SESSION })?.preview?.route, "/cart");
  assert.equal(readSessionUiSyncStateForSession({ projectSlug: "blog-ui-sync", sessionId: SESSION })?.preview?.route, "/posts/7");
  assert.equal(readSessionUiSyncStateForSession({ projectSlug: "shop-ui-sync", sessionId: SESSION })?.projectSlug, "shop-ui-sync");
  assert.equal(readSessionUiSyncStateForSession({ projectSlug: "other-ui-sync", sessionId: SESSION }), null);
  assert.equal(readSessionUiSyncStateForSession({ sessionId: SESSION }), null, "no project, no state");

  // What a caller changes in what it read is its own copy.
  readSessionUiSyncStateForSession({ projectSlug: "shop-ui-sync", sessionId: SESSION }).preview.route = "/changed";
  assert.equal(readSessionUiSyncStateForSession({ projectSlug: "shop-ui-sync", sessionId: SESSION }).preview.route, "/cart");
});
