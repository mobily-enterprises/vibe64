import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { npmPacker } from "../../packages/vibe64-packaging/src/server/packers/npm/index.js";
import {
  __testables,
  pruneResultStore,
  publishTarget,
  runBuildStage,
  runPackagingTool,
  withStageCredentials
} from "../../packages/vibe64-packaging/src/server/stages.js";

const { BUILD_ENVIRONMENT_PASSTHROUGH, KEPT_BUILDS_PER_PACKAGE } = __testables;

const PLAN_HASH = `sha256:${"c".repeat(64)}`;
const TOKEN = "npm_SECRETvalue0123456789";

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-stages-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await mkdir(source, { recursive: true });
  return { root, source, store: path.join(root, "results") };
}

const exists = (file) => stat(file).then(() => true, () => false);

function buildInput({ source, store }, overrides = {}) {
  return {
    planHash: PLAN_HASH,
    packageId: "sdk",
    steps: [{
      label: "Pack",
      argv: [process.execPath, "-e", "require('fs').writeFileSync('sdk-1.0.0.tgz', 'tarball:' + process.env.BUILD_FLAVOUR)"],
      cwd: source
    }],
    outputs: [path.join(source, "sdk-1.0.0.tgz")],
    environment: [{ name: "BUILD_FLAVOUR", value: "release" }],
    resultStore: store,
    allowedRoots: [source],
    baseEnvironment: {
      PATH: process.env.PATH,
      HOME: "/home/person",
      LANG: "C.UTF-8",
      NPM_TOKEN: TOKEN,
      NODE_AUTH_TOKEN: TOKEN,
      GITHUB_TOKEN: TOKEN,
      GH_TOKEN: TOKEN,
      TWINE_PASSWORD: TOKEN,
      npm_config__authToken: TOKEN,
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      VIBE64_SESSION_SECRET: TOKEN
    },
    ...overrides
  };
}

test("Stage 1 runs with no credential in its environment or argv and snapshots checksummed artifacts", async (t) => {
  const paths = await workspace(t);
  const calls = [];
  const built = await runBuildStage(buildInput(paths), {
    runCommand: async (request) => {
      calls.push(request);
      return runPackagingTool(request);
    }
  });
  assert.equal(calls.length, 1);
  const [{ env, args, command }] = calls;
  const allowed = new Set([
    ...BUILD_ENVIRONMENT_PASSTHROUGH, "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "npm_config_userconfig", "npm_config_cache", "GIT_TERMINAL_PROMPT", "CI", "BUILD_FLAVOUR"
  ]);
  for (const name of Object.keys(env)) assert.ok(allowed.has(name), `unexpected build env ${name}`);
  assert.ok(![command, ...args, ...Object.values(env)].some((value) => value.includes(TOKEN)));
  assert.notEqual(env.HOME, "/home/person");
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(await exists(env.HOME), false, "the throwaway build HOME is removed");

  assert.equal(built.reused, false);
  assert.equal(built.manifest.contract, "vibe64.publish-artifacts.v1");
  assert.deepEqual(built.manifest.files.map(({ path: file, size }) => [file, size]), [["sdk-1.0.0.tgz", "tarball:release".length]]);
  assert.match(built.manifest.files[0].sha256, /^sha256:[0-9a-f]{64}$/u);
  assert.match(built.digest, /^sha256:[0-9a-f]{64}$/u);
  const stored = path.join(built.directory, "files", "sdk-1.0.0.tgz");
  assert.equal(await readFile(stored, "utf8"), "tarball:release");
  assert.equal((await stat(stored)).mode & 0o777, 0o444);
});

test("Stage 1 refuses credential-shaped build Environment and paths outside its roots", async (t) => {
  const paths = await workspace(t);
  const never = async () => assert.fail("no command may run");
  await assert.rejects(
    runBuildStage(buildInput(paths, { environment: [{ name: "NPM_TOKEN", value: "x" }] }), { runCommand: never }),
    (error) => error.code === "VIBE64_PUBLISH_CREDENTIAL_IN_BUILD"
  );
  await assert.rejects(
    runBuildStage(buildInput(paths, { outputs: [path.join(paths.root, "elsewhere.tgz")] }), { runCommand: never }),
    (error) => error.code === "VIBE64_PUBLISH_STAGE_PATH_OUTSIDE"
  );
  await assert.rejects(
    runBuildStage(buildInput(paths), { runCommand: async () => ({ ok: false, exitCode: 1, stderr: "boom" }) }),
    (error) => error.code === "VIBE64_PUBLISH_BUILD_FAILED" && error.details.output === "boom"
  );
  assert.equal(await exists(path.join(paths.store, "c".repeat(64), "sdk")), false, "a failed build leaves no artifacts");
});

