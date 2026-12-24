import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

// The getent the editor finds first on its PATH, answering `getent group vibe64` as `answer` says ({ exit, stdout,
// stderr }) and any other question with 64; with no answer, a PATH that has no getent at all.
async function hostGetent(t, answer = null) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-editor-group-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  if (answer) {
    await writeFile(path.join(bin, "getent"), [
      "#!/bin/sh",
      '[ "$*" = "group vibe64" ] || exit 64',
      `printf '%s' '${answer.stdout || ""}'`,
      `printf '%s' '${answer.stderr || ""}' >&2`,
      `exit ${answer.exit}`,
      ""
    ].join("\n"), { mode: 0o755 });
  }
  const previousPath = process.env.PATH;
  process.env.PATH = answer ? `${bin}:${previousPath}` : bin;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { force: true, recursive: true });
  });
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

// The helper runs every session with the sessions' group and refuses to run one without it (hostAccounts.js's
// ensureGroup), so a host where getent finds no such group (its exit 2) runs no session, and none could read the editor:
// a test machine, a CI runner, a person's computer running the editor with a helper. The editor starts there.
test("a managed editor starts on a host without the sessions' group, where no session can run", async (t) => {
  configureVibe64Host(managed);
  t.after(() => configureVibe64Host(null));
  await hostGetent(t, { exit: 2 });
  await assertManagedEditorGroup({ status: async () => { throw new Error("not asked"); } });
});

test("a managed editor checks the sessions' group getent names exactly as strictly", async (t) => {
  configureVibe64Host(managed);
  t.after(() => configureVibe64Host(null));
  await hostGetent(t, { exit: 0, stdout: `vibe64:x:${SESSIONS_GROUP_ID}:\n` });
  await assert.rejects(assertManagedEditorGroup({ status: status([OWN_GROUP_ID, SESSIONS_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID]) }), {
    code: "vibe64_editor_sessions_group",
    message: /sessions' group \(vibe64, 984\)/u
  });
  await assertManagedEditorGroup({ status: status([OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID]) });
});

// Only getent's "not found" says the host has no sessions' group. Any other answer leaves the editor unable to tell
// whether sessions run here, so it refuses, saying what getent did.
test("a managed editor refuses to start, naming why, when getent cannot say whether the sessions' group exists", async (t) => {
  configureVibe64Host(managed);
  t.after(() => configureVibe64Host(null));
  const own = status([OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID, OWN_GROUP_ID]);
  const answers = [
    [{ exit: 1, stderr: "Unknown database: group" }, /getent exited 1: Unknown database: group/u],
    [{ exit: 3 }, /getent exited 3/u],
    [{ exit: 0, stdout: "vibe64:x::\n" }, /getent named the vibe64 group without a group id/u],
    [null, /getent is not on this host's PATH/u]
  ];
  for (const [answer, cause] of answers) {
    await t.test(answer ? `getent exits ${answer.exit}` : "no getent", async (each) => {
      await hostGetent(each, answer);
      await assert.rejects(assertManagedEditorGroup({ status: own }), (error) => {
        assert.equal(error.code, "vibe64_editor_sessions_group");
        assert.match(error.message, cause);
        assert.match(error.message, /cannot tell whether every session could read the editor/u);
        return true;
      });
    });
  }
});

test("a person's own computer checks no group", async () => {
  configureVibe64Host(null);
  await assertManagedEditorGroup({
    groupId: async () => { throw new Error("not asked"); },
    status: status([SESSIONS_GROUP_ID, SESSIONS_GROUP_ID, SESSIONS_GROUP_ID, SESSIONS_GROUP_ID])
  });
});

// A source guard, named as one: createServer has no seam to stub the group check, so what it does first is read from
// server.js. That the check refuses is proved above, by behavior; this only keeps it the next step after the command
// spawner's check, ahead of everything else the start does (a listen, a state write).
test("source guard: server.js checks the editor's group right after the command spawner runs, before anything else it does", async () => {
  const server = await readFile(new URL("../../server.js", import.meta.url), "utf8");
  assert.match(server, /await assertCommandSpawnerRuns\(\);\n(?:\s*\/\/.*\n)*\s*await assertManagedEditorGroup\(\);/u);
});
