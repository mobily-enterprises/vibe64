import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64Destination } from "../../packages/vibe64-packaging/src/server/destinations/index.js";
import { gatherCredentialFacts } from "../../packages/vibe64-packaging/src/server/preflight/registries.js";
import {
  artifactsDigest,
  fileSha256Hex,
  publishTarget,
  readBackTarget,
  withStageCredentials
} from "../../packages/vibe64-packaging/src/server/stages.js";
import { __testables as androidSdk } from "../../packages/vibe64-packaging/src/server/toolchains/androidSdk.js";
import * as toolchainDownload from "../../packages/vibe64-packaging/src/server/toolchains/download.js";
import { fakeToolchains } from "./packagingAndroidTestTools.js";

// A publishing tool gets a throwaway home for its configuration, a registry token among it (twine's pypirc, npm's user
// config, gh's), and the Android tools and sdkmanager one for theirs. They were made in the process's TMPDIR, which on a
// managed host is the workspace's temporary folder: every session runs as the workspace's account and reads and writes
// it, so a session read the token while the tool ran, or changed what the tool read. The caller names a temporary folder
// of its own, one no session reaches (tempRoot), and every home is made there.
//
// Each test plays that host: the process's TMPDIR is the folder sessions read, the caller names its own, and each tool,
// a stand-in, records where its home is, which credential files it was handed, and what the sessions' folder held while
// it ran.
//
// A JVM ignores TMPDIR on Linux, so a Java tool (sdkmanager, apksigner, keytool) also records where its own temporary
// files go, read as the JVM reads it.

// java.io.tmpdir as a JVM on Linux sets it: /tmp whatever TMPDIR says, unless JAVA_TOOL_OPTIONS (split on whitespace,
// the last one naming it winning) names another.
function jvmTemporaryFolder(env) {
  const named = String(env.JAVA_TOOL_OPTIONS || "").split(/\s+/u).filter((option) => option.startsWith("-Djava.io.tmpdir="));
  return named.length ? named.at(-1).slice("-Djava.io.tmpdir=".length) : "/tmp";
}

function inside(folder, file) {
  const relative = path.relative(folder, file);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function managedHost(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-tool-temp-"));
  const folders = {
    tempRoot: path.join(root, "editor-private"),
    sessions: path.join(root, "sessions-tmp"),
    work: path.join(root, "work")
  };
  for (const folder of Object.values(folders)) await mkdir(folder, { mode: 0o700 });
  folders.log = path.join(folders.work, "tools.jsonl");
  // The tool stand-in: one line per run, then what the destination expects of that tool.
  folders.tool = path.join(folders.work, "tool.mjs");
  await writeFile(folders.tool, `
import { appendFileSync, copyFileSync, readdirSync, writeFileSync } from "node:fs";
${jvmTemporaryFolder}
const [name, ...args] = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const credentials = [process.env.npm_config_userconfig, args.includes("--config-file") && after("--config-file"),
  args.includes("--ks") && after("--ks"), args.includes("--ks-pass") && after("--ks-pass").replace(/^file:/u, ""),
  args.includes("-keystore") && after("-keystore")].filter(Boolean);
appendFileSync(${JSON.stringify(folders.log)}, JSON.stringify({
  name, args, credentials, home: process.env.HOME, javaTemporaryFolder: jvmTemporaryFolder(process.env),
  sessions: readdirSync(${JSON.stringify(folders.sessions)}, { recursive: true })
}) + "\\n");
if (name === "zipalign") copyFileSync(args.at(-2), args.at(-1));
if (name === "java" && args.includes("sign")) copyFileSync(args.at(-1), after("--out"));
if (name === "java" && args.includes("verify")) console.log("Signer #1 certificate SHA-256 digest: " + "ab".repeat(32));
if (name === "aapt2") console.log("package: name='com.example.shop' versionCode='1' versionName='1.0.0'\\ntargetSdkVersion:'37'");
if (name === "keytool") writeFileSync(after("-file"), "certificate");
if (!["java", "aapt2"].includes(name)) console.log("ok");
`);
  // Everything above is made; from here on the process's TMPDIR is the sessions' folder.
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = folders.sessions;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { force: true, recursive: true });
  });
  return folders;
}

function standIn(folders, name) {
  return [process.execPath, folders.tool, name];
}

