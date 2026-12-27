import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsPromises, { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import {
  bumpConnectedDependencies,
  inspectConnectedAdapters,
  restoreDisconnected,
  runConnectedAdapterStep,
  stopConnectedSync,
  syncConnectedRepositories
} from "../../packages/vibe64-project/src/server/connectedAdapters/index.js";
import { restoreNpm, swappedNpmSources, syncNpmCopies } from "../../packages/vibe64-project/src/server/connectedAdapters/npm.js";
import { packArchive } from "../../packages/vibe64-deploy/src/package.js";
import { archiveLimitMs } from "../../packages/vibe64-execution/src/server/archiveProgress.js";
import { startFakeNpmRegistry, writePackage } from "./fakeNpmRegistry.js";

const exec = promisify(execFile);
const repository = "https://github.com/example/lib";

/** What Vibe64's command runner answers, from a plain child process with the registry's env. */
function commandRunner(env, calls = []) {
  return async ({ command, args, cwd, timeout }) => {
    calls.push([command, ...args]);
    try {
      const { stdout, stderr } = await exec(command, args, { cwd, env, timeout, maxBuffer: 64 * 1024 * 1024 });
      return { ok: true, stdout, stderr };
    } catch (error) {
      return { ok: false, stdout: String(error.stdout || ""), stderr: String(error.stderr || ""), error: error.message };
    }
  };
}

const sharedSource = "module.exports = { instance: Symbol('shared') };\n";

/**
 * A published @proof/lib (1.0.0 at the top, 0.9.0 nested under @proof/other) installed in an app,
 * and a session copy of its repository: @proof/lib 1.1.0, an npm workspace, needing `extra`, which
 * the app lacks. `published` adds plain packages to the registry, as [name, version, dependencies?].
 * `appsDependencies` makes the app an npm workspace root whose packages/apps declares them.
 */
async function fixture(t, {
  libDependencies = { shared: "^1.0.0", extra: "^1.0.0" },
  publishedLibDependencies = { shared: "^1.0.0" },
  otherDependencies = { "@proof/lib": "0.9.0" },
  appDependencies = { "@proof/lib": "1.0.0", "@proof/other": "1.0.0", shared: "1.0.0" },
  appsDependencies = null,
  published: plain = []
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-connected-npm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = await startFakeNpmRegistry(root);
  t.after(() => registry.close());
  const published = path.join(root, "published");
  await writePackage(path.join(published, "shared"), { name: "shared", version: "1.0.0", main: "index.js" }, { "index.js": sharedSource });
  await writePackage(path.join(published, "extra"), { name: "extra", version: "1.0.0", main: "index.js" }, { "index.js": "module.exports = 'extra';\n" });
  for (const version of ["0.9.0", "1.0.0"]) {
    await writePackage(path.join(published, `lib-${version}`), {
      name: "@proof/lib", version, main: "index.js", dependencies: version === "1.0.0" ? publishedLibDependencies : { shared: "^1.0.0" }
    }, { "index.js": `exports.message = 'published ${version}'; exports.shared = require('shared');\n` });
  }
  await writePackage(path.join(published, "other"), {
    name: "@proof/other", version: "1.0.0", main: "index.js", dependencies: otherDependencies
  }, { "index.js": "module.exports = require('@proof/lib');\n" });
  for (const [name, version, dependencies = {}] of plain) {
    await writePackage(path.join(published, `${name}-${version}`), { name, version, main: "index.js", dependencies },
      { "index.js": `module.exports = '${name} ${version}';\n` });
  }
  for (const dir of ["shared", "extra", "lib-0.9.0", "lib-1.0.0", "other", ...plain.map(([name, version]) => `${name}-${version}`)]) {
    await registry.publish(path.join(published, dir));
  }

  const app = path.join(root, "session", "source");
  await writePackage(app, {
    name: "app", version: "1.0.0", private: true, dependencies: appDependencies, ...(appsDependencies ? { workspaces: ["packages/*"] } : {})
  }, { ".gitignore": "node_modules/\n" });
  if (appsDependencies) {
    await writePackage(path.join(app, "packages", "apps"), { name: "apps", version: "1.0.0", private: true, dependencies: appsDependencies });
  }
  await exec("npm", ["install"], { cwd: app, env: registry.env });
  await exec("git", ["init", "-q", "--initial-branch=main"], { cwd: app });
  await exec("git", ["add", "--all"], { cwd: app });
  await exec("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "app"], { cwd: app });

  const copy = path.join(root, "session", "connected", "lib");
  await writePackage(copy, { name: "lib-repository", private: true, workspaces: ["packages/*"] });
  const libDir = path.join(copy, "packages", "lib");
  await writePackage(libDir, {
    name: "@proof/lib", version: "1.1.0", main: "index.js", files: ["index.js", "lib/"], dependencies: libDependencies
  }, {
    "index.js": "exports.message = require('./lib/message'); exports.shared = require('shared'); exports.extra = require('extra');\n",
    "lib/message.js": "module.exports = 'connected 1.1.0';\n",
    "notes.md": "Not published.\n"
  });
  // The checkout's own installed copy of shared: a link to the checkout would load this one.
  await writePackage(path.join(copy, "node_modules", "shared"), { name: "shared", version: "1.0.0", main: "index.js" }, { "index.js": sharedSource });
  await exec("git", ["init", "-q", "--initial-branch=main"], { cwd: copy });

  const repositories = [{ name: "Lib", repository, relationship: "dependency", type: "npm", sourceRoot: copy }];
  const calls = [];
  const runCommand = commandRunner(registry.env, calls);
  const step = action => runConnectedAdapterStep({ action, repository, repositories, sessionSourceRoot: app, runCommand });
  const proof = async () => (await inspectConnectedAdapters({ repositories, sessionSourceRoot: app }))[0];
  const tracked = () => Promise.all(["package.json", "package-lock.json"].map(file => readFile(path.join(app, file), "utf8")));
  const node = async (script) => (await exec(process.execPath, ["-e", script], { cwd: app })).stdout.trim();
  return { root, app, copy, libDir, registry, repositories, calls, runCommand, step, proof, tracked, node };
}

async function installedVersion(dir) {
  return JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")).version;
}

async function filesBelow(dir, prefix = "") {
  const files = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesBelow(dir, relative));
    else files.push(relative);
  }
  return files.sort();
}

// The connected copy is the session's to change, and the session's own npm
// says which files it publishes: a published file that is a link out of the
// copy (the editor's own state, another project) must not be copied into the
// session's node_modules.
test("npm: a published file that is a link out of the connected copy is not copied into the session", async t => {
  const f = await fixture(t);
  const secret = path.join(f.root, "editor-private.txt");
  await writeFile(secret, "SECRET editor key\n");
  await rm(path.join(f.libDir, "lib", "message.js"));
  await symlink(secret, path.join(f.libDir, "lib", "message.js"));
  // npm's packlist leaves a link out; the session's own npm can list anything.
  const runCommand = async (request) => {
    const result = await f.runCommand(request);
    if (request.command !== "npm" || request.args[0] !== "pack" || result.ok !== true) return result;
    const packed = JSON.parse(result.stdout);
    for (const entry of packed) {
      if (!entry.files.some(file => file.path === "lib/message.js")) entry.files.push({ path: "lib/message.js" });
    }
    return { ...result, stdout: JSON.stringify(packed) };
  };
  const applied = await runConnectedAdapterStep({
    action: "apply", repository, repositories: f.repositories, sessionSourceRoot: f.app, runCommand
  });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  assert.doesNotMatch(await readFile(path.join(top, "lib", "message.js"), "utf8").catch(() => ""), /SECRET/u);
  assert.equal(applied.ok, false);
  assert.match(applied.error, /outside/u);
});

// An installed package's package.json is a file of the session's tree: one that is a link out of it
// (the editor's own files) is not read, so nothing of it reaches the proof's reason.
test("npm: an installed package.json that is a link out of the session's tree is never read into the proof", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const secret = path.join(f.root, "editor-private.json");
  await writeFile(secret, JSON.stringify({ name: "shared", version: "9.9.9-SECRET" }));
  const manifest = path.join(f.app, "node_modules", "shared", "package.json");
  await rm(manifest);
  await symlink(secret, manifest);
  const proof = await f.proof();
  assert.equal(proof.inEffect, false);
  assert.doesNotMatch(JSON.stringify(proof), /SECRET/u);
});

