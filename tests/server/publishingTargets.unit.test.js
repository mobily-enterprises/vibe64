// Adding and changing a target on the Packages page, through the publishing service with a real saved project: a
// target is refused for a package Packaging does not declare, a destination that cannot take its packer, an account
// of another kind, or GitHub Releases without a GitHub remote; changing its account takes that account's registry.
// An install key belongs only to an Install on my phone target.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { projectContextStorage } from "../../packages/vibe64-core/src/server/practiceContext.js";
import { createPublishingService } from "../../packages/vibe64-publishing/src/server/service.js";
import { gitProject, temporaryFolder } from "./packagingRegistryTestTools.js";

const STACK = `# Stack

## Components

- \`nodejs\`

## Connected development

- Nothing.

## Packaging

### Package \`sdk\`: Notes SDK

- Packer: \`npm\`
- Version from: \`package.json\`
`;

const ACCOUNTS = [
  { id: "account:npm-main", kind: "account", label: "npm main", accountKind: "npm", address: "http://127.0.0.1:4873/" },
  { id: "account:npm-mirror", kind: "account", label: "npm mirror", accountKind: "npm", address: "http://127.0.0.1:4874/" },
  { id: "account:github-main", kind: "account", label: "GitHub", accountKind: "github", address: "" }
];

async function publishingFor(t) {
  const root = await temporaryFolder(t, "vibe64-publishing-targets-");
  const project = await gitProject(t, {
    "genesis/stack.md": STACK,
    "package.json": `${JSON.stringify({ name: "notes-sdk", version: "1.2.0" }, null, 2)}\n`
  });
  const roots = Object.fromEntries(["personalRoot", "toolchainsRoot", "cacheRoot", "tempRoot"].map((name) => [name, path.join(root, name)]));
  // The accounts as the keys' plain index lists them; no secret value is read here.
  await mkdir(path.join(roots.personalRoot, "keys"), { recursive: true });
  await writeFile(path.join(roots.personalRoot, "keys", "keys-index.json"), JSON.stringify({
    contract: "vibe64.publishing-keys-index.v1",
    entries: ACCOUNTS.map((entry) => ({ ...entry, createdAt: "2026-12-01T00:00:00.000Z" })),
    recoveryKit: null
  }));
  const publishing = createPublishingService({
    env: {},
    logger: silentLogger,
    project: { readCurrentProject: async () => ({ repositoryMode: "local_source", repository: { defaultBranch: "main" }, sourceRoot: project.root }) },
    sourceEditor: {},
    roots,
    runCommand: async () => { throw new Error("Targets run no command."); }
  });
  const context = { projectRuntimeRoot: path.join(root, "runtime") };
  return (operation, input) => projectContextStorage.run(context, () => publishing[operation](input));
}

test("a target is refused for what cannot publish it, and changing its account takes that account's registry", async (t) => {
  const publish = await publishingFor(t);
  const refusal = async (operation, input) => {
    const result = await publish(operation, input);
    assert.equal(result.ok, false, JSON.stringify(result));
    return result.code;
  };

  assert.equal(await refusal("addTarget", { package: "app", destination: "npm", account: "npm-main" }), "vibe64_publishing_package_missing");
  assert.equal(await refusal("addTarget", { package: "sdk", destination: "pypi", account: "npm-main" }), "vibe64_publishing_target_packer_unsupported");
  assert.equal(await refusal("addTarget", { package: "sdk", destination: "npm" }), "vibe64_publishing_target_account_missing");
  assert.equal(await refusal("addTarget", { package: "sdk", destination: "npm", account: "github-main" }), "vibe64_publishing_target_account_missing",
    "an account of another kind never signs in to npm");
  assert.equal(await refusal("addTarget", { package: "sdk", destination: "github-releases", account: "github-main" }),
    "vibe64_publishing_github_remote_missing");

  const added = await publish("addTarget", { package: "sdk", destination: "npm", account: "npm-main", channel: "latest" });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.target.settings.registry, "http://127.0.0.1:4873/", "the registry is the account's own");

  assert.equal(await refusal("updateTarget", { targetId: added.target.id, account: "github-main" }), "vibe64_publishing_target_account_missing");
  assert.equal(await refusal("updateTarget", { targetId: "sdk-nowhere", account: "npm-main" }), "vibe64_publishing_target_missing");
  const changed = await publish("updateTarget", { targetId: added.target.id, account: "npm-mirror" });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.deepEqual([changed.target.account, changed.target.settings.registry], ["npm-mirror", "http://127.0.0.1:4874/"],
    "a new account publishes to its own registry, never the old account's");

  assert.equal(await refusal("createInstallKey", { targetId: added.target.id }), "vibe64_publishing_install_keys_target_invalid");
});

// 24 Dec 2026: a target's settings were taken from the request as they came, so whoever could add a target chose the
// registry or API address the account's token went to, the read-back address the editor fetched, and the sign-in user,
// for whoever published it next. A target's addresses are its account's; a person chooses only the destination's own
// values (npm's access, PyPI's instance).
test("a target added takes no address, command or sign-in from the request, only the destination's own choices", async (t) => {
  const publish = await publishingFor(t);
  for (const settings of [
    { registry: "http://169.254.169.254/latest/" },
    { api: "http://attacker.example/" },
    { npm: "sh" },
    { gh: "sh" },
    { access: "everyone" },
    { username: "someone-else" }
  ]) {
    const result = await publish("addTarget", { package: "sdk", destination: "npm", account: "npm-main", settings });
    assert.equal(result.ok, false, JSON.stringify(settings));
    assert.equal(result.code, "vibe64_publishing_target_setting_refused", JSON.stringify(settings));
  }
  const added = await publish("addTarget", { package: "sdk", destination: "npm", account: "npm-main", settings: { access: "public" } });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.target.settings, { access: "public", registry: "http://127.0.0.1:4873/" }, "the registry is still the account's own");
});