async function executable(file, folders, name) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(folders.tool)} ${name} "$@"\n`);
  await chmod(file, 0o755);
}

// A local registry or API with nothing published yet.
async function emptyServer(t, answer = (request, response) => {
  response.statusCode = 404;
  response.end();
}) {
  const server = createServer(answer);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

// A build's stored artifacts, as Stage 1 leaves them.
async function storedBuild(directory, files) {
  await mkdir(path.join(directory, "files"), { recursive: true });
  const manifest = { files: [] };
  for (const [name, content] of Object.entries(files).sort()) {
    const file = path.join(directory, "files", name);
    if (content instanceof Function) await content(file);
    else await writeFile(file, content);
    manifest.files.push({ path: name, sha256: `sha256:${await fileSha256Hex(file)}`, size: (await stat(file)).size });
  }
  return { directory, manifest, digest: artifactsDigest(manifest) };
}

// Every tool ran with its home, and was handed its credential files, in the caller's folder, and a Java tool kept its
// temporary files there too; the sessions' folder held nothing while it ran; and nothing is left in either once the
// operation is done.
async function assertKeptFromSessions(folders, expectedTools) {
  const runs = (await readFile(folders.log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(runs.map((run) => run.name), expectedTools);
  assert.deepEqual(runs.filter((run) => ["java", "keytool"].includes(run.name) && !inside(folders.tempRoot, run.javaTemporaryFolder))
    .map((run) => `${run.name} kept its Java temporary files in ${run.javaTemporaryFolder}`), []);
  for (const run of runs) {
    assert.ok(inside(folders.tempRoot, run.home), `${run.name} ran with its home at ${run.home}`);
    assert.deepEqual(run.sessions, [], `${run.name} ran while the sessions' folder held ${run.sessions.join(", ")}`);
    for (const file of run.credentials) assert.ok(inside(folders.tempRoot, file), `${run.name} was handed ${file}`);
  }
  assert.deepEqual(await readdir(folders.sessions), []);
  assert.deepEqual(await readdir(folders.tempRoot), []);
}

test("npm's dry run and upload keep the user config and npm's home in the caller's folder", async (t) => {
  const folders = await managedHost(t);
  const registry = `${await emptyServer(t)}/`;
  const artifacts = await storedBuild(path.join(folders.work, "build"), {
    "shop-1.0.0.tgz": async (file) => {
      const source = path.join(folders.work, "source");
      await mkdir(path.join(source, "package"), { recursive: true });
      await writeFile(path.join(source, "package", "package.json"), JSON.stringify({ name: "shop", version: "1.0.0" }));
      execFileSync("tar", ["-czf", file, "-C", source, "package"]);
    }
  });
  const npm = vibe64Destination("npm");
  const target = { id: "npm", destination: "npm", settings: { registry, npm: standIn(folders, "npm") } };
  const obtainCredential = async () => `${registry.replace(/^http:/u, "")}:_authToken=npm-example-token\n`;
  const baseEnvironment = { PATH: process.env.PATH };
  await withStageCredentials({ credentials: npm.credentials, obtainCredential, tempRoot: folders.tempRoot }, async (credentials) => {
    await npm.dryRun({ target, version: "1.0.0", artifacts, credentials, baseEnvironment, tempRoot: folders.tempRoot });
    await npm.upload({ target, version: "1.0.0", artifacts, credentials, baseEnvironment, tempRoot: folders.tempRoot });
  });
  await assertKeptFromSessions(folders, ["npm", "npm"]);
});

test("twine's check and upload keep the pypirc and twine's home in the caller's folder", async (t) => {
  const folders = await managedHost(t);
  const address = await emptyServer(t);
  const names = ["shop-1.0.0.tar.gz", "shop-1.0.0-py3-none-any.whl"];
  const artifacts = await storedBuild(path.join(folders.work, "build"), Object.fromEntries(names.map((name) => [name, name])));
  const pypi = vibe64Destination("pypi");
  const target = {
    id: "pypi",
    destination: "pypi",
    settings: { repository: `${address}/legacy/`, index: `${address}/simple/`, twine: standIn(folders, "twine") }
  };
  const baseEnvironment = { PATH: process.env.PATH };
  await pypi.dryRun({ target, version: "1.0.0", artifacts, baseEnvironment, tempRoot: folders.tempRoot });
  await withStageCredentials({
    credentials: pypi.credentials,
    obtainCredential: async () => "pypi-example-token\n",
    tempRoot: folders.tempRoot
  }, (credentials) => pypi.upload({ target, version: "1.0.0", artifacts, credentials, baseEnvironment, tempRoot: folders.tempRoot }));
  await assertKeptFromSessions(folders, ["twine", "twine"]);
});

test("gh keeps its configuration and the release notes in the caller's folder", async (t) => {
  const folders = await managedHost(t);
  // A repository with no releases yet: no release has the tag, as GitHub answers it (404), and the list is empty.
  const api = await emptyServer(t, (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url.startsWith("/repos/acme/shop/releases/tags/")) {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    response.end(request.url.startsWith("/repos/acme/shop/releases") ? "[]" : "{}");
  });
  const artifacts = await storedBuild(path.join(folders.work, "build"), { "shop-linux.tar.gz": "shop" });
  const github = vibe64Destination("github-releases");
  const target = { id: "github", destination: "github-releases", settings: { repository: "acme/shop", api: `${api}/`, gh: standIn(folders, "gh") } };
  await withStageCredentials({
    credentials: github.credentials,
    obtainCredential: async () => "github-example-token\n",
    tempRoot: folders.tempRoot
  }, (credentials) => github.upload({
    target,
    version: "1.0.0",
    artifacts,
    credentials,
    baseEnvironment: { PATH: process.env.PATH },
    tempRoot: folders.tempRoot
  }));
  await assertKeptFromSessions(folders, ["gh"]);
});

