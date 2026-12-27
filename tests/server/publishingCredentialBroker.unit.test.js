// The credential broker: publishing accounts in the person's keys (Add account adds one and never overwrites
// another; Replace token replaces the token of the one account it names, whatever its name became), and what a dry
// run reports and a publish proves for the release history, which the page and the AI read: only the listed facts
// survive, never a token, a local path or a field a destination adds later. The signed APK's place in the result
// store is kept apart, for downloads only. Everything lives in a temporary folder.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgeStore } from "../../packages/vibe64-packaging/src/server/keys/index.js";
import { createCredentialBroker } from "../../packages/vibe64-publishing/src/server/credentialBroker.js";

async function brokerWithKeys(t, packaging = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = createAgeStore({ directory: path.join(root, "keys"), workFactor: 10 });
  await keys.create({ passphrase: "correct horse battery staple", windowMs: 60_000 });
  return { keys, broker: createCredentialBroker({ keys, packaging, baseEnvironment: {}, tempFolder: async () => root }) };
}

// Two requests at once (a double click, two tabs) both pass the "not there yet" check before either stores its key:
// the second must be refused, never replace the first, whose install key may already sign the app.
test("two install keys for one app at once keep the first and refuse the second", async (t) => {
  let arrived = 0;
  let bothArrived;
  const gate = new Promise((resolve) => { bothArrived = resolve; });
  const packaging = {
    async generateSideloadKey({ sink }) {
      const mine = (arrived += 1);
      if (arrived === 2) bothArrived();
      await gate;
      const certificateSha256 = String(mine).repeat(64);
      await sink({ keystore: Buffer.from(`keystore ${mine}`), password: Buffer.from(`password ${mine}`), certificateSha256 });
      return { certificateSha256, algorithm: "RSA-4096" };
    }
  };
  const { keys, broker } = await brokerWithKeys(t, packaging);
  const target = { id: "phone", destination: "android-sideload", package: "notes", settings: {} };
  const outcomes = await Promise.allSettled([1, 2].map(() => broker.createSideloadKey({ target, appName: "Notes", javaHome: "/unused" })));
  const kept = outcomes.filter(({ status }) => status === "fulfilled");
  const refused = outcomes.filter(({ status }) => status === "rejected");
  assert.equal(kept.length, 1, "one install key is made");
  assert.equal(refused.length, 1, "the other request is refused");
  assert.equal(refused[0].reason.code, "vibe64_publishing_key_exists");
  assert.equal(refused[0].reason.message, "notes already has an install key.");
  const stored = JSON.parse(keys.read("android-sideload:notes").toString("utf8"));
  const entry = (await keys.status()).entries.find(({ id }) => id === "android-sideload:notes");
  assert.equal(entry.certificateSha256, kept[0].value.certificateSha256, "the key kept is the one its request reported");
  assert.equal(Buffer.from(stored.keystore, "base64").toString(), `keystore ${kept[0].value.certificateSha256[0]}`);
});

test("two accounts added under one name at once keep the first token and refuse the second", async (t) => {
  const { keys, broker } = await brokerWithKeys(t);
  const tokens = ["npm_FIRSTTOKEN", "npm_SECONDTOKEN"];
  const outcomes = await Promise.allSettled(tokens.map((token) => broker.addAccount({ kind: "npm", label: "npm", token })));
  // Each request reads the index before it stores, and either read can finish first: the first to store is kept.
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  const kept = outcomes.findIndex(({ status }) => status === "fulfilled");
  const refused = outcomes[1 - kept];
  assert.equal(refused.reason.code, "vibe64_publishing_account_exists");
  assert.match(refused.reason.message, /already have an account of this kind with this name/u);
  assert.equal(keys.read(`account:${outcomes[kept].value.id}`).toString(), tokens[kept]);
});

test("adding an account under a name its kind already has is refused, and the first account keeps its token", async (t) => {
  const { keys, broker } = await brokerWithKeys(t);
  const first = await broker.addAccount({ kind: "npm", label: "npm", address: "http://127.0.0.1:4873/", token: "npm_FIRSTTOKEN" });
  await assert.rejects(broker.addAccount({ kind: "npm", label: "npm", token: "npm_SECONDTOKEN" }), { code: "vibe64_publishing_account_exists" });
  assert.equal(keys.read(`account:${first.id}`).toString(), "npm_FIRSTTOKEN");
  assert.deepEqual((await broker.accounts()).map(({ id }) => id), [first.id]);
  const other = await broker.addAccount({ kind: "npm", label: "npm work", token: "npm_SECONDTOKEN" });
  assert.notEqual(other.id, first.id, "another name is another account");
});