test("npm: every installed copy, nested ones included, becomes exactly what the connected package publishes, sharing the app's dependencies", async t => {
  const f = await fixture(t);
  const before = await f.tracked();
  assert.equal((await f.proof()).inEffect, false);

  const applied = await f.step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.match(applied.output, /installed extra@\^1\.0\.0 .* without saving/u);
  assert.match(applied.output, /@proof\/lib 1\.1\.0 in effect in 2 installed copies/u);

  const top = path.join(f.app, "node_modules", "@proof", "lib");
  const nested = path.join(f.app, "node_modules", "@proof", "other", "node_modules", "@proof", "lib");
  for (const dir of [top, nested]) {
    assert.equal(await installedVersion(dir), "1.1.0");
    // npm's own packlist: package.json and the `files`; never notes.md.
    assert.deepEqual(await filesBelow(dir), ["index.js", "lib/message.js", "package.json"]);
  }
  // One instance of a shared dependency: the swapped package loads the app's own, not the checkout's.
  assert.equal(await f.node("const lib = require('@proof/lib'); console.log(lib.message, lib.shared === require('shared'), lib.extra)"),
    "connected 1.1.0 true extra");
  assert.equal(await f.node("console.log(require('@proof/other').message)"), "connected 1.1.0");

  // The missing dependency is installed, and nothing Git tracks changes.
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "extra")), "1.0.0");
  assert.deepEqual(await f.tracked(), before);
  assert.equal((await exec("git", ["status", "--porcelain", "--ignored=no"], { cwd: f.app })).stdout, "");

  assert.deepEqual(await f.proof(), {
    name: "Lib",
    repository,
    type: "npm",
    sourceRoot: f.copy,
    inEffect: true,
    unused: false,
    reason: "",
    published: [{ package: "@proof/lib", connected: "1.1.0", locked: "1.0.0" }]
  });
  const proved = await f.step("proof");
  assert.equal(proved.ok, true, proved.error);
  // The gap is never hidden: the check says what Staging and Production use until a release.
  assert.match(proved.output,
    /Lib: this session runs the connected @proof\/lib(?: at [0-9a-f]{12})?; Staging and Production use the published 1\.0\.0 until 1\.1\.0 is published/u);

  // Applying again changes nothing and installs nothing.
  f.calls.length = 0;
  assert.equal((await f.step("apply")).ok, true);
  assert.equal(f.calls.some(call => call[0] === "npm" && call[1] === "install"), false);
  assert.equal((await f.proof()).inEffect, true);
});

test("npm: the proof fails the moment a swap is undone, and applying again puts it back", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const top = path.join(f.app, "node_modules", "@proof", "lib");

  await writeFile(path.join(top, "lib", "message.js"), "module.exports = 'edited in node_modules';\n");
  const edited = await f.proof();
  assert.equal(edited.inEffect, false);
  assert.match(edited.reason, /lib\/message\.js no longer holds the connected source/u);
  const failedProof = await f.step("proof");
  assert.equal(failedProof.ok, false);
  assert.match(failedProof.error, /Connected Lib is not in effect/u);

  // An ordinary install puts the lockfile's published copy back.
  await exec("npm", ["install"], { cwd: f.app, env: f.registry.env });
  assert.equal(await installedVersion(top), "1.0.0");
  const reinstalled = await f.proof();
  assert.equal(reinstalled.inEffect, false);
  assert.match(reinstalled.reason, /the published @proof\/lib 1\.0\.0|no longer holds/u);

  assert.equal((await f.step("apply")).ok, true);
  assert.equal(await installedVersion(top), "1.1.0");
  assert.equal(await f.node("console.log(require('@proof/lib').message)"), "connected 1.1.0");
  assert.equal((await f.proof()).inEffect, true);
});

test("npm: keep runs nothing while the swap is in effect, and puts back what an install undid", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  f.calls.length = 0;
  assert.deepEqual(await f.step("keep"), { ok: true, output: "[Connected] Lib is in effect." });
  assert.deepEqual(f.calls, [], "no npm and no Git while nothing undid the swap");

  // An ordinary install puts the lockfile's published copy back, and keep swaps it again.
  await exec("npm", ["install"], { cwd: f.app, env: f.registry.env });
  assert.equal(await installedVersion(top), "1.0.0");
  const kept = await f.step("keep");
  assert.equal(kept.ok, true, kept.error);
  assert.match(kept.output, /@proof\/lib 1\.1\.0 in effect in 2 installed copies/u);
  assert.equal(await installedVersion(top), "1.1.0");
  assert.equal((await f.proof()).inEffect, true);
});

