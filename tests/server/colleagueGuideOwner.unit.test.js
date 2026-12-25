import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createColleagueFocusAndNavigation } from "../../packages/vibe64-colleague/src/server/focusAndNavigation.js";
import { registerLearningVocabulary } from "../../packages/vibe64-training/src/shared/learningVocabulary.js";
import { configureEditor } from "./editorOwnerContext.js";

// Colleague's navigation.guide opens an owner-only place only for the workspace owner (actsAsWorkspaceOwner): a
// caller with no signed-in person is that owner only on the standalone editor, and on a host with people nobody.

// Only named, never created: configuring the editor touches no disk.
const EDITOR_ROOTS = path.join(os.tmpdir(), "vibe64-colleague-guide-owner-editor");
const PLACE = "colleague-guide-owner-users";
const REFUSAL = { ok: false, error: "Users is only for the workspace owner, so it cannot be shown to this person." };

registerLearningVocabulary({ places: [{ id: PLACE, label: "Users", scope: "studio", who: "owner",
  open: { route: `/app/manage/${PLACE}` }, steps: [{ id: PLACE, label: "Users" }] }] });

function guideFor() {
  const begun = [];
  const connection = { focus: {} };
  const state = {
    connections: new Map([["tab-a", connection]]),
    navigation: { begin(_connection, command) { begun.push(command); return { ok: true }; } }
  };
  const navigation = createColleagueFocusAndNavigation({ threads: { async stateFor() { return state; } } });
  const guide = user => navigation.guide({ target: PLACE, navigate: true },
    { colleague: { clientId: "tab-a" }, requestMeta: { request: { vibe64User: user } } });
  return { guide, begun };
}

test("on a host with people, a guide request with no signed-in person never opens an owner-only place", async () => {
  configureEditor(EDITOR_ROOTS, { standalone: false });
  const { guide, begun } = guideFor();
  assert.deepEqual(await guide(null), REFUSAL);
  assert.deepEqual(await guide({ username: "bea", role: "member" }), REFUSAL);
  assert.equal(begun.length, 0, "nothing was opened");
  assert.deepEqual(await guide({ username: "ana", role: "owner" }), { ok: true });
  assert.equal(begun.length, 1);
});

test("on the standalone editor, its one person with no sign-in is the owner", async () => {
  configureEditor(EDITOR_ROOTS, { standalone: true });
  const { guide, begun } = guideFor();
  assert.deepEqual(await guide(null), { ok: true });
  assert.equal(begun[0].route, `/app/manage/${PLACE}`);
  assert.deepEqual(await guide({ username: "bea", role: "member" }), REFUSAL, "a signed-in member is still a member");
});
