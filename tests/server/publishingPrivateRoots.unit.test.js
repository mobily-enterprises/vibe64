import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configureStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { createCredentialBroker } from "../../packages/vibe64-publishing/src/server/credentialBroker.js";
import { createPublishingService, publishingRoots } from "../../packages/vibe64-publishing/src/server/service.js";
import { createToolchainManager } from "../../packages/vibe64-publishing/src/server/toolchainLicence.js";

// The editor itself runs the publishing tools, outside every unit and with the person's tokens and signing keys at hand:
// java -version on each Packages read, sdkmanager, apksigner and keytool with the install key, and twine with a PyPI
// token. They were kept in the editor's cache folder (~/.cache/vibe64/publishing/toolchains) and their throwaway homes,
// where twine's pypirc and npm's user config hold the token, in the process's TMPDIR. On a managed host every session
// runs as the editor's own account and writes both, so a session could put its own java or twine there and have the
// editor run it, or read the token while a tool ran. The toolchains and the tools' temporary homes are now below the
// editor's private state, which no session, agent or Preview reaches; the Python tools install outside the units that
// confine a session (a unit has the private state hidden), into it.
//
// The build cache stays in the cache folder: only Stage 1 builds use it, inside units, as a session would.

function inside(folder, file) {
  const relative = path.relative(folder, file);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const editorPrivate = path.join(systemRoot, "editor-private");
  const roots = {
    personalRoot: path.join(editorPrivate, "publishing"),
    toolchainsRoot: path.join(editorPrivate, "publishing-toolchains"),
    cacheRoot: path.join(root, "cache", "vibe64", "publishing", "build-cache"),
    tempRoot: path.join(editorPrivate, "publishing-tmp")
  };
  return { root, systemRoot, editorPrivate, roots };
}

test("the toolchains and the tools' temporary homes default below the editor's private state; the build cache stays where builds reach it", async (t) => {
  const f = await fixture(t);
  // The server configures the Studio project context, whose state root publishing reads, before any feature starts.
  configureStudioProjectContext({ env: {}, home: f.root, explicitSystemRoot: f.systemRoot,
    explicitProjectsRoot: path.join(f.root, "projects"), explicitManagedSourceRoot: path.join(f.root, "sources") });
  const env = { XDG_CACHE_HOME: path.join(f.root, "cache") };
  assert.deepEqual(publishingRoots(env), f.roots);
  assert.ok(!inside(f.editorPrivate, publishingRoots(env).cacheRoot), "Stage 1 builds run in units, which have the private state hidden");

  // Each folder a person names still wins.
  const named = {
    VIBE64_PUBLISHING_TOOLCHAINS: path.join(f.root, "my-toolchains"),
    VIBE64_PUBLISHING_CACHE: path.join(f.root, "my-cache")
  };
  const roots = publishingRoots({ ...env, ...named });
  assert.equal(roots.toolchainsRoot, named.VIBE64_PUBLISHING_TOOLCHAINS);
  assert.equal(roots.cacheRoot, named.VIBE64_PUBLISHING_CACHE);
});