test("Replace token keeps the account it names, with its name and address, and refuses one the keys no longer hold", async (t) => {
  const { keys, broker } = await brokerWithKeys(t);
  // An account added without a name has its id from its address and the name "npm account": its name no longer
  // leads back to its id.
  const account = await broker.addAccount({ kind: "npm", address: "http://127.0.0.1:4873/", token: "npm_FIRSTTOKEN" });
  assert.equal(account.label, "npm account");
  const replaced = await broker.addAccount({ replace: account.id, kind: "npm", label: account.label, token: "npm_NEWTOKEN" });
  assert.equal(replaced.id, account.id);
  assert.deepEqual((await broker.accounts()).map(({ id, label, address }) => [id, label, address]),
    [[account.id, account.label, "http://127.0.0.1:4873/"]], "no second account appears");
  assert.equal(keys.read(`account:${account.id}`).toString(), "npm_NEWTOKEN");
  await assert.rejects(broker.addAccount({ replace: "npm-gone", kind: "npm", token: "npm_NEWTOKEN" }), { code: "vibe64_publishing_account_invalid" });
});

test("a GitHub account from the GitHub CLI says gh is not installed when it is missing, and not signed in when it refuses", async (t) => {
  const { keys } = await brokerWithKeys(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-gh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const withGh = (ghCommand) => createCredentialBroker({ keys, packaging: {}, baseEnvironment: {}, tempFolder: async () => root, ghCommand });
  await assert.rejects(withGh(path.join(root, "no-gh-here")).addAccount({ kind: "github", label: "GitHub", source: "github-cli" }), {
    code: "vibe64_publishing_github_cli_missing",
    message: "The GitHub CLI (gh) is not installed on this computer. Install it and run gh auth login, or paste a token."
  });
  // A gh that runs and fails (here Node, which has no script "auth"), as gh does when nobody signed in.
  await assert.rejects(withGh(process.execPath).addAccount({ kind: "github", label: "GitHub", source: "github-cli" }), {
    code: "vibe64_publishing_github_cli_missing",
    message: "The GitHub CLI is not signed in on this computer. Run gh auth login, or paste a token."
  });
});

const redactingBroker = createCredentialBroker({ keys: {}, packaging: {}, baseEnvironment: {}, tempFolder: async () => "/unused" });

test("a dry run's report keeps only the listed facts and each file's path, size and checksum", () => {
  const report = redactingBroker.safeReport({
    destination: "npm",
    alreadyPublished: false,
    version: "1.2.0",
    diff: { added: ["index.js"] },
    token: "npm_example-token",
    userconfig: "/home/ada/.npmrc",
    command: ["npm", "publish", "--userconfig", "/home/ada/.npmrc"],
    files: [{ path: "index.js", size: 10, sha256: "sha256:a", localPath: "/home/ada/build/index.js", contents: "npm_example-token" }]
  });
  assert.deepEqual(report, {
    destination: "npm",
    alreadyPublished: false,
    version: "1.2.0",
    diff: { added: ["index.js"] },
    files: [{ path: "index.js", size: 10, sha256: "sha256:a" }]
  });
});

test("a publish outcome keeps only the listed proof, and the APK's place only as localFile", () => {
  const outcome = redactingBroker.safeOutcome({
    status: "proven",
    version: "1.2.0",
    checksum: "sha256:x",
    alreadyPublished: 0,
    startedAt: "2026-12-01T10:00:00.000Z",
    finishedAt: "2026-12-01T10:01:00.000Z",
    token: "ghp_example-token",
    proof: {
      integrity: "sha512-a",
      fileName: "notes.apk",
      certificateSha256: "ab",
      file: "/results/r-1/notes.apk",
      token: "ghp_example-token",
      output: "uploaded from /home/ada/build"
    }
  });
  assert.deepEqual(outcome, {
    status: "proven",
    version: "1.2.0",
    checksum: "sha256:x",
    alreadyPublished: false,
    startedAt: "2026-12-01T10:00:00.000Z",
    finishedAt: "2026-12-01T10:01:00.000Z",
    proof: { integrity: "sha512-a", fileName: "notes.apk", certificateSha256: "ab" },
    localFile: "/results/r-1/notes.apk"
  });
  assert.equal(redactingBroker.safeOutcome({ status: "failed" }).proof, null);
  assert.equal("localFile" in redactingBroker.safeOutcome({ status: "proven", proof: { integrity: "sha512-a" } }), false);
});
