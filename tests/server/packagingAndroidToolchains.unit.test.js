// Android toolchains: the SDK licence is shown, never accepted on the person's
// behalf; installs refuse without their recorded acceptance of the current text;
// downloads keep nothing that fails its pinned checksum.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, readlink, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  __testables,
  androidSdkLicence,
  describeAndroidSdk,
  installAndroidSdk
} from "../../packages/vibe64-packaging/src/server/toolchains/androidSdk.js";
import { downloadVerified, unpackInto } from "../../packages/vibe64-packaging/src/server/toolchains/download.js";
import { describeJdk, findJdk } from "../../packages/vibe64-packaging/src/server/toolchains/jdk.js";
import { fakeAndroidSdk, fakeToolchains } from "./packagingAndroidTestTools.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

const { licenceFromRepository } = __testables;

const LICENCE = "Terms &amp; Conditions\n\n1. You &lt;must&gt; read this.\n";
const REPOSITORY = `<?xml version="1.0"?><repo><license id="android-sdk-license" type="text">${LICENCE}</license>`
  + "<license id=\"android-sdk-preview-license\" type=\"text\">Preview</license></repo>";

function fetchStub(routes, seen = []) {
  return async (url) => {
    seen.push(url);
    const body = routes[url];
    if (body === undefined) return new Response("missing", { status: 404 });
    return new Response(body, { status: 200 });
  };
}

test("the SDK licence is the repository's exact text with a stable hash", async () => {
  const licence = licenceFromRepository(REPOSITORY);
  assert.equal(licence.id, "android-sdk-license");
  assert.equal(licence.text, "Terms & Conditions\n\n1. You <must> read this.");
  assert.equal(licence.hash, `sha256:${createHash("sha256").update(licence.text).digest("hex")}`);
  assert.deepEqual(licence.packages, ["platforms;android-37.0", "build-tools;36.0.0"]);
  assert.equal(licence.termsUrl, "https://developer.android.com/studio/terms");
  const fetched = await androidSdkLicence({ fetchImpl: fetchStub({ "https://repo.invalid/r.xml": REPOSITORY }), repositoryUrl: "https://repo.invalid/r.xml" });
  assert.deepEqual(fetched, licence);
  assert.throws(() => licenceFromRepository("<repo/>"), /has no android-sdk-license text/u);
});

