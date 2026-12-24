// What each packer and registry destination refuses before anything is built or uploaded, each tried with a hand-made
// source folder or artifact set: no build, install or network is needed.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  artifactFiles,
  commandPrefix,
  httpUrl,
  settingsOf
} from "../../packages/vibe64-packaging/src/server/destinations/registryCommon.js";
import { buildOnlyKey } from "../../packages/vibe64-packaging/src/server/release/buildPackage.js";
import { capacitorPacker } from "../../packages/vibe64-packaging/src/server/packers/capacitor/index.js";
import { npmPacker } from "../../packages/vibe64-packaging/src/server/packers/npm/index.js";
import { pythonDistPacker } from "../../packages/vibe64-packaging/src/server/packers/pythonDist/index.js";
import { sourceDateEnvironment } from "../../packages/vibe64-packaging/src/server/packers/registryRecipe.js";
import { webBundlePacker, webRoot } from "../../packages/vibe64-packaging/src/server/packers/webBundle/index.js";

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-packer-refusals-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function sourceWith(t, files) {
  const source = path.join(await temporaryRoot(t), "source");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), content);
  }
  await mkdir(source, { recursive: true });
  return source;
}

// The stored artifacts of a build: files below `<directory>/files`, listed in a manifest with checksum and size.
async function artifactsWith(t, files) {
  const directory = path.join(await temporaryRoot(t), "artifacts");
  const manifest = { files: [] };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, "files", name)), { recursive: true });
    await writeFile(path.join(directory, "files", name), content);
    manifest.files.push({ path: name, sha256: `sha256:${"a".repeat(64)}`, size: Buffer.byteLength(content) });
  }
  return { directory, manifest };
}

function tarEntry(name, body) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12);
  header.write("0", 156);
  header.write("ustar\0", 257);
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

// What `npm pack` writes of a package: a gzip of a tar with one `package/` folder.
function npmTarball(manifest) {
  return gzipSync(Buffer.concat([tarEntry("package/package.json", Buffer.from(JSON.stringify(manifest))), Buffer.alloc(1024)]));
}

const refusal = (code) => ({ code });

test("the npm packer refuses a package that is private, has no readable or complete manifest, is at another version or has its tarball committed", async (t) => {
  const entry = { id: "sdk", packer: "npm", prepare: [], build: [], environment: [] };
  const recipe = async (files, fields = {}) => npmPacker.buildRecipe({ sourceRoot: await sourceWith(t, files), entry, ...fields });
  const manifest = (fields) => ({ "package.json": JSON.stringify({ name: "notes", version: "1.2.0", ...fields }) });

  const built = await recipe(manifest({}), { version: "1.2.0" });
  assert.deepEqual([built.packageName, built.version], ["notes", "1.2.0"]);
  assert.equal((await recipe(manifest({}))).version, "1.2.0", "no planned version accepts the source's own");

  await assert.rejects(recipe(manifest({ private: true })), refusal("VIBE64_PUBLISH_NPM_PACKAGE_PRIVATE"));
  await assert.rejects(recipe({}), refusal("VIBE64_PUBLISH_NPM_MANIFEST_UNREADABLE"));
  await assert.rejects(recipe({ "package.json": "{ not json" }), refusal("VIBE64_PUBLISH_NPM_MANIFEST_UNREADABLE"));
  await assert.rejects(recipe({ "package.json": JSON.stringify({ name: "notes" }) }), refusal("VIBE64_PUBLISH_NPM_MANIFEST_INCOMPLETE"));
  await assert.rejects(recipe({ "package.json": JSON.stringify({ version: "1.0.0" }) }), refusal("VIBE64_PUBLISH_NPM_MANIFEST_INCOMPLETE"));
  await assert.rejects(recipe(manifest({}), { version: "1.3.0" }), {
    code: "VIBE64_PUBLISH_NPM_SOURCE_VERSION_MISMATCH",
    message: "notes is version 1.2.0 in the saved commit, not 1.3.0. Save the prepared release first."
  });
  await assert.rejects(recipe({ ...manifest({ name: "@acme/notes" }), "acme-notes-1.2.0.tgz": "old" }), {
    code: "VIBE64_PUBLISH_NPM_OUTPUT_COMMITTED",
    message: "acme-notes-1.2.0.tgz is committed in the source; remove it so the build makes it fresh."
  });
  await assert.rejects(npmPacker.buildRecipe({ sourceRoot: "relative", entry }), refusal("VIBE64_PUBLISH_NPM_SOURCE_REQUIRED"));
});