test("npm: a disconnected repository's packages are the published copies again", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const lines = await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.equal(lines.length, 2);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "other", "node_modules", "@proof", "lib")), "0.9.0");
  assert.equal(await f.node("console.log(require('@proof/lib').message)"), "published 1.0.0");
  assert.equal((await f.proof()).inEffect, false);
});

test("npm: a saved file reaches every installed copy while the session runs; a new file puts the connection in effect again", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const events = [];
  let notify = () => {};
  const next = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No sync within 10 s: ${JSON.stringify(events)}`)), 10_000);
    notify = event => { clearTimeout(timer); resolve(event); };
  });
  const session = { sessionId: "sync-proof" };
  await syncConnectedRepositories({
    sessionId: session.sessionId, repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand,
    onEvent: event => { events.push(event); notify(event); }
  });
  t.after(() => stopConnectedSync(session.sessionId));

  const saved = next();
  const savedAt = Date.now();
  await writeFile(path.join(f.libDir, "lib", "message.js"), "module.exports = 'saved once';\n");
  const synced = await saved;
  const reachedMs = Date.now() - savedAt;
  assert.equal(synced.kind, "synced");
  t.diagnostic(`save reached both installed copies in ${reachedMs} ms (sync itself ${synced.ms} ms)`);
  assert.equal(await f.node("console.log(require('@proof/lib').message, require('@proof/other').message)"), "saved once saved once");
  assert.equal((await f.proof()).inEffect, true);

  // A file npm now publishes needs its packlist again: the connection is put in effect again.
  const added = next();
  await writeFile(path.join(f.libDir, "lib", "more.js"), "module.exports = 'more';\n");
  await writeFile(path.join(f.libDir, "index.js"),
    "exports.message = require('./lib/message'); exports.more = require('./lib/more'); exports.shared = require('shared');\n");
  const reapplied = await added;
  assert.ok(["reapplied", "synced"].includes(reapplied.kind), JSON.stringify(events));
  // The two saves may arrive as one change or two; wait for the copy to hold both.
  for (let attempt = 0; attempt < 100 && !(await f.proof()).inEffect; attempt += 1) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await f.node("console.log(require('@proof/lib').more)"), "more");
  assert.deepEqual(await filesBelow(path.join(f.app, "node_modules", "@proof", "lib")), ["index.js", "lib/message.js", "lib/more.js", "package.json"]);
  assert.equal((await f.proof()).inEffect, true);

  await stopConnectedSync(session.sessionId);
  await writeFile(path.join(f.libDir, "lib", "message.js"), "module.exports = 'after stop';\n");
  const stale = await f.proof();
  assert.equal(stale.inEffect, false);
  assert.match(stale.reason, /changed in the connected copy and is not synced yet/u);
});

test("npm: Vibe64 refuses to swap a copy Git tracks", async t => {
  const f = await fixture(t);
  await exec("git", ["add", "--force", "node_modules/@proof/lib"], { cwd: f.app });
  const applied = await f.step("apply");
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "vibe64_connected_npm_tracked");
  assert.match(applied.error, /tracks node_modules\/@proof\/lib\/.* in Git/u);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
});

test("npm: a tree that does not ignore node_modules gets it excluded before the swap", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.app, ".gitignore"), "");
  await exec("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "no ignore"], { cwd: f.app });
  assert.equal((await f.step("apply")).ok, true);
  assert.match(await readFile(path.join(f.app, ".git", "info", "exclude"), "utf8"), /^\/node_modules$/mu);
  assert.equal((await exec("git", ["status", "--porcelain"], { cwd: f.app })).stdout, "");
});

test("npm: a Save after the swap commits none of it, so Production's package (and Staging's clone) holds only published inputs", async t => {
  const f = await fixture(t);
  // The worst case: a tree that does not ignore node_modules.
  await writeFile(path.join(f.app, ".gitignore"), "");
  await exec("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "no ignore"], { cwd: f.app });
  assert.equal((await f.step("apply")).ok, true);
  await writeFile(path.join(f.app, "server.js"), "// The session's own work.\n");
  // As Save records the session's work.
  await exec("git", ["add", "--all"], { cwd: f.app });
  await exec("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "saved"], { cwd: f.app });
  const committed = (await exec("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: f.app })).stdout.trim().split("\n");
  assert.deepEqual(committed, [".gitignore", "package-lock.json", "package.json", "server.js"]);
  const scratch = path.join(f.root, "scratch");
  await mkdir(scratch);
  const git = async args => (await exec("git", args, { cwd: f.app })).stdout;
  const { bytes } = await packArchive({ commit: (await git(["rev-parse", "HEAD"])).trim(), git, scratch, scripts: {} });
  await writeFile(path.join(f.root, "production.tar.gz"), bytes);
  const archived = (await exec("tar", ["-tzf", path.join(f.root, "production.tar.gz")])).stdout.split("\n").filter(Boolean);
  assert.deepEqual(archived.filter(entry => entry.includes("node_modules")), []);
  // A fresh install of what was saved (what Production builds from, and Staging clones) is the published package.
  const fresh = path.join(f.root, "fresh");
  await exec("git", ["clone", "-q", f.app, fresh]);
  await exec("npm", ["ci"], { cwd: fresh, env: f.registry.env });
  assert.equal(await installedVersion(path.join(fresh, "node_modules", "@proof", "lib")), "1.0.0");
});

test("npm: Save moves the project to the connected version once it is published, never before, and the swap stays", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  const before = await f.tracked();
  const lockedVersion = async () => JSON.parse(await readFile(path.join(f.app, "package-lock.json"), "utf8")).packages["node_modules/@proof/lib"];

  // Not reachable: nothing changes and the line says it could not check.
  const offline = commandRunner({ ...f.registry.env, npm_config_registry: "http://127.0.0.1:9/", npm_config_fetch_retries: "0" }, []);
  const unreachable = await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: offline });
  assert.deepEqual(unreachable.bumped, []);
  assert.match(unreachable.lines.join("\n"), /Lib: could not check whether @proof\/lib@1\.1\.0 is published/u);
  assert.deepEqual(await f.tracked(), before);

  // Not published yet: nothing changes, and the gap is shown.
  const unpublished = await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand });
  assert.deepEqual(unpublished.bumped, []);
  assert.deepEqual(unpublished.lines, [
    "[Connected] Lib: this session runs the connected @proof/lib; Staging and Production use the published 1.0.0 until 1.1.0 is published, which Save then moves this project to."
  ]);
  assert.deepEqual(await f.tracked(), before);
  assert.deepEqual((await f.proof()).published, [{ package: "@proof/lib", connected: "1.1.0", locked: "1.0.0" }]);

  // Published: package.json (keeping its exact style) and the lockfile move to the registry's 1.1.0; node_modules keeps the swap.
  await f.registry.publish(f.libDir);
  const moved = await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand });
  assert.deepEqual(moved.bumped, [{ name: "Lib", package: "@proof/lib", from: "1.0.0", to: "1.1.0" }]);
  assert.deepEqual(moved.lines, [
    "[Connected] Lib: Staging and Production now use the published @proof/lib 1.1.0.",
    "[Connected] Lib: this session runs the connected @proof/lib; Staging and Production use the published 1.1.0."
  ]);
  assert.equal(JSON.parse(await readFile(path.join(f.app, "package.json"), "utf8")).dependencies["@proof/lib"], "1.1.0");
  assert.equal((await lockedVersion()).version, "1.1.0");
  assert.match((await lockedVersion()).resolved, /^http:\/\/127\.0\.0\.1:\d+\/-\/proof-lib-1\.1\.0\.tgz$/u);
  assert.equal((await f.proof()).inEffect, true);
  assert.equal(await f.node("console.log(require('@proof/lib').message)"), "connected 1.1.0");

  // Already there: nothing to do.
  const again = await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand });
  assert.deepEqual(again.bumped, []);
});

test("npm: at the published version the gap shows unreleased changes in the connected copy, and disconnecting gives back the version the lockfile names", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  await f.registry.publish(f.libDir);
  assert.deepEqual((await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand })).bumped,
    [{ name: "Lib", package: "@proof/lib", from: "1.0.0", to: "1.1.0" }]);
  // Exactly what the registry published at 1.1.0: no unreleased changes.
  assert.deepEqual((await f.proof()).published, [{ package: "@proof/lib", connected: "1.1.0", locked: "1.1.0", unreleased: false }]);

  // A change after the publish, at the same version: status, the check and Save all say so.
  await writeFile(path.join(f.libDir, "lib", "message.js"), "module.exports = 'changed after 1.1.0';\n");
  assert.equal((await f.step("apply")).ok, true);
  assert.deepEqual((await f.proof()).published, [{ package: "@proof/lib", connected: "1.1.0", locked: "1.1.0", unreleased: true }]);
  const gap = "[Connected] Lib: this session runs the connected @proof/lib; Staging and Production use the published 1.1.0, " +
    "and the connected copy has unreleased changes at the same version: publish a new version, which Save then moves this project to.";
  assert.equal((await f.step("proof")).output, `[Connected] Lib is in effect.\n${gap}`);
  assert.deepEqual((await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand })).lines, [gap]);

  // The published copy kept aside is the lockfile's 1.1.0 now, not the 1.0.0 the first swap replaced.
  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.1.0");
  assert.equal(await f.node("console.log(require('@proof/lib').message)"), "connected 1.1.0");
});

test("npm: when Save cannot keep the newly locked published copy aside it says so, and claims nothing about unreleased changes", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  await f.registry.publish(f.libDir);
  const noTar = request => (request.command === "tar" ? Promise.resolve({ ok: false, stdout: "", stderr: "tar: not found" }) : f.runCommand(request));
  const { lines } = await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: noTar });
  assert.deepEqual(lines, [
    "[Connected] Lib: Staging and Production now use the published @proof/lib 1.1.0.",
    "[Connected] Lib: could not keep the published @proof/lib@1.1.0 aside: tar: not found",
    "[Connected] Lib: this session runs the connected @proof/lib; Staging and Production use the published 1.1.0."
  ]);
  // The copy kept aside is still the 1.0.0 the swap replaced, so it is no measure of 1.1.0.
  assert.deepEqual((await f.proof()).published, [{ package: "@proof/lib", connected: "1.1.0", locked: "1.1.0" }]);
});

test("npm: a download Save cannot read or unpack still reports the move it made, and keeps the published copy it had aside", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  await f.registry.publish(f.libDir);
  const bump = runCommand => bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand });
  const reported = result => {
    assert.deepEqual(result.bumped, [{ name: "Lib", package: "@proof/lib", from: "1.0.0", to: "1.1.0" }]);
    assert.equal(result.lines.length, 3, result.lines.join("\n"));
    assert.equal(result.lines[0], "[Connected] Lib: Staging and Production now use the published @proof/lib 1.1.0.");
    assert.match(result.lines[1], /^\[Connected\] Lib: could not keep the published @proof\/lib@1\.1\.0 aside: \S/u);
    assert.equal(result.lines[2], "[Connected] Lib: this session runs the connected @proof/lib; Staging and Production use the published 1.1.0.");
  };
  // npm pack answers with no JSON.
  reported(await bump(async request => {
    const result = await f.runCommand(request);
    return request.command === "npm" && request.args.includes("--pack-destination") ? { ...result, stdout: "npm notice garbled" } : result;
  }));
  // The tarball holds no package/ folder.
  await exec("git", ["checkout", "--", "package.json", "package-lock.json"], { cwd: f.app });
  reported(await bump(async request => {
    if (request.command !== "tar") return f.runCommand(request);
    const destination = request.args[request.args.indexOf("-C") + 1];
    await writePackage(path.join(destination, "dist"), { name: "@proof/lib", version: "1.1.0" });
    return { ok: true, stdout: "", stderr: "" };
  }));
  // The 1.0.0 the first swap kept aside is still there: disconnecting puts it back.
  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
});

test("npm: unpacking the newly locked published copy is bounded by its size, never by a fixed ten minutes", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  await f.registry.publish(f.libDir);
  // The packed tarball grows (sparse) to 3 GiB, so its bound is past the old fixed ten minutes.
  const size = 3 * 1024 ** 3;
  const unpacks = [];
  const sized = async request => {
    if (request.command === "tar") {
      unpacks.push({ request, size: (await stat(request.args[1])).size });
      return { ok: false, stdout: "", stderr: "tar: stopped by the test" };
    }
    const result = await f.runCommand(request);
    if (request.command === "npm" && request.args[0] === "pack" && result.ok) {
      const destination = request.args[request.args.indexOf("--pack-destination") + 1];
      await truncate(path.join(destination, JSON.parse(result.stdout)[0].filename), size);
    }
    return result;
  };
  await bumpConnectedDependencies({ repositories: f.repositories, sessionSourceRoot: f.app, runCommand: sized });
  assert.equal(unpacks.length, 1);
  assert.equal(unpacks[0].size, size);
  assert.equal(unpacks[0].request.timeout, archiveLimitMs(size));
  assert.ok(unpacks[0].request.timeout > 10 * 60_000);
});

test("npm: a dependency no registry version satisfies refuses the swap and says which", async t => {
  const f = await fixture(t, { libDependencies: { shared: "^2.0.0" } });
  const before = await f.tracked();
  const applied = await f.step("apply");
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "vibe64_connected_npm_dependency_failed");
  assert.match(applied.error, /@proof\/lib needs shared@\^2\.0\.0, found 1\.0\.0/u);
  assert.deepEqual(await f.tracked(), before);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
  const proof = await f.proof();
  assert.equal(proof.inEffect, false);
});

/** Every file and folder below `dir` (nested node_modules included) with its mode, and each file's digest. */
async function exactly(dir, prefix = "") {
  const lines = [];
  for (const entry of (await readdir(path.join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const info = await lstat(path.join(dir, relative));
    const mode = (info.mode & 0o7777).toString(8);
    if (entry.isDirectory()) lines.push(`${relative}/ ${mode}`, ...await exactly(dir, relative));
    else lines.push(`${relative} ${mode} ${createHash("sha256").update(await readFile(path.join(dir, relative))).digest("hex")}`);
  }
  return lines;
}

/** The version of `name` Node loads for the installed @proof/lib at the top of the app. */
function versionFromLib(f, name) {
  return f.node(`console.log(require('node:module').createRequire(require.resolve('@proof/lib'))('${name}/package.json').version)`);
}

test("npm: what npm nests in the published copy for its own exact pin goes aside with that copy, so the connected package reaches the version it needs", async t => {
  // As a published JSKIT package pinning json-rest-api 3.3.2 exactly, where the connected one pins
  // 3.3.3: the install of 1.1.0 at the top makes npm nest 1.0.0 in the published copy, and in the
  // app's `consumer`, which pins 1.0.0 too and keeps it. `kept` is nested for both, and stays.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"], ["kept", "1.0.0"], ["kept", "2.0.0"], ["consumer", "1.0.0", { pinned: "1.0.0" }]],
    publishedLibDependencies: { shared: "^1.0.0", pinned: "1.0.0", kept: "1.0.0" },
    libDependencies: { shared: "^1.0.0", extra: "^1.0.0", pinned: "1.1.0", kept: "^1.0.0" },
    appDependencies: { "@proof/lib": "1.0.0", shared: "1.0.0", kept: "2.0.0", consumer: "1.0.0" }
  });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  const fromConsumer = () => f.node("console.log(require('node:module').createRequire(require.resolve('consumer'))('pinned/package.json').version)");
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "pinned")), "1.0.0");
  assert.equal(await installedVersion(path.join(top, "node_modules", "kept")), "1.0.0");

  const applied = await f.step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.match(applied.output, /installed extra@\^1\.0\.0, pinned@1\.1\.0 .* without saving/u);
  assert.match(applied.output, /@proof\/lib 1\.1\.0 in effect in 1 installed copy\./u);
  assert.equal(await installedVersion(top), "1.1.0");
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "pinned")), "1.1.0");
  assert.equal(await installedVersion(path.join(top, "node_modules", "pinned")).catch(() => null), null);
  assert.deepEqual([await versionFromLib(f, "pinned"), await versionFromLib(f, "kept")], ["1.1.0", "1.0.0"]);
  assert.equal(await fromConsumer(), "1.0.0");
  assert.equal((await f.proof()).inEffect, true);

  f.calls.length = 0;
  assert.equal((await f.step("apply")).ok, true);
  assert.equal(f.calls.some(call => call[0] === "npm" && call[1] === "install"), false);
  assert.equal((await f.proof()).inEffect, true);

  // Disconnecting gives the published copy back with both of its own nested dependencies.
  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.equal(await installedVersion(top), "1.0.0");
  assert.deepEqual([await versionFromLib(f, "pinned"), await versionFromLib(f, "kept")], ["1.0.0", "1.0.0"]);
  assert.equal(await fromConsumer(), "1.0.0");
});

test("npm: the live shape, a published copy holding its own nested old pin beside the newer version at the top and an app workspace's own pin, takes the swap; the workspace keeps its pin", async t => {
  // As a hosted session's tree: json-rest-api 3.3.3 at the top, the published
  // @jskit-ai/resource-runtime 0.2.47 with its own nested 3.3.2, and packages/apps' own nested 3.3.2
  // (apps pins it exactly). The adapter's install makes that shape, and a disconnection leaves it.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"]],
    publishedLibDependencies: { shared: "^1.0.0", pinned: "1.0.0" },
    libDependencies: { shared: "^1.0.0", pinned: "1.1.0" },
    appDependencies: {},
    appsDependencies: { "@proof/lib": "1.0.0", shared: "1.0.0", pinned: "1.0.0" }
  });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  const fromApps = () => f.node(`console.log(require('node:module').createRequire(${JSON.stringify(path.join(f.app, "packages", "apps", "package.json"))})('pinned/package.json').version)`);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "pinned")), "1.0.0");
  const shape = async () => Promise.all([
    installedVersion(path.join(f.app, "node_modules", "pinned")),
    installedVersion(top),
    installedVersion(path.join(top, "node_modules", "pinned")).catch(() => null),
    installedVersion(path.join(f.app, "packages", "apps", "node_modules", "pinned")).catch(() => null)
  ]);

  const applied = await f.step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.match(applied.output, /installed pinned@1\.1\.0 .* without saving/u);
  assert.deepEqual(await shape(), ["1.1.0", "1.1.0", null, "1.0.0"]);
  assert.deepEqual([await versionFromLib(f, "pinned"), await fromApps()], ["1.1.0", "1.0.0"]);

  // Disconnecting gives back the published copy with its nested pin: the live sessions' shape.
  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.deepEqual(await shape(), ["1.1.0", "1.0.0", "1.0.0", "1.0.0"]);
  f.calls.length = 0;
  const again = await f.step("apply");
  assert.equal(again.ok, true, again.error);
  assert.equal(f.calls.some(call => call[0] === "npm" && call[1] === "install"), false);
  assert.deepEqual(await shape(), ["1.1.0", "1.1.0", null, "1.0.0"]);
  assert.deepEqual([await versionFromLib(f, "pinned"), await fromApps()], ["1.1.0", "1.0.0"]);
  assert.equal((await f.proof()).inEffect, true);
});

test("npm: when the connected package stops accepting a version nested in its copy, applying again moves it aside without an install", async t => {
  // The app's own pinned 1.1.0 is at the top, so npm nested the published copy's 1.0.0 from the start.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"]],
    publishedLibDependencies: { shared: "^1.0.0", pinned: "1.0.0" },
    libDependencies: { shared: "^1.0.0", pinned: "^1.0.0" },
    appDependencies: { "@proof/lib": "1.0.0", shared: "1.0.0", pinned: "1.1.0" }
  });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  assert.equal(await installedVersion(path.join(top, "node_modules", "pinned")), "1.0.0");
  const published = await exactly(top);
  assert.equal((await f.step("apply")).ok, true);
  // ^1.0.0 accepts the nested 1.0.0, so it stays where npm put it.
  assert.equal(await versionFromLib(f, "pinned"), "1.0.0");
  assert.equal((await f.proof()).inEffect, true);

  const manifestPath = path.join(f.libDir, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, dependencies: { shared: "^1.0.0", pinned: "1.1.0" } }, null, 2));
  f.calls.length = 0;
  const applied = await f.step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.equal(f.calls.some(call => call[0] === "npm" && call[1] === "install"), false);
  assert.equal(await versionFromLib(f, "pinned"), "1.1.0");
  assert.equal((await f.proof()).inEffect, true);

  // Disconnecting gives back exactly the published copy npm installed, its nested node_modules folder included.
  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.deepEqual(await exactly(top), published);
  assert.equal(await versionFromLib(f, "pinned"), "1.0.0");
});

test("npm: a version another package's own pin keeps beside a copy still refuses the swap after the install, and says to align the versions", async t => {
  // @proof/other pins pinned 1.0.0 itself: npm keeps that one beside the copy nested in @proof/other,
  // where the swapped package would still load it.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"]],
    otherDependencies: { "@proof/lib": "0.9.0", pinned: "1.0.0" },
    libDependencies: { shared: "^1.0.0", extra: "^1.0.0", pinned: "1.1.0" }
  });
  const before = await f.tracked();
  const applied = await f.step("apply");
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "vibe64_connected_npm_dependency_incompatible");
  assert.match(applied.error, /Connected Lib: @proof\/lib needs pinned@1\.1\.0, found 1\.0\.0\. npm installed it without saving, but the copy still cannot reach a compatible version; align the versions in the connected repository or the application\./u);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "other", "node_modules", "pinned")), "1.0.0");
  // Nothing is swapped, and nothing Git tracks changes.
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
  assert.deepEqual(await f.tracked(), before);
  assert.equal((await f.proof()).inEffect, false);
});

test("npm: a version another package nested in the same published copy still needs stays there, and the swap refuses", async t => {
  // `user` 1.0.0 is nested in the published copy beside the pinned 1.0.0 it needs: moving that aside
  // would give it the app's 1.1.0, so it stays, and the connected package cannot reach 1.1.0.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"], ["user", "1.0.0", { pinned: "1.0.0" }], ["user", "2.0.0"]],
    publishedLibDependencies: { shared: "^1.0.0", pinned: "1.0.0", user: "1.0.0" },
    libDependencies: { shared: "^1.0.0", pinned: "1.1.0", user: "^1.0.0" },
    appDependencies: { "@proof/lib": "1.0.0", shared: "1.0.0", pinned: "1.1.0", user: "2.0.0" }
  });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  assert.deepEqual([await installedVersion(path.join(top, "node_modules", "user")), await installedVersion(path.join(top, "node_modules", "pinned"))],
    ["1.0.0", "1.0.0"]);
  const applied = await f.step("apply");
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "vibe64_connected_npm_dependency_incompatible");
  assert.match(applied.error, /@proof\/lib needs pinned@1\.1\.0, found 1\.0\.0\. npm installed it without saving, but the copy still cannot reach a compatible version; align the versions/u);
  assert.equal(await installedVersion(top), "1.0.0");
  assert.equal(await installedVersion(path.join(top, "node_modules", "pinned")), "1.0.0");
});

test("npm: a connected package nested beside a published copy's old pin is judged as the connected package the swap puts there, not by the published pin it replaces", async t => {
  // npm nests the published @proof/other 1.0.0 in the published @proof/lib 1.0.0 (the app's is 2.0.0),
  // beside the pinned 1.0.0 both published versions pin. The swap replaces both with the connected
  // packages, which need pinned 1.1.0 (the app's): no package left there needs the 1.0.0.
  const f = await fixture(t, {
    published: [["pinned", "1.0.0"], ["pinned", "1.1.0"], ["@proof/other", "2.0.0"]],
    publishedLibDependencies: { shared: "^1.0.0", pinned: "1.0.0", "@proof/other": "1.0.0" },
    otherDependencies: { pinned: "1.0.0" },
    libDependencies: { shared: "^1.0.0", pinned: "1.1.0", "@proof/other": "^1.0.0" },
    appDependencies: { "@proof/lib": "1.0.0", "@proof/other": "2.0.0", shared: "1.0.0", pinned: "1.1.0" }
  });
  await writePackage(path.join(f.copy, "packages", "other"), {
    name: "@proof/other", version: "1.1.0", main: "index.js", files: ["index.js"], dependencies: { pinned: "^1.1.0" }
  }, { "index.js": "module.exports = require('pinned/package.json').version;\n" });
  const top = path.join(f.app, "node_modules", "@proof", "lib");
  const besideOther = path.join(top, "node_modules", "@proof", "other");
  assert.deepEqual([await installedVersion(besideOther), await installedVersion(path.join(top, "node_modules", "pinned"))], ["1.0.0", "1.0.0"]);
  const published = await exactly(top);

  const applied = await f.step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.equal(f.calls.some(call => call[0] === "npm" && call[1] === "install"), false);
  assert.equal(await installedVersion(besideOther), "1.1.0");
  assert.equal(await versionFromLib(f, "pinned"), "1.1.0");
  // The connected @proof/other nested in the copy loads the app's pinned too.
  assert.equal(await f.node("console.log(require('node:module').createRequire(require.resolve('@proof/lib'))('@proof/other'))"), "1.1.0");
  assert.equal((await f.proof()).inEffect, true);

  await restoreDisconnected({ repositories: [], sessionSourceRoot: f.app });
  assert.deepEqual(await exactly(top), published);
  assert.equal(await versionFromLib(f, "pinned"), "1.0.0");
});

test("npm: a save after an install put the published copies back puts the connection in effect again, its dependencies included", async t => {
  const f = await fixture(t);
  assert.equal((await f.step("apply")).ok, true);
  // An ordinary install puts the lockfile's published copies back and removes extra, which it never saved.
  await exec("npm", ["install"], { cwd: f.app, env: f.registry.env });
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "extra")).catch(() => null), null);
  const events = [];
  let notify = () => {};
  const next = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No sync within 60 s: ${JSON.stringify(events)}`)), 60_000);
    notify = event => { clearTimeout(timer); resolve(event); };
  });
  const sessionId = "sync-after-install";
  await syncConnectedRepositories({
    sessionId, repositories: f.repositories, sessionSourceRoot: f.app, runCommand: f.runCommand,
    onEvent: event => { events.push(event); notify(event); }
  });
  t.after(() => stopConnectedSync(sessionId));

  const saved = next();
  await writeFile(path.join(f.libDir, "lib", "message.js"), "module.exports = 'saved after the install';\n");
  assert.equal((await saved).kind, "reapplied", JSON.stringify(events));
  assert.equal(await f.node("const lib = require('@proof/lib'); console.log(lib.message, lib.extra)"), "saved after the install extra");
  assert.equal((await f.proof()).inEffect, true);
});

