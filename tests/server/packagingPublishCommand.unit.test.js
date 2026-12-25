// The publishing command line builds and publishes the plan the person confirms, whose steps include its release tags,
// but it creates no tag: the person tags the saved commit (and pushes the tag, which GitHub Releases needs) with their
// own Git. So `publish` refuses, before building anything, a plan whose tags are missing or on another commit, and
// `publish --dry-run` says which tags it still lacks. The package's source says 0.0.9 while the plan releases 0.1.0, so
// a run that gets past the tags stops at once in the build, with no registry involved.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { canaryFiles } from "./packagingAndroidTestTools.js";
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

// What a person reads when the command fails: the failing tool's own words under the message (and in --json, the code
// and details), a line for each long step, and Git's refusals in plain words.
async function cli(args) {
  return run(process.execPath, [CLI, ...args], { timeout: 60_000 }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr })
  );
}

const BREAKING_STACK = STACK.replace(
  "- Version from: `package.json`",
  "- Version from: `package.json`\n- Build `Make the files`: `node` `-e` `console.error(\"boom-detail\");process.exit(3)`"
);

test("a failed build says what the tool printed, and a build says it has started", async (t) => {
  const project = await gitProject(t, { ...FILES, "genesis/stack.md": BREAKING_STACK });
  const store = await temporaryFolder(t, "vibe64-publish-command-failure-");
  const args = ["build", "sdk", "--project", project.root, "--result-store", store, "--cache", path.join(store, "cache")];

  const failed = await cli(args);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^Building sdk\.\.\.$/mu);
  assert.match(failed.stderr, /^Make the files failed with exit code 3\.\nboom-detail$/mu, "the tool's own output follows the message");

  const json = await cli([...args, "--json"]);
  const { error } = JSON.parse(json.stderr.split("\n").find((line) => line.startsWith("{")));
  assert.equal(error.code, "VIBE64_PUBLISH_BUILD_FAILED");
  assert.equal(error.message, "Make the files failed with exit code 3.");
  assert.match(error.details.output, /boom-detail/u);
});

test("a folder that is no repository, or a commit that does not exist, is said in plain words", async (t) => {
  const folder = await temporaryFolder(t, "vibe64-publish-command-nogit-");
  const none = await cli(["plan", "--project", folder]);
  assert.equal(none.code, 1);
  assert.equal(none.stderr.trim(), `${folder} is not a Git repository. Run this inside the project, or pass --project <path>.`);

  const project = await gitProject(t, FILES);
  const unknown = await cli(["plan", "--project", project.root, "--commit", "no-such-revision"]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stderr.trim(), `There is no saved commit named no-such-revision in ${project.root}. Save the project first, or pass --commit <revision>.`);
  assert.doesNotMatch(none.stderr + unknown.stderr, /Command failed/u);
});

test("keygen keeps a key that exists, before it makes another", async (t) => {
  const project = await gitProject(t, canaryFiles());
  const out = await temporaryFolder(t, "vibe64-publish-command-keys-");
  await writeFile(path.join(out, "app-sideload.p12"), "the key in use");
  const kept = await cli(["keygen", "app", "--project", project.root, "--out", out]);
  assert.equal(kept.code, 1);
  assert.equal(kept.stderr.trim(), `${path.join(out, "app-sideload.p12")} already exists. Keep it, since phones accept updates only with that key, or choose another --out folder.`);
  assert.equal(await readFile(path.join(out, "app-sideload.p12"), "utf8"), "the key in use");

  // Only the password is left: the key store is not written beside it either.
  await rm(path.join(out, "app-sideload.p12"));
  await writeFile(path.join(out, "app-sideload.password"), "the password in use");
  const half = await cli(["keygen", "app", "--project", project.root, "--out", out]);
  assert.equal(half.code, 1);
  assert.match(half.stderr, /app-sideload\.password already exists\. Keep it/u);
  assert.deepEqual(await readdir(out), ["app-sideload.password"]);
});