test("the npm packer takes exactly one tarball of the planned version from a build", async (t) => {
  const tarball = npmTarball({ name: "notes", version: "1.2.0" });
  const checked = await npmPacker.checkArtifacts({ artifacts: await artifactsWith(t, { "notes-1.2.0.tgz": tarball }), version: "1.2.0" });
  assert.deepEqual(checked, { packageName: "notes", version: "1.2.0", files: ["notes-1.2.0.tgz"] });

  for (const files of [{}, { "a.tgz": tarball, "b.tgz": tarball }, { "notes-1.2.0.tgz": tarball, "README.md": "extra" }, { "notes.zip": "not a tarball" }]) {
    await assert.rejects(npmPacker.checkArtifacts({ artifacts: await artifactsWith(t, files), version: "1.2.0" }),
      refusal("VIBE64_PUBLISH_NPM_BUILD_TARBALL_COUNT"), Object.keys(files).join(","));
  }
  await assert.rejects(npmPacker.checkArtifacts({ artifacts: await artifactsWith(t, { "notes-1.2.0.tgz": tarball }), version: "1.3.0" }), {
    code: "VIBE64_PUBLISH_NPM_BUILD_VERSION_MISMATCH", message: "The tarball is version 1.2.0, not 1.3.0."
  });
  assert.equal((await npmPacker.checkArtifacts({ artifacts: await artifactsWith(t, { "notes-1.2.0.tgz": tarball }) })).version, "1.2.0");
});

test("the python-dist packer takes one sdist and wheels of one project and one version, and refuses anything else", async (t) => {
  const check = async (names, version = "1.2.0") => pythonDistPacker.checkArtifacts({
    artifacts: await artifactsWith(t, Object.fromEntries(names.map((name) => [name, "x"]))), version
  });
  const sdist = "weather_kit-1.2.0.tar.gz";
  const wheel = "weather_kit-1.2.0-py3-none-any.whl";
  assert.deepEqual(await check([sdist, wheel]), { project: "weather-kit", version: "1.2.0", files: [wheel, sdist] }, "listed in name order");
  assert.equal((await check([sdist, wheel, "weather_kit-1.2.0-cp312-cp312-manylinux_2_17_x86_64.whl"])).files.length, 3, "wheels for several platforms");
  assert.equal((await check([sdist, wheel], null)).version, "1.2.0", "no planned version takes the build's own");

  await assert.rejects(check([sdist, wheel, "notes.txt"]), refusal("VIBE64_PUBLISH_PYTHON_OUTPUT_FOREIGN"));
  await assert.rejects(check([sdist]), refusal("VIBE64_PUBLISH_PYTHON_DISTRIBUTION_COUNT"));
  await assert.rejects(check([wheel]), refusal("VIBE64_PUBLISH_PYTHON_DISTRIBUTION_COUNT"));
  await assert.rejects(check([sdist, "weather_kit-1.1.0.tar.gz", wheel]), refusal("VIBE64_PUBLISH_PYTHON_DISTRIBUTION_COUNT"));
  await assert.rejects(check([sdist, "weather_kit-1.1.0-py3-none-any.whl"]), refusal("VIBE64_PUBLISH_PYTHON_OUTPUT_MIXED"));
  await assert.rejects(check([sdist, "other_kit-1.2.0-py3-none-any.whl"]), refusal("VIBE64_PUBLISH_PYTHON_OUTPUT_MIXED"));
  await assert.rejects(check([sdist, wheel], "1.3.0"), {
    code: "VIBE64_PUBLISH_PYTHON_BUILD_VERSION_MISMATCH", message: "The build produced version 1.2.0, not 1.3.0."
  });
  // A prerelease is spelled as PyPI spells it.
  assert.equal((await check(["weather_kit-1.2.0rc1.tar.gz", "weather_kit-1.2.0rc1-py3-none-any.whl"], "1.2.0-rc.1")).version, "1.2.0rc1");
});

test("the python-dist packer refuses a source at another version than the plan and a committed Output folder", async (t) => {
  const entry = { id: "weather", packer: "python-dist", prepare: [], build: [], environment: [], output: "dist", versionFrom: "pyproject.toml" };
  const recipe = async (files, fields = {}) => pythonDistPacker.buildRecipe({ sourceRoot: await sourceWith(t, files), entry, ...fields });
  const pyproject = { "pyproject.toml": "[project]\nname = \"weather-kit\"\nversion = \"1.2.0\"\n" };

  assert.equal((await recipe(pyproject, { version: "1.2.0" })).version, "1.2.0");
  await assert.rejects(recipe(pyproject, { version: "1.3.0" }), {
    code: "VIBE64_PUBLISH_PYTHON_SOURCE_VERSION_MISMATCH",
    message: "pyproject.toml is version 1.2.0 in the saved commit, not 1.3.0. Save the prepared release first."
  });
  await assert.rejects(recipe({ ...pyproject, "dist/weather_kit-1.2.0.tar.gz": "old" }, { version: "1.2.0" }), {
    code: "VIBE64_PUBLISH_PYTHON_OUTPUT_COMMITTED",
    message: "dist is committed in the source; remove it so the build makes it fresh."
  });
  await assert.rejects(pythonDistPacker.buildRecipe({ sourceRoot: "relative", entry }), refusal("VIBE64_PUBLISH_PYTHON_SOURCE_REQUIRED"));
});

