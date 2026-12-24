// The publishing command line builds and publishes the plan the person confirms, whose steps include its release tags,
// but it creates no tag: the person tags the saved commit (and pushes the tag, which GitHub Releases needs) with their
// own Git. So `publish` refuses, before building anything, a plan whose tags are missing or on another commit, and
// `publish --dry-run` says which tags it still lacks. The package's source says 0.0.9 while the plan releases 0.1.0, so
// a run that gets past the tags stops at once in the build, with no registry involved.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { commitFiles, gitProject, temporaryFolder } from "./packagingRegistryTestTools.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../../packages/vibe64-packaging/bin/vibe64-publish.js", import.meta.url));

const STACK = `# Stack

## Components

- \`nodejs\`

## Connected development

- Nothing.

## Packaging

### Package \`sdk\`: Shop SDK

- Packer: \`npm\`
- Version from: \`package.json\`
`;

const FILES = Object.freeze({
  "genesis/stack.md": STACK,
  "package.json": `${JSON.stringify({ name: "shop-sdk", version: "0.0.9", license: "MIT", main: "index.js" }, null, 2)}\n`,
  "index.js": "export const answer = 42;\n"
});

async function publishCommand(t, project, extra = []) {
  const store = await temporaryFolder(t, "vibe64-publish-command-results-");
  const result = await run(process.execPath, [
    CLI, "publish", "--project", project, "--target", "sdk-npm=npm:sdk", "--version", "sdk=0.1.0",
    "--result-store", store, "--cache", path.join(store, "cache"), ...extra
  ], { timeout: 60_000 }).then(() => ({ code: 0, stderr: "" }), (error) => ({ code: error.code, stderr: error.stderr }));
  return { ...result, built: await readdir(store) };
}

test("publish refuses a plan whose release tag is missing or on another commit, before building, and runs once it is on the saved commit", async (t) => {
  const project = await gitProject(t, FILES);
  const first = project.commit;
  const { commit } = await commitFiles(project.root, { "README.md": "# Shop SDK\n" }, "Add a readme");
  const tag = (args) => run("git", ["-C", project.root, "tag", ...args]);

  const missing = await publishCommand(t, project.root);
  assert.equal(missing.code, 1);
  assert.equal(
    missing.stderr.trim(),
    `Tag ${commit.slice(0, 7)} with v0.1.0 first: git tag v0.1.0 ${commit}, then push it (git push <remote> v0.1.0).`
  );
  assert.deepEqual(missing.built, [], "nothing was built");

  await tag(["v0.1.0", first]);
  const elsewhere = await publishCommand(t, project.root);
  assert.equal(elsewhere.code, 1);
  assert.equal(elsewhere.stderr.trim(), `Tag v0.1.0 already points at ${first.slice(0, 7)}, not ${commit.slice(0, 7)}: choose a new version.`);
  assert.deepEqual(elsewhere.built, []);

  // A dry run checks without tags, and says which ones publishing still needs.
  const dry = await publishCommand(t, project.root, ["--dry-run"]);
  assert.match(dry.stderr, new RegExp(`^Not tagged yet: v0\\.1\\.0 points at ${first.slice(0, 7)}\\. Publishing refuses until ${commit.slice(0, 7)} carries v0\\.1\\.0\\.$`, "mu"));
  assert.match(dry.stderr, /is version 0\.0\.9 in the saved commit, not 0\.1\.0/u);

  await tag(["-f", "v0.1.0", commit]);
  const tagged = await publishCommand(t, project.root);
  assert.equal(tagged.code, 1);
  assert.match(tagged.stderr, /^shop-sdk is version 0\.0\.9 in the saved commit, not 0\.1\.0\. Save the prepared release first\.$/mu);
  assert.doesNotMatch(tagged.stderr, /^Tag /mu);
});
