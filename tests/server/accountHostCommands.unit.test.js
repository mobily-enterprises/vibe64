import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { installVibe64ManagedExecutionProvider } from "@local/vibe64-execution/server";

import {
  accountCommandActor,
  accountCommandRuntimes,
  hostCommandOptionsForCredentialContext,
  runDefaultHostCommand
} from "../../packages/vibe64-accounts/src/server/accountHostCommands.js";

const uid = process.getuid();
const gid = process.getgid();
const username = os.userInfo().username;

// A host's managed execution provider: it sees each account command and answers it without running anything.
function recordingProvider(t) {
  const requests = [];
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request) {
      requests.push(request);
      return { ok: true, exitCode: 0, output: "", stderr: "", stdout: "" };
    },
    async stopExecution() {
      return { ok: true, scopeEmpty: true };
    }
  });
  t.after(release);
  return requests;
}

test("an account command runs as the app only for a context that is this editor's own identity", () => {
  assert.equal(accountCommandActor(hostCommandOptionsForCredentialContext({ gid, uid, username })), "app");
  assert.equal(accountCommandActor({ hostGid: String(gid), hostUid: String(uid), username }), "app", "ids given as text");
  assert.equal(accountCommandActor({}), "app", "no user named: the editor's own command");
  assert.equal(accountCommandActor(hostCommandOptionsForCredentialContext({ gid, uid: uid + 1, username: "person" })), "owner-user");
  assert.equal(accountCommandActor(hostCommandOptionsForCredentialContext({ gid: gid + 1, uid, username: "person" })), "owner-user");
  // A named user whose ids are unknown is never taken for the editor: its command runs as that user.
  assert.equal(accountCommandActor(hostCommandOptionsForCredentialContext({ username: "person" })), "owner-user");
  assert.equal(accountCommandActor(hostCommandOptionsForCredentialContext({ ownerUserKey: "person" })), "owner-user");
});

test("gh, git and codex get their own runtimes, every other tool the operator CLIs", () => {
  assert.deepEqual(accountCommandRuntimes("gh"), ["gh", "git"]);
  assert.deepEqual(accountCommandRuntimes("git"), ["git", "gh"]);
  assert.deepEqual(accountCommandRuntimes("/path/to/codex"), ["operator-clis", "node26", "git"]);
  assert.deepEqual(accountCommandRuntimes("codex"), ["operator-clis", "node26", "git"]);
  assert.deepEqual(accountCommandRuntimes("claude"), ["operator-clis", "node26", "git", "gh"]);
});

test("the default runner refuses an empty command without starting anything", async (t) => {
  const requests = recordingProvider(t);
  for (const argv of [[], undefined, "gh auth status"]) {
    assert.deepEqual(await runDefaultHostCommand(argv), {
      exitCode: 1,
      ok: false,
      output: "No host command was provided.",
      stderr: "No host command was provided.",
      stdout: ""
    });
  }
  assert.equal(requests.length, 0);
});

test("the default runner runs the command as the app, in the context's tool home, with that tool's runtimes", async (t) => {
  const requests = recordingProvider(t);
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-account-host-commands-")));
  t.after(() => rm(home, { force: true, recursive: true }));
  const result = await runDefaultHostCommand(["gh", "auth", "status"], {
    ...hostCommandOptionsForCredentialContext({ gid, toolHomeSource: home, uid, username }),
    timeout: 5_000
  });
  assert.equal(result.ok, true, result.output);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.actor, "app");
  assert.equal(request.command, "gh");
  assert.deepEqual(request.args, ["auth", "status"]);
  assert.equal(request.cwd, home);
  assert.deepEqual(request.allowedRoots, [home]);
  assert.deepEqual(request.runtimes, ["gh", "git"]);
  assert.equal(request.envPolicy, "auth");
  assert.equal(request.purpose, "account");
  assert.equal(request.mode, "capture");
  assert.equal(request.timeout, 5_000);
  assert.deepEqual([request.credentialHome.home, request.credentialHome.uid, request.credentialHome.gid,
    request.credentialHome.username], [home, uid, gid, username]);
});