test("the web-bundle packer needs an Output folder inside the project, and a build of one folder with an index.html at its top", async (t) => {
  const sourceRoot = await sourceWith(t, { "package.json": "{}" });
  const recipe = (entry) => webBundlePacker.buildRecipe({ sourceRoot, entry: { id: "web", prepare: [], build: [], environment: [], ...entry } });
  assert.deepEqual((await recipe({ output: "dist" })).outputs, [path.join(sourceRoot, "dist")]);
  for (const output of [undefined, "", ".", "..", "../outside"]) {
    await assert.rejects(recipe({ output }), { code: "VIBE64_PUBLISH_WEB_OUTPUT_OUTSIDE" }, String(output));
  }
  await assert.rejects(webBundlePacker.buildRecipe({ sourceRoot: "relative", entry: {} }), refusal("VIBE64_PUBLISH_WEB_SOURCE_REQUIRED"));

  const good = await artifactsWith(t, { "dist/index.html": "<html>", "dist/assets/app.js": "x" });
  assert.equal(webRoot(good).name, "dist");
  assert.deepEqual(await webBundlePacker.checkArtifacts({ artifacts: good }), { root: "dist", files: ["dist/index.html", "dist/assets/app.js"] });
  for (const files of [{ "dist/app.js": "x" }, { "dist/sub/index.html": "x" }, { "dist/index.html": "x", "other/index.html": "x" }, {}]) {
    await assert.rejects(webBundlePacker.checkArtifacts({ artifacts: await artifactsWith(t, files) }),
      refusal("VIBE64_PUBLISH_WEB_BUNDLE_INVALID"), Object.keys(files).join(","));
  }
});

test("the capacitor packer takes exactly one unsigned APK that is a ZIP", async (t) => {
  const apk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("rest of the archive")]);
  const checked = await capacitorPacker.checkArtifacts({ artifacts: await artifactsWith(t, { "notes-1.0.0-unsigned.apk": apk }) });
  assert.deepEqual([checked.apk, checked.files], ["notes-1.0.0-unsigned.apk", ["notes-1.0.0-unsigned.apk"]]);
  for (const files of [{}, { "a-unsigned.apk": apk, "b-unsigned.apk": apk }, { "notes-1.0.0.apk": apk }, { "notes-unsigned.apk": apk, "notes.txt": "x" }]) {
    await assert.rejects(capacitorPacker.checkArtifacts({ artifacts: await artifactsWith(t, files) }),
      refusal("VIBE64_PUBLISH_CAPACITOR_APK_COUNT"), Object.keys(files).join(","));
  }
  await assert.rejects(capacitorPacker.checkArtifacts({ artifacts: await artifactsWith(t, { "notes-1.0.0-unsigned.apk": "PK\u0002\u0001 not a zip" }) }), {
    code: "VIBE64_PUBLISH_CAPACITOR_NOT_APK", message: "notes-1.0.0-unsigned.apk is not an APK."
  });
});

test("two built files of one name are refused as an upload set, and the files list by name", async (t) => {
  const { directory, manifest } = await artifactsWith(t, { "b/notes-1.0.0.tgz": "b", "a/readme.txt": "a" });
  assert.deepEqual(artifactFiles({ directory, manifest }).map((file) => file.name), ["notes-1.0.0.tgz", "readme.txt"]);
  const duplicated = await artifactsWith(t, { "one/notes.tgz": "1", "two/notes.tgz": "2" });
  assert.throws(() => artifactFiles(duplicated), {
    code: "VIBE64_PUBLISH_ARTIFACT_NAME_DUPLICATE", message: "Two built files are both named notes.tgz; uploads need distinct names."
  });
});