test("Stage 1 makes its throwaway HOME in the caller's temporary folder, and removes it", async (t) => {
  // A caller that owns its temporary folder can tell its own leftovers from another run's.
  const paths = await workspace(t);
  const tempRoot = path.join(paths.root, "temp");
  await mkdir(tempRoot);
  const homes = [];
  await runBuildStage(buildInput(paths, { tempRoot }), {
    runCommand: async (request) => {
      homes.push(request.env.HOME);
      return runPackagingTool(request);
    }
  });
  assert.equal(homes.length, 1);
  assert.equal(path.dirname(homes[0]), tempRoot);
  assert.match(path.basename(homes[0]), /^vibe64-build-home-/u);
  assert.equal(await exists(homes[0]), false, "the throwaway build HOME is removed");
});

test("a completed build is reused; changed bytes are refused", async (t) => {
  const paths = await workspace(t);
  const first = await runBuildStage(buildInput(paths));
  const again = await runBuildStage(buildInput(paths), { runCommand: async () => assert.fail("must not rebuild") });
  assert.equal(again.reused, true);
  assert.equal(again.digest, first.digest);

  const stored = path.join(first.directory, "files", "sdk-1.0.0.tgz");
  await chmod(stored, 0o644);
  await writeFile(stored, "tampered");
  await assert.rejects(runBuildStage(buildInput(paths)), (error) => error.code === "VIBE64_PUBLISH_ARTIFACT_CHANGED");
});

test("Stage 2 credentials are private temp files or stdin, removed on success and on throw", async (t) => {
  const paths = await workspace(t);
  const specs = [
    { id: "npmrc", label: "npm token", delivery: "file" },
    { id: "keystore-password", label: "Key password", delivery: "stdin" }
  ];
  const obtained = [];
  const obtainCredential = async (spec) => {
    obtained.push(spec.id);
    return spec.id === "npmrc" ? `//registry.npmjs.org/:_authToken=${TOKEN}\n` : Buffer.from("hunter2");
  };
  let seen;
  const result = await withStageCredentials({ credentials: specs, obtainCredential, tempRoot: paths.root }, async (credentials) => {
    seen = credentials;
    assert.equal((await stat(path.dirname(credentials.files.npmrc))).mode & 0o777, 0o700);
    assert.equal((await stat(credentials.files.npmrc)).mode & 0o777, 0o600);
    assert.match(await readFile(credentials.files.npmrc, "utf8"), /_authToken=/u);
    assert.equal(credentials.stdin["keystore-password"].toString(), "hunter2");
    return "uploaded";
  });
  assert.equal(result, "uploaded");
  assert.deepEqual(obtained, ["npmrc", "keystore-password"]);
  assert.equal(await exists(path.dirname(seen.files.npmrc)), false);
  assert.ok(seen.stdin["keystore-password"].every((byte) => byte === 0), "stdin buffers are zeroed");

  let thrownDirectory;
  await assert.rejects(withStageCredentials({ credentials: specs, obtainCredential, tempRoot: paths.root }, async (credentials) => {
    thrownDirectory = path.dirname(credentials.files.npmrc);
    throw new Error("upload failed");
  }), /upload failed/u);
  assert.equal(await exists(thrownDirectory), false);

  await assert.rejects(
    withStageCredentials({ credentials: specs, tempRoot: paths.root }, async () => assert.fail("no credentials")),
    (error) => error.code === "VIBE64_PUBLISH_CREDENTIAL_MISSING"
  );
});