test("npm: a connection no tree installs leaves preparation going, and status says to remove or install it", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.libDir, "package.json"), JSON.stringify({ name: "@proof/unused", version: "1.0.0" }));
  const said = "Lib is connected, but nothing here installs it: remove it or install it. " +
    "No tree of this session installs any of its packages (@proof/unused).";
  const before = await f.tracked();
  assert.deepEqual(await f.step("apply"), { ok: true, output: `[Connected] ${said}` });
  assert.deepEqual(await f.step("proof"), { ok: true, output: `[Connected] ${said}` });
  // Between Prepare steps a later step may still install it: the apply after the last one says it.
  assert.deepEqual(await f.step("keep"), { ok: true, output: "" });
  const proof = await f.proof();
  assert.deepEqual([proof.inEffect, proof.unused, proof.reason], [false, true, said]);
  // Nothing was swapped or installed for it.
  assert.deepEqual(await f.tracked(), before);
  assert.equal(await installedVersion(path.join(f.app, "node_modules", "@proof", "lib")), "1.0.0");
  assert.deepEqual(f.calls, []);
});

// npm-swaps.json lives in the session's node_modules, so the session can write it: the places it
// names (each swapped copy, the published copy kept aside, the source copied from) are the
// session's word, never a reason for the editor to remove, move or copy anything outside the tree.
async function fileState(file) {
  const info = await stat(file);
  return { size: info.size, mtimeMs: info.mtimeMs, sha256: createHash("sha256").update(await readFile(file)).digest("hex") };
}

