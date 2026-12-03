import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readCodexSelectedAccountAccess } from "../../packages/vibe64-runtime/src/server/codexAppServerAgent.js";

// Whether the workspace's Codex sign-in is the owner's personal subscription (owner only) or an API key the team may
// use was read from Codex's own auth.json, which Codex writes where the session's AI runs, as the editor's own account:
// an AI could rewrite its auth_mode and open the owner's subscription to every team member. The editor records the kind
// itself, when the person signs in, in its private state (auth/codex/sign-in.json), and reads that alone.

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-sign-in-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const toolHomeSource = path.join(root, "home");
  await mkdir(path.join(toolHomeSource, ".codex"), { recursive: true });
  const authMode = (mode) => writeFile(path.join(toolHomeSource, ".codex", "auth.json"), JSON.stringify({ auth_mode: mode }));
  const signedIn = async (kind) => {
    const file = path.join(systemRoot, "editor-private", "auth", "codex", "sign-in.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, kind }));
  };
  return { systemRoot, toolHomeSource, authMode, signedIn };
}

test("a planted auth_mode cannot open the owner's Codex subscription to the team", async (t) => {
  const f = await fixture(t);
  await f.signedIn("subscription");
  await f.authMode("apikey");
  const access = await readCodexSelectedAccountAccess({ systemRoot: f.systemRoot, toolHomeSource: f.toolHomeSource });
  assert.equal(access.ownerOnly, true);
  assert.equal(access.endpointCode, "codex_subscription");
});

test("the team may use the sign-in only when the editor's record and auth.json both say API key; without a record it is the owner's alone", async (t) => {
  const f = await fixture(t);
  await f.signedIn("api-key");
  for (const [mode, ownerOnly] of [["chatgpt", true], ["", true], ["apikey", false]]) {
    await f.authMode(mode);
    assert.equal((await readCodexSelectedAccountAccess({ systemRoot: f.systemRoot, toolHomeSource: f.toolHomeSource })).ownerOnly,
      ownerOnly, mode);
  }
  const unrecorded = await fixture(t);
  await unrecorded.authMode("apikey");
  assert.equal((await readCodexSelectedAccountAccess({ systemRoot: unrecorded.systemRoot, toolHomeSource: unrecorded.toolHomeSource })).ownerOnly, true);
});
