import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { assertManagedEditorGroup } from "../../packages/vibe64-execution/src/server/editorGroup.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";

// The editor runs as the workspace daemon, every session's account too, and only its group keeps sessions out of its
// /proc (tests/server/sessionEscapesHost.unit.test.js shows a session reading a daemon process with the sessions'
// group, and refused by the editor's). A managed editor started with the sessions' group refuses to start, loudly.
const SESSIONS_GROUP_ID = 984;
const OWN_GROUP_ID = 1000;
const managed = { execHelperPath: "/usr/local/libexec/vibe64-exec" };

function status(gids, groups = [SESSIONS_GROUP_ID, OWN_GROUP_ID]) {
  return async () => `Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nGid:\t${gids.join("\t")}\nGroups:\t${groups.join(" ")}\n`;
}

test("a managed editor refuses to start with the sessions' group as its real, effective, saved or filesystem group", async (t) => {
  configureVibe64Host(managed);
  t.after(() => configureVibe64Host(null));
  for (const slot of [0, 1, 2, 3]) {
    const gids = [OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID];
    gids[slot] = SESSIONS_GROUP_ID;
    await assert.rejects(assertManagedEditorGroup({ groupId: async () => SESSIONS_GROUP_ID, status: status(gids) }), {
      code: "vibe64_editor_sessions_group",
      message: /sessions' group \(vibe64, 984\).*primary group/su
    }, `slot ${slot}`);
  }
  // The sessions' group as a supplementary group is how the editor shares project files.
  await assertManagedEditorGroup({ groupId: async () => SESSIONS_GROUP_ID, status: status([1000, 1000, 1000, 1000]) });
});

test("a managed editor that cannot tell its groups refuses to start", async (t) => {
  configureVibe64Host(managed);
  t.after(() => configureVibe64Host(null));
  await assert.rejects(assertManagedEditorGroup({
    groupId: async () => { throw new Error("Required OS group was not found: vibe64"); },
    status: status([1000, 1000, 1000, 1000])
  }), /vibe64/u);
  await assert.rejects(assertManagedEditorGroup({ groupId: async () => SESSIONS_GROUP_ID, status: async () => "Name:\tnode\n" }), {
    code: "vibe64_editor_sessions_group"
  });
});

test("a person's own computer checks no group", async () => {
  configureVibe64Host(null);
  await assertManagedEditorGroup({
    groupId: async () => { throw new Error("not asked"); },
    status: status([SESSIONS_GROUP_ID, SESSIONS_GROUP_ID, SESSIONS_GROUP_ID, SESSIONS_GROUP_ID])
  });
});

test("the editor checks its group as it starts, before anything else it does", async () => {
  const server = await readFile(new URL("../../server.js", import.meta.url), "utf8");
  assert.match(server, /await assertCommandSpawnerRuns\(\);\n(?:\s*\/\/.*\n)*\s*await assertManagedEditorGroup\(\);/u);
});