async function recordsFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-npm-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = path.join(root, "session", "source");
  const stateDir = path.join(tree, "node_modules", ".vibe64-connected");
  await mkdir(stateDir, { recursive: true });
  const writeState = copies => writeFile(path.join(stateDir, "npm-swaps.json"),
    JSON.stringify({ schema: "vibe64.connected-npm-swaps.v1", copies, installedDependencies: {} }));
  return { root, tree, stateDir, writeState };
}

test("npm: a swap record naming places outside the tree (a forged npm-swaps.json) removes and moves nothing there", async t => {
  const { root, tree, stateDir, writeState } = await recordsFixture(t);
  const victim = path.join(root, "outside", "victim");
  const kept = path.join(root, "outside", "kept");
  await mkdir(victim, { recursive: true });
  await mkdir(kept, { recursive: true });
  await writeFile(path.join(victim, "package.json"), "{\"name\":\"victim\"}\n");
  await writeFile(path.join(kept, "editor.key"), "SECRET");
  await writeState([{
    repository, name: "victim", path: path.relative(tree, victim), backup: path.relative(stateDir, kept),
    files: { "package.json": await fileState(path.join(victim, "package.json")) }
  }]);
  const restored = await restoreNpm({ keep: [], trees: [tree] }).catch(error => error);
  assert.equal(await readFile(path.join(victim, "package.json"), "utf8").catch(error => error.code), "{\"name\":\"victim\"}\n");
  assert.equal(await readFile(path.join(kept, "editor.key"), "utf8").catch(error => error.code), "SECRET");
  assert.equal(restored?.code, "vibe64_path_outside_root");
});

