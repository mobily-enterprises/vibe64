// What the Packages page says when something fails: a fault of this computer is a plain sentence at status 500 (its own
// words go to the log), a phone target added again finds the install key its predecessor left instead of being refused
// for it, one damaged release record leaves the rest of the history readable, and a package whose version could not be
// read offers one first-release choice instead of three that name the same version.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { projectContextStorage } from "../../packages/vibe64-core/src/server/practiceContext.js";
import { publishingStatusCode } from "../../packages/vibe64-publishing/src/server/publishingError.js";
import { versionSuggestions } from "../../packages/vibe64-publishing/src/server/releaseRecords.js";
import { createPublishingService } from "../../packages/vibe64-publishing/src/server/service.js";
import { createReleaseHistoryStore } from "../../packages/vibe64-publishing/src/server/state/releaseHistoryStore.js";
import { gitProject, temporaryFolder } from "./packagingRegistryTestTools.js";

const CERTIFICATE = "ab".repeat(32);
const STACK = `# Stack

## Components

- \`nodejs\`

## Connected development

- Nothing.

## Packaging

### Package \`web\`: Notes web

- Packer: \`web-bundle\`
- Build \`Build\`: \`npm\` \`run\` \`build\`
- Output: \`dist\`

### Package \`app\`: Notes

- Packer: \`capacitor\`
- Content: package \`web\`
- Platforms: \`android\`
- Id: \`com.example.notes\`
- Name: \`Notes\`
- Icon: \`icon.png\`
- Version from: \`package.json\`
`;

async function publishingFor(t, { readProject, logger = silentLogger } = {}) {
  const root = await temporaryFolder(t, "vibe64-publishing-quality-");
  const project = await gitProject(t, {
    "genesis/stack.md": STACK,
    "package.json": `${JSON.stringify({ name: "notes", version: "1.0.0" }, null, 2)}\n`
  });
  const roots = Object.fromEntries(["personalRoot", "toolchainsRoot", "cacheRoot", "tempRoot"].map((name) => [name, path.join(root, name)]));
  // The keys' plain index lists the install key a removed phone target left behind; no secret value is read here.
  await mkdir(path.join(roots.personalRoot, "keys"), { recursive: true });
  await writeFile(path.join(roots.personalRoot, "keys", "keys-index.json"), JSON.stringify({
    contract: "vibe64.publishing-keys-index.v1",
    entries: [{ id: "android-sideload:app", kind: "android-sideload-key", label: "Install key for Notes", certificateSha256: CERTIFICATE, package: "app", createdAt: "2026-12-01T00:00:00.000Z" }],
    recoveryKit: null
  }));
  const publishing = createPublishingService({
    env: {},
    logger,
    project: { readCurrentProject: readProject || (async () => ({ repositoryMode: "local_source", repository: { defaultBranch: "main" }, sourceRoot: project.root })) },
    sourceEditor: {},
    roots,
    runCommand: async () => { throw new Error("These checks run no command."); }
  });
  const context = { projectRuntimeRoot: path.join(root, "runtime") };
  return (operation, input) => projectContextStorage.run(context, () => publishing[operation](input));
}

test("a fault of this computer is a plain sentence at status 500, logged with its own words, while a refusal keeps its words", async (t) => {
  const logged = [];
  const logger = { ...silentLogger, error: (fields, message) => logged.push({ fields, message }) };
  const publish = await publishingFor(t, {
    logger,
    readProject: async () => { throw Object.assign(new Error("EACCES: permission denied, open '/var/lib/editor/targets.json'"), { code: "EACCES" }); }
  });
  const fault = await publish("runChecks", {});
  assert.equal(fault.ok, false);
  assert.equal(fault.code, "vibe64_publishing_failed");
  assert.doesNotMatch(fault.error, /EACCES|\/var\/lib/u, "the person never reads a system error or a path");
  assert.match(fault.error, /Try again/u);
  assert.equal(publishingStatusCode(fault), 500);
  assert.equal(logged.length, 1);
  assert.match(logged[0].fields.error.message, /EACCES/u, "the log keeps what happened");

  const refusal = await publish("updateTarget", { targetId: "nowhere", account: "npm-main" });
  assert.deepEqual([refusal.ok, refusal.code, refusal.error], [false, "vibe64_publishing_target_missing", "There is no target nowhere."]);
  assert.equal(publishingStatusCode(refusal), 404);
});

test("a phone target added again takes the install key its predecessor left, instead of being refused for a key it cannot see", async (t) => {
  const publish = await publishingFor(t);
  const added = await publish("addTarget", { package: "app", destination: "android-sideload" });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.target.settings.certificateSha256, undefined, "a new target has no fingerprint of its own");

  const created = await publish("createInstallKey", { targetId: added.target.id });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.key.certificateSha256, CERTIFICATE);

  const state = await publish("readState", {});
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.targets.find(({ id }) => id === added.target.id).installKey.exists, true, "the page now sees the key");
});

test("one damaged release record leaves the rest of the history readable, and is logged once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-damaged-record-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warnings = [];
  const history = createReleaseHistoryStore({ runtimeRoot: root, logger: { warn: (fields, message) => warnings.push({ fields, message }) } });
  const first = await history.create({ kind: "release" });
  const second = await history.create({ kind: "dry-run" });
  const damagedId = "r-20261201-100000-abcdef";
  await writeFile(path.join(history.directory, `${damagedId}.json`), "{ \"id\": \"r-20261201-10");
  const reader = createReleaseHistoryStore({ runtimeRoot: root, logger: { warn: (fields, message) => warnings.push({ fields, message }) } });

  assert.deepEqual((await reader.list()).map(({ id }) => id).sort(), [first.id, second.id].sort());
  await reader.list();
  assert.equal(warnings.length, 1, "each damaged record is said once, not on every refresh");
  assert.equal(warnings[0].fields.releaseId, damagedId);
});

test("a package with no readable version offers one first-release choice, and one with a version offers three different bumps", () => {
  assert.deepEqual(versionSuggestions(null), [{ kind: "first release", version: "0.1.0" }]);
  assert.deepEqual(versionSuggestions("not a version"), [{ kind: "first release", version: "0.1.0" }]);
  assert.deepEqual(versionSuggestions("1.2.3"), [
    { kind: "patch", version: "1.2.4" },
    { kind: "minor", version: "1.3.0" },
    { kind: "major", version: "2.0.0" }
  ]);
});