test("the Python publishing tools install outside every unit, into the private state, with a throwaway home there", async (t) => {
  const f = await fixture(t);
  const requests = [];
  let answer = { ok: true, exitCode: 0, stdout: "", stderr: "" };
  const publishing = createPublishingService({
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/home/person", VIBE64_EXAMPLE_TOKEN: "not-for-tools" },
    logger: silentLogger,
    project: { readCurrentProject: async () => ({}) },
    roots: f.roots,
    runCommand: async (request) => {
      const home = await stat(request.env.HOME);
      const temp = await stat(f.roots.tempRoot);
      requests.push({ ...request, homeMode: home.mode & 0o777, tempMode: temp.mode & 0o777 });
      return answer;
    }
  });
  const result = await publishing.installPythonTools();
  assert.equal(result.ok, true, JSON.stringify(result));
  const venv = path.join(f.roots.toolchainsRoot, "python-publish");
  assert.deepEqual(requests.map(({ command, args }) => [command, args.slice(0, 3)]), [
    ["python3", ["-m", "venv", venv]],
    [path.join(venv, "bin", "python"), ["-m", "pip", "install"]]
  ]);
  assert.ok(requests[1].args.includes("twine==6.1.0"), requests[1].args.join(" "));
  for (const request of requests) {
    // The packaging runner's request, not the gateway's: no actor, purpose or unit.
    assert.deepEqual(Object.keys(request).filter((key) => !["command", "args", "cwd", "env", "stdin", "signal", "homeMode", "tempMode"]
      .includes(key)), [], `${request.command} went to a unit`);
    assert.ok(inside(f.roots.tempRoot, request.env.HOME), `${request.command} ran with its home at ${request.env.HOME}`);
    assert.equal(request.env.TMPDIR, request.env.HOME);
    assert.equal(request.cwd, request.env.HOME);
    assert.equal(request.homeMode, 0o700);
    assert.equal(request.tempMode, 0o700);
    assert.equal(request.env.VIBE64_EXAMPLE_TOKEN, undefined, "only PATH and locale pass through");
    assert.ok(request.env.PATH.endsWith("/usr/local/bin:/usr/bin:/bin"), request.env.PATH);
    assert.ok(request.signal instanceof AbortSignal, "each step has a time limit");
  }
  assert.deepEqual(await readdir(f.roots.tempRoot), [], "each throwaway home is removed");

  // A failed step says what the tool said, and leaves no home behind.
  answer = { ok: false, exitCode: 1, stdout: "", stderr: "Error: No module named venv" };
  const failed = await publishing.installPythonTools();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "vibe64_publishing_toolchain_failed");
  assert.match(failed.error, /No module named venv/u);
  assert.deepEqual(await readdir(f.roots.tempRoot), []);
});

test("every credential operation names the private temporary folder to packaging, never leaving the token's home to TMPDIR", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const packaging = {
    gatherCredentialFacts: async (input) => { seen.push(["facts", input.tempRoot]); return {}; },
    withStageCredentials: async (input, operation) => { seen.push(["credentials", input.tempRoot]); return operation({ files: {} }); },
    vibe64Destination: () => ({ credentials: [], dryRun: async (input) => { seen.push(["dry run", input.tempRoot]); return {}; } }),
    publishTarget: async (input) => { seen.push(["publish", input.tempRoot]); return {}; },
    generateSideloadKey: async (input) => { seen.push(["install key", input.tempRoot]); return {}; },
    npmTokenUserconfig: () => ""
  };
  const keys = { has: () => false, read: () => Buffer.from("example-token"), status: async () => ({ entries: [] }) };
  const broker = createCredentialBroker({ keys, packaging, baseEnvironment: {}, tempFolder: async () => f.roots.tempRoot });
  const target = { id: "pypi", destination: "pypi", package: "shop", account: "pypi-shop", settings: {} };
  await broker.facts({ targets: [target] });
  await broker.dryRun({ target, version: "1.0.0", artifacts: {} });
  await broker.publish({ target, version: "1.0.0", artifacts: {} });
  await broker.createSideloadKey({ target, appName: "Shop", javaHome: path.join(f.root, "jdk") });
  assert.deepEqual(seen, ["facts", "credentials", "dry run", "publish", "install key"].map((step) => [step, f.roots.tempRoot]));
});

test("the Android SDK's install gets its sdkmanager home in the private temporary folder", async (t) => {
  const f = await fixture(t);
  await mkdir(f.roots.personalRoot, { recursive: true });
  await writeFile(path.join(f.roots.personalRoot, "licences.json"), JSON.stringify({
    contract: "vibe64.publishing-licences.v1",
    accepted: [{ id: "android-sdk-license", hash: "abc", acceptedBy: "ada", acceptedAt: "2026-12-01T00:00:00.000Z" }]
  }));
  let sdkInstall;
  const sdkInstalled = new Promise((resolve) => { sdkInstall = resolve; });
  const manager = createToolchainManager({
    personalRoot: f.roots.personalRoot,
    toolchainsRoot: f.roots.toolchainsRoot,
    baseEnvironment: {},
    tempFolder: async () => f.roots.tempRoot,
    installers: {
      installJdk: async () => ({ javaHome: path.join(f.roots.toolchainsRoot, "jdk") }),
      installAndroidSdk: async (input) => sdkInstall(input)
    },
    finders: { findJdk: async () => ({ ok: false }), findAndroidSdk: async () => ({ ok: false }) }
  });
  await manager.installAndroid();
  const input = await sdkInstalled;
  assert.equal(input.tempRoot, f.roots.tempRoot);
  assert.equal(input.directory, path.join(f.roots.toolchainsRoot, "android-sdk"));
});