test("npm: a swap record naming a source outside the connection's packages is neither watched nor copied from", async t => {
  const { root, tree, writeState } = await recordsFixture(t);
  const secret = path.join(root, "outside", "secret-src");
  await mkdir(secret, { recursive: true });
  await writeFile(path.join(secret, "package.json"), "{\"name\":\"@proof/lib\",\"version\":\"1.0.0\"}\n");
  await writeFile(path.join(secret, "editor.key"), "SECRET");
  const copy = path.join(root, "session", "connected", "lib");
  await mkdir(copy, { recursive: true });
  await writeFile(path.join(copy, "package.json"), "{\"name\":\"@proof/lib\",\"version\":\"1.1.0\"}\n");
  const installed = path.join(tree, "node_modules", "@proof", "lib");
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(installed, "package.json"), "{\"name\":\"@proof/lib\",\"version\":\"1.0.0\"}\n");
  await writeState([{
    repository, name: "@proof/lib", path: path.join("node_modules", "@proof", "lib"), backup: "originals/000000000000000000000000",
    source: secret,
    files: { "package.json": await fileState(path.join(installed, "package.json")), "editor.key": { size: 1, mtimeMs: 0, sha256: "0" } },
    sources: { "package.json": await fileState(path.join(secret, "package.json")) },
    sourceFiles: ["editor.key", "package.json"]
  }]);
  const connection = { name: "Lib", repository, sourceRoot: copy };
  assert.equal(await syncNpmCopies({ connection, repository, sourceDir: secret, trees: [tree] }), 0, "the sync copies nothing from a source the connection does not hold");
  assert.equal(await readFile(path.join(installed, "editor.key"), "utf8").catch(() => null), null, "the editor copies nothing from it");
  assert.equal((await swappedNpmSources([tree], connection)).has(secret), false, "nor watches it");
});

