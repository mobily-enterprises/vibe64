import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actsAsWorkspaceOwner, noPersonIsLocalOwner } from "@local/vibe64-core/server/actionContext";
import { canUseVibe64Assistant } from "@local/vibe64-runtime/shared";
import { needsMainChatApproval } from "@local/vibe64-runtime/shared/assistantRouting";
import { createAssistantGuardedEnvSaves } from "../../packages/vibe64-project/src/server/assistantEnvSecrets.js";
import { configureEditor } from "./editorOwnerContext.js";

// Who a caller with no signed-in person is, decided in one place (actsAsWorkspaceOwner, beside the action policy in
// packages/vibe64-core/src/server/actionContext.js): the standalone editor's one person, and on a host with people
// nobody. Owner checks in services once granted the owner to `!user || user.role === "owner"`, or refused only
// `user && user.role !== "owner"`, so a request, job or internal call that reached them with no person acted as the
// owner. This proves the rule and reads every source file, refusing either shape anywhere else.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE_FOLDERS = Object.freeze(["bin", "packages", "server", "src", "tooling"]);
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules", "tests"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts|vue)$/u;
const NAME = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*`;
const OWNER = String.raw`\s*\??\.\s*role\s*`;
const Q = "[\"'`]";
const NO_PERSON_IS_OWNER = new RegExp([
  // `!user || user.role === "owner"`: no person grants the owner.
  String.raw`!\s*(${NAME})\s*\|\|\s*\1${OWNER}===\s*${Q}owner${Q}`,
  // `user && user.role !== "owner"`: only a person is refused, so no person passes as the owner.
  String.raw`(?<![\w$.])(${NAME})\s*&&\s*\2${OWNER}!==\s*${Q}owner${Q}`
].join("|"), "gu");
// Hand-offs, each still to move to actsAsWorkspaceOwner with its callers; the list only shrinks, and is empty: the
// shared routing and access helpers take the server's decision (`owner`) and otherwise grant only a signed-in owner.
const PENDING = Object.freeze({});

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

// Only named, never created: configuring the editor touches no disk.
const EDITOR_ROOTS = path.join(os.tmpdir(), "vibe64-no-person-owner-rule-editor");
const OWNER_USER = Object.freeze({ username: "ana", role: "owner" });
const MEMBER_USER = Object.freeze({ username: "bea", role: "member" });

test("a caller with no signed-in person is the owner only on the standalone editor", () => {
  configureEditor(EDITOR_ROOTS, { standalone: false });
  assert.equal(noPersonIsLocalOwner(), false);
  assert.deepEqual([null, undefined, MEMBER_USER, OWNER_USER].map(actsAsWorkspaceOwner), [false, false, false, true]);

  configureEditor(EDITOR_ROOTS, { standalone: true });
  assert.equal(noPersonIsLocalOwner(), true);
  assert.deepEqual([null, undefined, MEMBER_USER, OWNER_USER].map(actsAsWorkspaceOwner), [true, true, false, true],
    "a signed-in member is still a member on the standalone editor");
});

test("the shared AI routing and access helpers make no person the owner only by the server's decision", () => {
  const personal = { available: true, ownerOnly: true, connectionIdentity: "owner-plan" };
  assert.deepEqual([null, undefined, MEMBER_USER, OWNER_USER].map((user) => canUseVibe64Assistant(personal, user)),
    [false, false, false, true]);
  assert.equal(canUseVibe64Assistant(personal, null, { owner: true }), true, "actsAsWorkspaceOwner's standalone editor");
  assert.equal(canUseVibe64Assistant(personal, OWNER_USER, { owner: false }), false);
  assert.deepEqual([null, MEMBER_USER, OWNER_USER].map((user) => needsMainChatApproval("senior", user)), [true, true, false]);
  assert.equal(needsMainChatApproval("senior", null, { owner: true }), false);
});

test("an Env save that is not the person's own request never carries a secret value", async () => {
  const saved = [];
  const envSaves = createAssistantGuardedEnvSaves({ async saveEnvUserValues(input) { saved.push(input); return { ok: true }; } });
  const values = { STRIPE_API_KEY: { value: "private-key-value" }, PLAIN: { value: "plain", secret: false } };
  for (const context of [
    null,
    { channel: "automation" },
    { channel: "internal" },
    { channel: "api", colleague: { clientId: "browser-1" } },
    { channel: "api", orchestrator: { client: "outside-agent" } }
  ]) {
    const refused = await envSaves.save({ values }, { context });
    assert.equal(refused.code, "vibe64_env_secret_by_request", JSON.stringify(context));
    assert.doesNotMatch(JSON.stringify(refused), /private-/u);
  }
  assert.equal(saved.length, 0, "nothing reached the store");
  assert.equal((await envSaves.save({ values: { PLAIN: values.PLAIN } }, { context: { channel: "internal" } })).ok, true,
    "a value that is not secret is saved from any caller");
  assert.equal((await envSaves.save({ values }, { context: { channel: "api" } })).ok, true, "the person's own Env page saves it");
  assert.equal(saved.length, 2);
});

test("only actsAsWorkspaceOwner decides that a caller with no person is the owner", async () => {
  const self = path.relative(REPO_ROOT, fileURLToPath(import.meta.url)).split(path.sep).join("/");
  const found = {};
  for (const folder of SOURCE_FOLDERS) {
    for (const file of await sourceFiles(path.join(REPO_ROOT, folder))) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      if (relative === self) continue;
      const count = [...(await readFile(file, "utf8")).matchAll(NO_PERSON_IS_OWNER)].length;
      if (count) found[relative] = count;
    }
  }
  assert.deepEqual(found, PENDING, "every other owner check asks actsAsWorkspaceOwner");
});