// Git refuses a missing repository before it reads its input. With more input
// than a pipe holds, the write is still pending when Git exits and fails with
// EPIPE, which once ended the server instead of failing the command.
test("a tool that exits before reading its input fails with its own exit status and stderr", async (t) => {
  const paths = await workspace(t);
  const result = await runPackagingTool({
    command: "git",
    args: ["update-ref", "--stdin"],
    cwd: paths.root,
    env: { PATH: process.env.PATH, GIT_DIR: path.join(paths.root, "missing.git") },
    stdin: Buffer.alloc(4 * 1024 * 1024, "verify refs/heads/main 0000000000000000000000000000000000000000\n")
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 128);
  assert.match(result.stderr, /not a git repository/u);
  assert.equal(result.error, undefined);
});

function fakeDestination({ published = null } = {}) {
  const state = { published, uploads: 0 };
  return {
    state,
    destination: {
      id: "npm",
      label: "npm",
      credentials: [{ id: "npmrc", label: "npm token", delivery: "file" }],
      readBackCredentials: () => [],
      async readBack() {
        return state.published ? { published: true, checksum: state.published, proof: { url: "https://registry.example/sdk/1.0.0" } } : { published: false };
      },
      async upload({ artifacts, credentials }) {
        assert.ok(credentials.files.npmrc);
        state.uploads += 1;
        state.published = artifacts.digest;
        return { ok: true };
      }
    }
  };
}

test("publishing is proven by read-back, idempotent for identical bytes, and refuses a different checksum", async (t) => {
  const paths = await workspace(t);
  const artifacts = await runBuildStage(buildInput(paths));
  const target = { id: "sdk-npm" };
  const obtainCredential = async () => "token-file";

  const { destination, state } = fakeDestination();
  const proven = await publishTarget({ baseEnvironment: process.env, destination, target, version: "1.0.0", artifacts, obtainCredential, tempRoot: paths.root });
  assert.equal(proven.status, "proven");
  assert.equal(proven.alreadyPublished, false);
  assert.equal(proven.checksum, artifacts.digest);
  assert.deepEqual(proven.proof, { url: "https://registry.example/sdk/1.0.0" });
  assert.equal(state.uploads, 1);

  // Resuming with the recorded result does nothing at all.
  const resumed = await publishTarget({ baseEnvironment: process.env, destination, target, version: "1.0.0", artifacts, previous: proven, obtainCredential: async () => assert.fail("no credential needed") });
  assert.equal(resumed, proven);

  // A fresh run against a registry that already has these exact bytes succeeds without uploading.
  const again = await publishTarget({ baseEnvironment: process.env, destination, target, version: "1.0.0", artifacts, obtainCredential: async () => assert.fail("no credential needed") });
  assert.equal(again.status, "proven");
  assert.equal(again.alreadyPublished, true);
  assert.equal(state.uploads, 1);

  const conflicting = fakeDestination({ published: `sha256:${"d".repeat(64)}` });
  await assert.rejects(
    publishTarget({ baseEnvironment: process.env, destination: conflicting.destination, target, version: "1.0.0", artifacts, obtainCredential }),
    (error) => error.code === "VIBE64_PUBLISH_VERSION_CONFLICT" && error.details.expected === artifacts.digest
  );
  assert.equal(conflicting.state.uploads, 0);

  const silent = fakeDestination();
  silent.destination.upload = async () => ({ ok: true });
  await assert.rejects(
    publishTarget({ baseEnvironment: process.env, destination: silent.destination, target, version: "1.0.0", artifacts, obtainCredential, tempRoot: paths.root }),
    (error) => error.code === "VIBE64_PUBLISH_NOT_PROVEN"
  );

  const stored = path.join(artifacts.directory, "files", "sdk-1.0.0.tgz");
  await chmod(stored, 0o644);
  await writeFile(stored, "swapped");
  await assert.rejects(
    publishTarget({ baseEnvironment: process.env, destination: fakeDestination().destination, target, version: "1.0.0", artifacts, obtainCredential }),
    (error) => error.code === "VIBE64_PUBLISH_ARTIFACT_CHANGED"
  );
});

test("Stage 1 snapshots its outputs only from inside its roots, never through a link out of them", async (t) => {
  const paths = await workspace(t);
  const outside = path.join(paths.root, "private");
  await mkdir(outside);
  await writeFile(path.join(outside, "app.bin"), "SECRET");
  const linkStep = (target, name) => ({
    label: "Link",
    argv: [process.execPath, "-e", `require('fs').symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(name)})`],
    cwd: paths.source
  });
  const built = await runBuildStage(buildInput(paths, {
    steps: [linkStep(outside, "dist")],
    outputs: [path.join(paths.source, "dist", "app.bin")]
  }), { runCommand: runPackagingTool }).catch((error) => error);
  const stored = built.directory ? await readFile(path.join(built.directory, "files", "app.bin"), "utf8") : "";
  assert.notEqual(stored, "SECRET", "Stage 1 took a file from outside its roots into the artifacts");
  assert.equal(built.code, "vibe64_path_outside_root");
  // An output that is itself a link, or a folder holding one, is still no regular file, even to a file inside.
  for (const [planHash, steps, output] of [
    [`sha256:${"d".repeat(64)}`, [linkStep("source-file.txt", "linked.bin")], "linked.bin"],
    [`sha256:${"e".repeat(64)}`, [{
      label: "Folder",
      argv: [process.execPath, "-e", "const fs = require('fs'); fs.mkdirSync('out'); fs.symlinkSync('../source-file.txt', 'out/inner.txt')"],
      cwd: paths.source
    }], "out"]
  ]) {
    await writeFile(path.join(paths.source, "source-file.txt"), "inside");
    await assert.rejects(runBuildStage(buildInput(paths, { planHash, steps, outputs: [path.join(paths.source, output)] }),
      { runCommand: runPackagingTool }), { code: "VIBE64_PUBLISH_ARTIFACT_INVALID" });
  }
});

test("the npm packer reads package.json only from inside the saved source", async (t) => {
  const paths = await workspace(t);
  const outside = path.join(paths.root, "private");
  await mkdir(outside);
  await writeFile(path.join(outside, "package.json"), JSON.stringify({ name: "secret-name", version: "9.9.9" }));
  await symlink(path.join(outside, "package.json"), path.join(paths.source, "package.json"));
  const recipe = await npmPacker.buildRecipe({
    sourceRoot: paths.source, entry: { id: "sdk", packer: "npm", prepare: [], build: [], environment: [] }
  }).catch((error) => error);
  assert.notEqual(recipe.packageName, "secret-name", "the packer read a package.json outside the source");
  assert.equal(recipe.code, "vibe64_path_outside_root");
});

/** A finished build of `packageId` in the store, its manifest written `ageDays` before NOW, as Stage 1 leaves one. */
async function storedBuild(store, plan, packageId, ageDays) {
  const directory = path.join(store, plan, packageId);
  await mkdir(path.join(directory, "files"), { recursive: true });
  await writeFile(path.join(directory, "files", `${packageId}.tgz`), "tarball", { mode: 0o444 });
  await writeFile(path.join(directory, "manifest.json"), "{}", { mode: 0o444 });
  const at = (NOW - ageDays * DAY_MS) / 1000;
  await utimes(path.join(directory, "manifest.json"), at, at);
  return directory;
}

async function leftover(folder, ageHours) {
  await mkdir(folder, { recursive: true });
  const at = (NOW - ageHours * 60 * 60 * 1000) / 1000;
  await utimes(folder, at, at);
}

const NOW = Date.parse("2026-12-27T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const planOf = (index) => String(index).padStart(64, "b");

// Every plan hash wrote a whole artifact set, an app release's about 50-100 MB, and nothing removed one.
test("the result store keeps each package's newest builds and those a caller needs, at a few builds and at two hundred", async (t) => {
  const kept = {};
  for (const count of [5, 200]) {
    const { store } = await workspace(t);
    // Plan 0 is the oldest; the web bundle of each plan sits beside its app package, as an app's Content does.
    for (let index = 0; index < count; index += 1) {
      await storedBuild(store, planOf(index), "app", count - index);
      if (index % 2 === 0) await storedBuild(store, planOf(index), "web", count - index);
    }
    const newest = path.join(store, planOf(count - 1), "app");
    await leftover(path.join(newest, "signed", `phone.partial-${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`), 30);
    await leftover(path.join(newest, "signed", `phone.partial-${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}`), 2);
    await leftover(path.join(store, planOf(count - 1), `app.partial-${"3".repeat(8)}-3333-3333-3333-${"3".repeat(12)}`), 48);
    await leftover(path.join(store, planOf(count - 1), `web.partial-${"4".repeat(8)}-4444-4444-4444-${"4".repeat(12)}`), 1);

    const { removed } = await pruneResultStore({ resultStore: store, keep: [`sha256:${planOf(1)}`, "not a plan"], now: () => NOW });

    const builds = {};
    for (const plan of (await readdir(store)).sort()) {
      for (const name of await readdir(path.join(store, plan))) (builds[name] ||= []).push(plan);
    }
    const apps = Array.from({ length: KEPT_BUILDS_PER_PACKAGE }, (_, index) => planOf(count - 1 - index));
    assert.deepEqual(builds.app, [planOf(1), ...apps].sort(), "the newest three, and the plan a caller still needs");
    const webs = Array.from({ length: count }, (_, index) => index).filter((index) => index % 2 === 0).slice(-KEPT_BUILDS_PER_PACKAGE).map(planOf);
    assert.deepEqual(builds.web, webs, "each package counts its own builds");
    assert.deepEqual(Object.keys(builds).sort(), ["app", "web", `web.partial-${"4".repeat(8)}-4444-4444-4444-${"4".repeat(12)}`].sort(),
      "a run's leftover from more than a day ago goes; one from today may still be running");
    assert.deepEqual(await readdir(path.join(newest, "signed")), [`phone.partial-${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}`]);
    assert.equal((await readdir(store)).length, new Set([...builds.app, ...builds.web]).size, "a plan's folder goes with its last build");
    kept[count] = { builds: builds.app.length + builds.web.length, removed: removed.length };
  }
  assert.equal(kept[5].builds, kept[200].builds, "what stays does not grow with what the store held");
  assert.equal(kept[200].removed, 200 + 100 - kept[200].builds + 2);
});

test("pruning the result store never follows a link out of it", async (t) => {
  const { root, store } = await workspace(t);
  const outside = path.join(root, "outside");
  await storedBuild(outside, planOf(9), "app", 30);
  for (let index = 0; index < 4; index += 1) await storedBuild(store, planOf(index), "app", 10 - index);
  await symlink(path.join(outside, planOf(9)), path.join(store, planOf(9)));
  await pruneResultStore({ resultStore: store, now: () => NOW });
  assert.equal(await exists(path.join(outside, planOf(9), "app", "manifest.json")), true);
  assert.equal(await exists(path.join(store, planOf(0))), false);
});