test("npm: Vite's cache is cleaned only inside the tree, never through a link out of it", async t => {
  const { root, tree, writeState } = await recordsFixture(t);
  const vite = path.join(root, "outside", "vite");
  await mkdir(path.join(vite, "deps"), { recursive: true });
  await writeFile(path.join(vite, "deps", "_metadata.json"), "SECRET");
  await symlink(vite, path.join(tree, "node_modules", ".vite"));
  await writeState([{ repository: "https://github.com/example/gone", name: "gone", path: path.join("node_modules", "gone"), backup: "originals/000000000000000000000000", files: {} }]);
  // The restore goes on to its end (the record is taken back, the cache left alone), as the lines it returns show.
  assert.deepEqual(await restoreNpm({ keep: [], trees: [tree] }), [
    `[Connected] Removed the connected copy of gone at ${path.join(tree, "node_modules", "gone")}: npm's published copy was not kept, so install the project's dependencies again.`
  ]);
  assert.equal(await readFile(path.join(vite, "deps", "_metadata.json"), "utf8").catch(error => error.code), "SECRET");
});

test("npm: the swap state is read and written only inside the tree, never through a link out of it", async t => {
  const { root, tree, stateDir } = await recordsFixture(t);
  const elsewhere = path.join(root, "outside", "state");
  await mkdir(elsewhere, { recursive: true });
  const forged = JSON.stringify({
    schema: "vibe64.connected-npm-swaps.v1",
    copies: [{ repository: "https://github.com/example/gone", name: "gone", path: path.join("node_modules", "gone"), backup: "originals/000000000000000000000000", files: {} }],
    installedDependencies: {}
  });
  await writeFile(path.join(elsewhere, "npm-swaps.json"), forged);
  await rm(stateDir, { recursive: true });
  await symlink(elsewhere, stateDir);
  // The state behind the link is never read, so the record it holds is no record of this tree: nothing is restored.
  assert.deepEqual(await restoreNpm({ keep: [], trees: [tree] }), []);
  assert.equal(await readFile(path.join(elsewhere, "npm-swaps.json"), "utf8"), forged);
});