test("the phone install signs, verifies and checks its key with every tool's home in the caller's folder", async (t) => {
  const folders = await managedHost(t);
  const toolchains = await fakeToolchains(folders.work);
  const buildTools = path.join(toolchains.androidHome, "build-tools", "36.0.0");
  await executable(path.join(toolchains.javaHome, "bin", "java"), folders, "java");
  await executable(path.join(toolchains.javaHome, "bin", "keytool"), folders, "keytool");
  await executable(path.join(buildTools, "zipalign"), folders, "zipalign");
  await executable(path.join(buildTools, "aapt2"), folders, "aapt2");
  const artifacts = await storedBuild(path.join(folders.work, "build"), { "shop-1.0.0-unsigned.apk": "unsigned apk" });
  const destination = vibe64Destination("android-sideload");
  const target = { id: "phone", destination: "android-sideload", settings: {} };
  const obtainCredential = async (spec) => (spec.id === "android-sideload-keystore" ? "keystore" : "key-password\n");
  const { tempRoot } = folders;
  // Stage 2 and 3 through publishTarget: read back (nothing yet), align, sign, verify, read the manifest, read back.
  const published = await publishTarget({
    destination,
    target,
    version: "1.0.0",
    artifacts,
    obtainCredential,
    tempRoot,
    baseEnvironment: { PATH: process.env.PATH },
    toolchains
  });
  assert.equal(published.status, "proven");
  // Stage 3 alone, then the preflight's check of the key.
  assert.equal((await readBackTarget({ destination, target, version: "1.0.0", artifacts, obtainCredential, tempRoot, toolchains })).published, true);
  const facts = await gatherCredentialFacts({ targets: [target], obtainCredential, tempRoot, toolchains });
  assert.equal(facts.phone.ok, true, facts.phone.message);
  await assertKeptFromSessions(folders, ["zipalign", "java", "java", "aapt2", "java", "java", "keytool"]);
});

test("sdkmanager runs with a home in the caller's own temporary folder", async (t) => {
  const folders = await managedHost(t);
  const ran = [];
  await androidSdk.runSdkManager({
    baseEnvironment: { PATH: "/usr/bin:/bin" },
    commandLineTools: "/toolchains/android/cmdline-tools/latest",
    directory: "/toolchains/android/sdk",
    javaHome: "/toolchains/jdk",
    runCommand: async (command) => {
      ran.push({ ...command, sessions: await readdir(folders.sessions) });
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    tempRoot: folders.tempRoot
  });
  assert.equal(ran.length, 1);
  assert.ok(inside(folders.tempRoot, ran[0].env.HOME), ran[0].env.HOME);
  assert.equal(ran[0].cwd, ran[0].env.HOME);
  assert.equal(ran[0].env.ANDROID_USER_HOME, path.join(ran[0].env.HOME, ".android"));
  const javaTemporaryFolder = jvmTemporaryFolder(ran[0].env);
  assert.ok(inside(folders.tempRoot, javaTemporaryFolder), `sdkmanager kept its Java temporary files in ${javaTemporaryFolder}`);
  assert.deepEqual(ran[0].sessions, []);
  assert.deepEqual(await readdir(folders.tempRoot), []);
});

// The private folder comes after any JAVA_TOOL_OPTIONS a Java tool's environment already holds, which stay, so a
// java.io.tmpdir they name never wins over it.
test("a Java tool's temporary folder joins its JAVA_TOOL_OPTIONS last, so it wins", () => {
  const { javaToolEnvironment } = toolchainDownload;
  assert.equal(typeof javaToolEnvironment, "function");
  const env = javaToolEnvironment({ PATH: "/usr/bin:/bin", JAVA_TOOL_OPTIONS: "-Xmx512m -Djava.io.tmpdir=/tmp" }, "/editor-private/tool-home");
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    JAVA_TOOL_OPTIONS: "-Xmx512m -Djava.io.tmpdir=/tmp -Djava.io.tmpdir=/editor-private/tool-home"
  });
  assert.equal(jvmTemporaryFolder(env), "/editor-private/tool-home");
  assert.deepEqual(javaToolEnvironment({ PATH: "/usr/bin:/bin" }, "/editor-private/tool-home"), {
    PATH: "/usr/bin:/bin",
    JAVA_TOOL_OPTIONS: "-Djava.io.tmpdir=/editor-private/tool-home"
  });
});

// A host's own publishing code (its toolchains) makes tool homes the same way, from the package's server entry.
test("withToolHome, from the package's server entry, makes the home in the folder it is given, else in TMPDIR", async (t) => {
  const folders = await managedHost(t);
  const { withToolHome } = await import("../../packages/vibe64-packaging/src/server/index.js");
  assert.equal(typeof withToolHome, "function");
  const given = await withToolHome(async (home) => {
    assert.deepEqual(await readdir(folders.sessions), []);
    return home;
  }, { tempRoot: folders.tempRoot });
  assert.equal(path.dirname(given), folders.tempRoot);
  const fallback = await withToolHome(async (home) => home);
  assert.equal(path.dirname(fallback), folders.sessions);
  assert.deepEqual(await readdir(folders.tempRoot), []);
});