test("a registry's settings, address and tool command are refused unless they are an object, an http(s) address with no user name and an argv list", () => {
  assert.deepEqual(settingsOf({ id: "npm" }), {});
  assert.deepEqual(settingsOf({ id: "npm", settings: { registry: "x" } }), { registry: "x" });
  for (const settings of [null, "text", 7, ["a"]]) {
    assert.throws(() => settingsOf({ id: "npm", settings }), { code: "VIBE64_PUBLISH_TARGET_INVALID", message: "Target npm has invalid settings." }, JSON.stringify(settings));
  }

  assert.equal(httpUrl("https://registry.example.test/npm", "The registry"), "https://registry.example.test/npm/");
  assert.equal(httpUrl("http://127.0.0.1:4873/", "The registry"), "http://127.0.0.1:4873/");
  for (const value of ["https://user:token@registry.example.test/", "https://user@registry.example.test/", "ftp://registry.example.test/", "file:///etc/passwd"]) {
    assert.throws(() => httpUrl(value, "The registry"), {
      code: "VIBE64_PUBLISH_TARGET_ADDRESS_HAS_USER", message: "The registry must be an http or https address without a user name."
    }, value);
  }
  for (const value of ["not an address", "", undefined]) {
    assert.throws(() => httpUrl(value, "The registry"), { code: "VIBE64_PUBLISH_TARGET_ADDRESS_INVALID", message: "The registry must be an http or https address." }, String(value));
  }

  assert.deepEqual(commandPrefix(undefined, ["npm"], "npm"), ["npm"]);
  assert.deepEqual(commandPrefix(["node", "npm.js"], ["npm"], "npm"), ["node", "npm.js"]);
  for (const value of [[], "npm", [""], ["npm", 7], null, {}]) {
    assert.throws(() => commandPrefix(value, ["npm"], "The npm command"), {
      code: "VIBE64_PUBLISH_TARGET_COMMAND_INVALID", message: "The npm command must be a non-empty argv list."
    }, JSON.stringify(value));
  }
});

test("a build made without a plan is stored under a key that changes with each thing Vibe64 pins for its bytes", () => {
  const base = { commit: "a".repeat(40), packageId: "sdk", packagingHash: `sha256:${"b".repeat(64)}`, version: "1.2.0" };
  const key = buildOnlyKey(base);
  assert.match(key, /^sha256:[0-9a-f]{64}$|^[0-9a-f]{64}$/u);
  assert.equal(buildOnlyKey({ ...base }), key, "the same inputs, the same key");
  const changes = {
    commit: "c".repeat(40), packageId: "other", packagingHash: `sha256:${"d".repeat(64)}`, version: "1.2.1", versionCode: 7, template: "android-1"
  };
  const keys = new Set([key]);
  for (const [name, value] of Object.entries(changes)) {
    const changed = buildOnlyKey({ ...base, [name]: value });
    assert.notEqual(changed, key, `${name} is part of the key`);
    keys.add(changed);
  }
  assert.equal(keys.size, 1 + Object.keys(changes).length, "no two changes share a key");
  assert.notEqual(buildOnlyKey({ ...base, versionCode: 7 }), buildOnlyKey({ ...base, versionCode: 8 }));
  assert.notEqual(buildOnlyKey({ ...base, template: "android-1" }), buildOnlyKey({ ...base, template: "android-2" }));
  assert.equal(buildOnlyKey({ ...base, versionCode: null, template: null }), key, "null means not given");
});

test("the build environment carries the commit's time as SOURCE_DATE_EPOCH unless the package declares its own, and refuses a time that is not whole seconds", () => {
  const entry = { environment: [{ name: "FLAVOUR", value: "plain" }] };
  assert.deepEqual(sourceDateEnvironment(entry, 1_700_000_000), [
    { name: "FLAVOUR", value: "plain" }, { name: "SOURCE_DATE_EPOCH", value: "1700000000" }
  ]);
  assert.deepEqual(sourceDateEnvironment(entry, 0).at(-1), { name: "SOURCE_DATE_EPOCH", value: "0" });
  assert.deepEqual(sourceDateEnvironment(entry, null), [{ name: "FLAVOUR", value: "plain" }]);
  assert.deepEqual(sourceDateEnvironment(entry, undefined), [{ name: "FLAVOUR", value: "plain" }]);
  const declared = { environment: [{ name: "SOURCE_DATE_EPOCH", value: "42" }] };
  assert.deepEqual(sourceDateEnvironment(declared, 1_700_000_000), [{ name: "SOURCE_DATE_EPOCH", value: "42" }], "a declared value wins");
  assert.deepEqual(sourceDateEnvironment(declared, -1), [{ name: "SOURCE_DATE_EPOCH", value: "42" }], "and is never judged against the commit's time");
  for (const time of [-1, 1.5, "1700000000", Number.NaN]) {
    assert.throws(() => sourceDateEnvironment(entry, time), { code: "VIBE64_PUBLISH_COMMIT_TIME_INVALID" }, String(time));
  }
  assert.notEqual(sourceDateEnvironment(entry, 5), entry.environment, "the declared list is copied, never changed");
  assert.equal(entry.environment.length, 1);
});