// Session status proves every typed dependency on each call: a tree's installed packages are walked
// once per call, however many npm connections read them.
test("npm: session status walks a tree's node_modules once per call, however many npm connections it has", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-npm-walks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "session", "source");
  await writePackage(app, { name: "app", version: "1.0.0", private: true });
  for (let index = 0; index < 200; index += 1) {
    await writePackage(path.join(app, "node_modules", `filler-${index}`), { name: `filler-${index}`, version: "1.0.0" });
  }
  const connections = [];
  for (const name of ["a", "b", "c"]) {
    await writePackage(path.join(app, "node_modules", `pkg-${name}`), { name: `pkg-${name}`, version: "1.0.0" });
    const copy = path.join(root, "session", "connected", name);
    await writePackage(copy, { name: `pkg-${name}`, version: "2.0.0" });
    connections.push({ name, repository: `https://github.com/example/${name}`, relationship: "dependency", type: "npm", sourceRoot: copy });
  }
  const nodeModules = path.join(app, "node_modules");
  const readdirOf = fsPromises.readdir;
  let walks = 0;
  const counted = t.mock.method(fsPromises, "readdir", function (target, ...rest) {
    if (path.resolve(String(target)) === nodeModules) walks += 1;
    return readdirOf.call(this, target, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { counted.mock.restore(); syncBuiltinESMExports(); });
  const walksFor = async repositories => {
    walks = 0;
    const proofs = await inspectConnectedAdapters({ repositories, sessionSourceRoot: app });
    assert.equal(proofs.length, repositories.length);
    return walks;
  };
  assert.equal(await walksFor(connections.slice(0, 1)), 1);
  assert.equal(await walksFor(connections), 1, "three connections walk the tree once, not once each");
});

// Two connections holding one package (a fork beside the original) would each swap the same installed copy: the second
// swap found no record of its own and took the published copy the first kept aside, so a disconnection could never put
// it back. The pair is refused before anything is swapped, in preparation and in status.
test("npm: a package two connections hold is refused, and the published copy stays where npm installed it", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-npm-twins-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, "session", "source");
  await writePackage(app, { name: "app", version: "1.0.0", private: true, dependencies: { "pkg-a": "1.0.0" } }, { ".gitignore": "node_modules/\n" });
  const installed = path.join(app, "node_modules", "pkg-a");
  await writePackage(installed, { name: "pkg-a", version: "1.0.0", main: "index.js" }, { "index.js": "module.exports = 'published';\n" });
  await exec("git", ["init", "-q", "--initial-branch=main"], { cwd: app });
  const repositories = [];
  for (const name of ["original", "fork"]) {
    const copy = path.join(root, "session", "connected", name);
    await writePackage(copy, { name: "pkg-a", version: "2.0.0", main: "index.js" }, { "index.js": `module.exports = '${name}';\n` });
    repositories.push({ name, repository: `https://github.com/example/${name}`, relationship: "dependency", type: "npm", sourceRoot: copy });
  }
  // Git answers for real; npm lists what the package publishes.
  const runCommand = async ({ command, args, cwd }) => {
    if (command === "npm" && args[0] === "pack") return { ok: true, stdout: JSON.stringify([{ name: "pkg-a", files: [{ path: "index.js" }, { path: "package.json" }] }]) };
    try {
      const { stdout, stderr } = await exec(command, args, { cwd });
      return { ok: true, stdout, stderr };
    } catch (error) {
      return { ok: false, stdout: String(error.stdout || ""), stderr: String(error.stderr || ""), exitCode: error.code };
    }
  };
  const said = "Connected fork and original both hold the npm package pkg-a; connect it once.";
  for (const { repository: each } of repositories) {
    const applied = await runConnectedAdapterStep({ action: "apply", repository: each, repositories, sessionSourceRoot: app, runCommand });
    assert.deepEqual([applied.ok, applied.code, applied.error], [false, "vibe64_connected_npm_duplicate", said]);
  }
  assert.equal(await readFile(path.join(installed, "index.js"), "utf8"), "module.exports = 'published';\n", "the published copy is not swapped");
  assert.equal(await readFile(path.join(app, "node_modules", ".vibe64-connected", "npm-swaps.json"), "utf8").catch(error => error.code), "ENOENT");
  const proofs = await inspectConnectedAdapters({ repositories, sessionSourceRoot: app });
  assert.deepEqual(proofs.map(proof => [proof.inEffect, proof.reason]), [[false, said], [false, said]]);
});
