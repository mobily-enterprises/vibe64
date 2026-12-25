import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GITHUB_ACCOUNT_MODE_USER } from "@local/vibe64-execution/server";
import { readGithubStatus } from "../../packages/vibe64-accounts/src/server/githubAccountStatus.js";

const UNANSWERED = "GitHub could not be checked. Choose Refresh to try again.";

async function statusWhen(t, { gh, previousGithub = null }) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-github-unanswered-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  return readGithubStatus({
    githubContext: { accountMode: GITHUB_ACCOUNT_MODE_USER, username: "tony" },
    previousGithub,
    systemRoot,
    runHostToolCommand: async (args = []) => {
      if (args[0] === "gh") return gh;
      if (args.includes("credential.helper")) return { ok: true, stdout: "!/usr/bin/gh auth git-credential" };
      if (args.at(-1) === "user.name") return { ok: true, stdout: "Tony" };
      if (args.at(-1) === "user.email") return { ok: true, stdout: "tony@example.test" };
      throw new Error(`Unexpected host command: ${args.join(" ")}`);
    }
  });
}

const REMEMBERED = { login: "octocat", id: 1 };

test("a gh that could not reach GitHub is unanswered: not signed out, no Reconnect, whoever was linked is kept", async t => {
  const offline = { ok: false, output: "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com" };
  for (const previousGithub of [null, REMEMBERED]) {
    const status = await statusWhen(t, { gh: offline, previousGithub });
    assert.equal(status.connected, false);
    assert.equal(status.message, UNANSWERED);
    assert.equal(status.code, "vibe64_github_status_unanswered");
    assert.notEqual(status.status, "reconnect_required");
    assert.doesNotMatch(status.message, /Reconnect/u);
  }
});

test("a gh that says nobody is logged in is signed out, and a rejected token needs Reconnect", async t => {
  const signedOut = await statusWhen(t, { gh: { ok: false, output: "You are not logged into any GitHub hosts. To log in, run: gh auth login" } });
  assert.equal(signedOut.connected, false);
  assert.match(signedOut.message, /not authenticated.*Reconnect GitHub/su);

  const rejected = await statusWhen(t, {
    gh: { ok: false, output: "github.com\n  X Failed to log in to github.com account octocat (keyring)\n  - The token in keyring is invalid." },
    previousGithub: REMEMBERED
  });
  assert.equal(rejected.status, "reconnect_required");
  assert.match(rejected.message, /Reconnect GitHub/u);
});