test("installing the SDK refuses without the person's acceptance of the current text, before downloading anything", async (t) => {
  const directory = await temporaryFolder(t, "vibe64-sdk-");
  const javaHome = (await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"))).javaHome;
  const { hash } = licenceFromRepository(REPOSITORY);
  const attempt = async (acceptance, code) => {
    const seen = [];
    await assert.rejects(
      installAndroidSdk({ baseEnvironment: process.env, directory, javaHome, acceptance, repositoryUrl: "https://repo.invalid/r.xml" }, {
        fetchImpl: fetchStub({ "https://repo.invalid/r.xml": REPOSITORY }, seen),
        runCommand: async () => { throw new Error("no tool may run"); }
      }),
      (error) => error.code === code
    );
    assert.deepEqual(seen, ["https://repo.invalid/r.xml"], "only the licence was fetched");
  };
  const notAccepted = "VIBE64_PUBLISH_LICENCE_NOT_ACCEPTED";
  await attempt(undefined, notAccepted);
  await attempt({ id: "android-sdk-license", hash: "sha256:" + "0".repeat(64), acceptedBy: "ada", acceptedAt: "2026-10-23T00:00:00Z" }, notAccepted);
  await attempt({ id: "android-sdk-preview-license", hash, acceptedBy: "ada", acceptedAt: "2026-10-23T00:00:00Z" }, notAccepted);
  await attempt({ id: "android-sdk-license", hash, acceptedBy: "", acceptedAt: "2026-10-23T00:00:00Z" }, "VIBE64_PUBLISH_LICENCE_ACCEPTANCE_INCOMPLETE");
  assert.deepEqual(await readdir(directory), []);
});

// An SDK folder whose pinned command-line tools are already downloaded and unpacked, so an install runs only sdkmanager.
async function sdkWithTools(t) {
  const directory = await temporaryFolder(t, "vibe64-sdk-install-");
  await mkdir(path.join(directory, "downloads"), { recursive: true });
  await writeFile(path.join(directory, "downloads", "commandlinetools-linux-16111833_latest.zip"), "zip");
  await mkdir(path.join(directory, "cmdline-tools", "latest", "bin"), { recursive: true });
  return directory;
}

test("an sdkmanager run that leaves a package out fails the install with what it said, never ready", async (t) => {
  const directory = await sdkWithTools(t);
  const javaHome = (await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"))).javaHome;
  const licence = licenceFromRepository(REPOSITORY);
  const acceptance = { id: licence.id, hash: licence.hash, acceptedBy: "ada", acceptedAt: "2026-12-03T00:00:00Z" };
  await assert.rejects(
    installAndroidSdk(
      { baseEnvironment: process.env, directory, javaHome, acceptance, platform: "linux-x64", repositoryUrl: "https://repo.invalid/r.xml" },
      {
        fetchImpl: fetchStub({ "https://repo.invalid/r.xml": REPOSITORY }),
        runCommand: async () => ({ ok: true, exitCode: 0, stdout: "Skipping following packages as the license is not accepted:\nAndroid SDK Platform 37.0\n", stderr: "" })
      }
    ),
    (error) => error.code === "VIBE64_PUBLISH_SDK_INSTALL_INCOMPLETE" &&
      error.message === `sdkmanager finished without installing platforms;android-37.0, build-tools;36.0.0 into ${directory}.` &&
      /Skipping following packages as the license is not accepted/u.test(error.details.output)
  );
  assert.equal((await describeAndroidSdk({ androidHome: directory })).ok, false);
});

test("downloads land only when their pinned checksum matches", async (t) => {
  const directory = await temporaryFolder(t, "vibe64-downloads-");
  const bytes = Buffer.from("toolchain bytes");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const fetchImpl = fetchStub({ "https://dl.invalid/tool.zip": bytes });
  await assert.rejects(
    downloadVerified({ url: "https://dl.invalid/tool.zip", file: "tool.zip", sha256: "f".repeat(64) }, directory, { fetchImpl }),
    (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_CHECKSUM_MISMATCH" && /does not match its pinned checksum/u.test(error.message)
  );
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(
    downloadVerified({ url: "https://dl.invalid/tool.zip", file: "tool.zip", sha256, size: 3 }, directory, { fetchImpl }),
    /larger than expected/u
  );
  assert.deepEqual(await readdir(directory), []);
  const file = await downloadVerified({ url: "https://dl.invalid/tool.zip", file: "tool.zip", sha256, size: bytes.length }, directory, { fetchImpl });
  assert.equal(file, path.join(directory, "tool.zip"));
  assert.equal((await stat(file)).size, bytes.length);
  assert.equal(await downloadVerified({ url: "https://dl.invalid/gone", file: "tool.zip", sha256 }, directory, { fetchImpl: fetchStub({}) }), file);
});

test("a download is created 0644 less the umask, as it always was: under the managed umask 0007 it is 0640", async (t) => {
  const directory = await temporaryFolder(t, "vibe64-download-mode-");
  const bytes = Buffer.from("toolchain bytes");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const previous = process.umask(0o007);
  try {
    const file = await downloadVerified({ url: "https://dl.invalid/tool.zip", file: "tool.zip", sha256 }, directory,
      { fetchImpl: fetchStub({ "https://dl.invalid/tool.zip": bytes }) });
    assert.equal((await stat(file)).mode & 0o777, 0o640);
  } finally {
    process.umask(previous);
  }
});

test("toolchain descriptions say what is missing", async (t) => {
  const { javaHome, androidHome } = await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"));
  assert.deepEqual(await describeJdk({ baseEnvironment: process.env, javaHome }), { ok: true, javaHome, version: "21.0.9", major: 21, message: "Java 21.0.9." });
  assert.equal((await describeJdk({ baseEnvironment: process.env, javaHome: path.join(javaHome, "missing") })).ok, false);
  assert.equal((await findJdk({ directory: null, baseEnvironment: { JAVA_HOME: javaHome, PATH: "/nonexistent" } })).javaHome, javaHome);
  assert.equal((await describeAndroidSdk({ androidHome })).ok, true);
  const empty = await describeAndroidSdk({ androidHome: path.join(androidHome, "none") });
  assert.deepEqual(empty.missing, ["platforms;android-37.0", "build-tools;36.0.0"]);
});

test("an SDK set up for Capacitor 8 lacks Capacitor 9's platform and build-tools until they are downloaded beside it", async (t) => {
  const androidHome = path.join(await temporaryFolder(t, "vibe64-old-sdk-"), "android-sdk");
  await fakeAndroidSdk(androidHome, { platform: "android-36", buildTools: "35.0.0" });
  const before = await describeAndroidSdk({ androidHome });
  assert.equal(before.ok, false);
  assert.deepEqual(before.missing, ["platforms;android-37.0", "build-tools;36.0.0"]);
  assert.equal(before.message, `The Android SDK at ${androidHome} lacks platforms;android-37.0, build-tools;36.0.0.`);
  await fakeAndroidSdk(androidHome);
  const after = await describeAndroidSdk({ androidHome });
  assert.equal(after.ok, true);
  assert.equal(after.buildTools.apksigner, path.join(androidHome, "build-tools", "36.0.0", "apksigner"));
});

// A minimal zip writer: [{ name, data, mode }] with deflate, as Google's archives use.
function zipOf(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data = "", mode = 0o100644 } of entries) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.from(data);
    const body = name.endsWith("/") ? Buffer.alloc(0) : deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test("zips unpack without a system unzip, keeping executable bits and inner links, and never outside", async (t) => {
  const root = await temporaryFolder(t, "vibe64-zip-");
  const archive = path.join(root, "tools.zip");
  await writeFile(archive, zipOf([
    { name: "cmdline-tools/", mode: 0o040755 },
    { name: "cmdline-tools/bin/sdkmanager", data: "#!/bin/sh\necho sdk\n", mode: 0o100755 },
    { name: "cmdline-tools/lib/README", data: "x".repeat(5000) },
    { name: "cmdline-tools/bin/current", data: "sdkmanager", mode: 0o120777 }
  ]));
  const out = path.join(root, "out");
  await unpackInto(archive, out, { inner: "cmdline-tools", kind: "zip", baseEnvironment: process.env });
  assert.equal(await readFile(path.join(out, "bin", "sdkmanager"), "utf8"), "#!/bin/sh\necho sdk\n");
  assert.equal((await stat(path.join(out, "bin", "sdkmanager"))).mode & 0o777, 0o755);
  assert.equal((await readFile(path.join(out, "lib", "README"), "utf8")).length, 5000);
  assert.equal(await readlink(path.join(out, "bin", "current")), "sdkmanager");

  for (const [name, entry, code] of [
    ["escape.zip", { name: "../evil", data: "x" }, "VIBE64_PUBLISH_TOOLCHAIN_ENTRY_OUTSIDE"],
    ["link.zip", { name: "evil", data: "/etc/passwd", mode: 0o120777 }, "VIBE64_PUBLISH_TOOLCHAIN_LINK_OUTSIDE"]
  ]) {
    await writeFile(path.join(root, name), zipOf([entry]));
    await assert.rejects(
      unpackInto(path.join(root, name), path.join(root, `out-${name}`), { inner: "cmdline-tools", kind: "zip", baseEnvironment: process.env }),
      (error) => error.code === code && /outside its folder/u.test(error.message)
    );
  }
  assert.equal(await stat(path.join(root, "evil")).catch(() => null), null);
});
