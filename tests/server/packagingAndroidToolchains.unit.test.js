// Android toolchains: the SDK licence is shown, never accepted on the person's
// behalf; installs refuse without their recorded acceptance of the current text;
// downloads keep nothing that fails its pinned checksum.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, readlink, stat, truncate, writeFile } from "node:fs/promises";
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
import { archiveLimitMs } from "../../packages/vibe64-execution/src/server/archiveProgress.js";
import { describeJdk, findJdk, installJdk } from "../../packages/vibe64-packaging/src/server/toolchains/jdk.js";
import { fakeAndroidSdk, fakeToolchains } from "./packagingAndroidTestTools.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

const { PINNED_COMMAND_LINE_TOOLS, licenceFromRepository } = __testables;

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
  await writeFile(path.join(directory, "downloads", "commandlinetools-linux-15859902_latest.zip"), "zip");
  await mkdir(path.join(directory, "cmdline-tools", "22.0", "bin"), { recursive: true });
  return directory;
}

test("the SDK is installed by command-line tools 22.0's own sdkmanager, never one that hands over to a downloaded Android CLI", async (t) => {
  // 23.0 and later make bin/sdkmanager a script that runs bin/android, which downloads Google's Android CLI from a
  // "latest" address at run time (no version or checksum to pin) and sends usage data unless told not to.
  assert.deepEqual(PINNED_COMMAND_LINE_TOOLS, {
    "linux-x64": {
      version: "22.0",
      url: "https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip",
      file: "commandlinetools-linux-15859902_latest.zip",
      size: 181833628,
      sha256: "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583"
    }
  });

  // A folder set up by an earlier release holds 23.0 as cmdline-tools/latest; the install never runs it.
  const directory = await sdkWithTools(t);
  await mkdir(path.join(directory, "cmdline-tools", "latest", "bin"), { recursive: true });
  const javaHome = (await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"))).javaHome;
  const licence = licenceFromRepository(REPOSITORY);
  const ran = [];
  await installAndroidSdk(
    {
      baseEnvironment: { PATH: "/usr/bin:/bin", ANDROID_CLI_BIN: "/elsewhere/android", JAVA_HOME: "/other/jdk" },
      directory,
      javaHome,
      acceptance: { id: licence.id, hash: licence.hash, acceptedBy: "ada", acceptedAt: "2026-12-03T00:00:00Z" },
      platform: "linux-x64",
      repositoryUrl: "https://repo.invalid/r.xml",
      tempRoot: await temporaryFolder(t, "vibe64-sdk-temp-")
    },
    {
      fetchImpl: fetchStub({ "https://repo.invalid/r.xml": REPOSITORY }),
      runCommand: async (request) => {
        // Its analytics report only when analytics.settings there opts in; the folder is new and empty for each run.
        ran.push({ ...request, androidUserHome: await readdir(request.env.ANDROID_USER_HOME).catch((error) => error.code) });
        await fakeAndroidSdk(directory);
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      }
    }
  );
  assert.equal(ran.length, 1);
  const [{ command, args, env, cwd, androidUserHome }] = ran;
  assert.equal(command, path.join(directory, "cmdline-tools", "22.0", "bin", "sdkmanager"));
  assert.deepEqual(args, [`--sdk_root=${directory}`, "platforms;android-37.0", "build-tools;36.0.0"]);
  assert.deepEqual(Object.keys(env).sort(), ["ANDROID_USER_HOME", "HOME", "JAVA_HOME", "JAVA_TOOL_OPTIONS", "PATH"]);
  assert.equal(env.JAVA_HOME, javaHome);
  assert.equal(env.HOME, cwd);
  assert.equal(env.ANDROID_USER_HOME, path.join(cwd, ".android"));
  assert.equal(androidUserHome, "ENOENT", "no analytics.settings opts sdkmanager in");
});

test("the person's recorded acceptance becomes sdkmanager's licence record before it runs, and only then", async (t) => {
  const directory = await sdkWithTools(t);
  const javaHome = (await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"))).javaHome;
  // A licence laid out as Google's is: wrapped lines, indentation, runs of spaces, paragraphs.
  const repository = "<repo><license id=\"android-sdk-license\" type=\"text\">Terms\n   and   Conditions\n\n1. You must\n\tread this.\n</license></repo>";
  const licence = licenceFromRepository(repository);
  // sdkmanager 22.0 hashes the text as its TrimStringAdapter reads it: whitespace runs and single line breaks become
  // one space, paragraphs stay, the ends are trimmed; then License.getLicenseHash takes the SHA-1 of its UTF-8. Read
  // so, Google's android-sdk-license is the 24333f8a63b6825ea9c5514f83c2829b004d1fee every SDK records.
  const sdkmanagerHash = createHash("sha1").update("Terms and Conditions\n\n1. You must read this.", "utf8").digest("hex");
  const acceptance = { id: licence.id, hash: licence.hash, acceptedBy: "ada", acceptedAt: "2026-12-03T00:00:00Z" };
  const install = (runCommand) => installAndroidSdk(
    { baseEnvironment: process.env, directory, javaHome, acceptance, platform: "linux-x64", repositoryUrl: "https://repo.invalid/r.xml" },
    { fetchImpl: fetchStub({ "https://repo.invalid/r.xml": repository }), runCommand }
  );
  const record = path.join(directory, "licenses", "android-sdk-license");
  const seenRecords = [];
  await install(async () => {
    seenRecords.push(await readFile(record, "utf8"));
    await fakeAndroidSdk(directory);
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  });
  assert.deepEqual(seenRecords, [`${sdkmanagerHash}\n`], "sdkmanager found the person's acceptance when it ran");

  // An earlier record keeps its lines; the person's is added once.
  await writeFile(record, "\nfeedfacefeedfacefeedfacefeedfacefeedface");
  await install(async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
  await install(async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
  assert.equal(await readFile(record, "utf8"), `\nfeedfacefeedfacefeedfacefeedfacefeedface\n${sdkmanagerHash}\n`);
});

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

test("a tarball's unpack is bounded by the archive's size, so a large toolchain is never cut off for it", async (t) => {
  const root = await temporaryFolder(t, "vibe64-tar-bound-");
  const archive = path.join(root, "jdk.tar.gz");
  const size = 3 * 1024 ** 3;
  await writeFile(archive, "");
  await truncate(archive, size);
  const requests = [];
  const runCommand = async (request) => {
    requests.push(request);
    await mkdir(path.join(request.cwd, "jdk"), { recursive: true });
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  };
  await unpackInto(archive, path.join(root, "out"), { inner: "jdk", kind: "tar", baseEnvironment: process.env, runCommand });
  assert.deepEqual(requests.map((request) => request.command), ["tar"]);
  assert.equal(requests[0].timeout, archiveLimitMs(size));
  assert.ok(requests[0].timeout > 10 * 60_000);
});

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

// Each check above reads an entry's path as text, which a link the unpack made earlier can make wrong: on disk a path
// below a link goes where the link points. The unpacking folder sits in `root`, so a write that escapes it lands here.
test("a zip whose earlier links lead a later entry out of its folder never writes outside it", async (t) => {
  const root = await temporaryFolder(t, "vibe64-zip-chain-");
  for (const [name, entries, code] of [
    // l1 is the unpacking folder; l2, made below l1, is really beside it and names the folder above; evil goes there.
    ["chain.zip", [
      { name: "cmdline-tools/l1", data: "..", mode: 0o120777 },
      { name: "cmdline-tools/l1/l2", data: "..", mode: 0o120777 },
      { name: "cmdline-tools/l1/l2/evil", data: "x" }
    ], "VIBE64_PUBLISH_TOOLCHAIN_ENTRY_OUTSIDE"],
    // l4's target reads as inside, but passes through l1, so it names the folder above; a file entry l4 writes through it.
    ["relink.zip", [
      { name: "cmdline-tools/l1", data: "..", mode: 0o120777 },
      { name: "cmdline-tools/l4", data: "l1/../evil", mode: 0o120777 },
      { name: "cmdline-tools/l4", data: "x" }
    ], "VIBE64_PUBLISH_TOOLCHAIN_LINK_OUTSIDE"]
  ]) {
    await writeFile(path.join(root, name), zipOf(entries));
    await assert.rejects(
      unpackInto(path.join(root, name), path.join(root, `out-${name}`), { inner: "cmdline-tools", kind: "zip", baseEnvironment: process.env }),
      (error) => error.code === code && /outside its folder/u.test(error.message),
      name
    );
    assert.equal(await stat(path.join(root, "evil")).catch(() => null), null, `${name} wrote outside its folder`);
  }
});

// A link was judged against the links made before it, and against the unpacking folder rather than the one folder of it
// that is installed: a link through a later link, or one naming the unpacking folder, was left leading out.
test("no link of an installed zip leads out of its folder, whatever order the archive lists its entries in", async (t) => {
  const root = await temporaryFolder(t, "vibe64-zip-late-link-");
  for (const [name, entries] of [
    // a reads as cmdline-tools' parent, inside the unpacking folder; once x is made, a really names the parent of that.
    ["later.zip", [
      { name: "cmdline-tools/a", data: "x/../..", mode: 0o120777 },
      { name: "cmdline-tools/x", data: ".", mode: 0o120777 }
    ]],
    // l1 names the unpacking folder, which is inside it; installed, cmdline-tools becomes the destination, and l1 its parent.
    ["unpacking.zip", [{ name: "cmdline-tools/l1", data: "..", mode: 0o120777 }]]
  ]) {
    await writeFile(path.join(root, name), zipOf(entries));
    const out = path.join(root, `out-${name}`);
    await assert.rejects(
      unpackInto(path.join(root, name), out, { inner: "cmdline-tools", kind: "zip", baseEnvironment: process.env }),
      (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_LINK_OUTSIDE" && /outside its folder/u.test(error.message),
      name
    );
    assert.equal(await stat(out).catch(() => null), null, `${name} installed nothing`);
  }
});

// What a person reads when an archive is not what the pin promised: each refusal names its code, and nothing is
// installed (the unpacking folder is removed and the destination never appears).
test("a malformed or unsupported zip is refused with its own code, and installs nothing", async (t) => {
  const root = await temporaryFolder(t, "vibe64-zip-malformed-");
  const good = zipOf([{ name: "cmdline-tools/bin/sdkmanager", data: "#!/bin/sh\n", mode: 0o100755 }]);
  const centralAt = good.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(centralAt > 0, "the fixture holds a central directory");
  const damaged = Buffer.from(good);
  damaged.writeUInt32LE(0, centralAt);
  const unsupported = Buffer.from(good);
  unsupported.writeUInt16LE(12, centralAt + 10);
  const noInnerFolder = zipOf([{ name: "other/file", data: "x" }]);
  for (const [name, bytes, code, message] of [
    ["notzip.zip", Buffer.from("this is not a zip archive"), "VIBE64_PUBLISH_TOOLCHAIN_ZIP_INVALID", /notzip\.zip is not a zip archive/u],
    ["damaged.zip", damaged, "VIBE64_PUBLISH_TOOLCHAIN_ZIP_DAMAGED", /damaged\.zip has a damaged central directory/u],
    ["method12.zip", unsupported, "VIBE64_PUBLISH_TOOLCHAIN_COMPRESSION_UNSUPPORTED", /unsupported compression for cmdline-tools\/bin\/sdkmanager/u],
    ["nofolder.zip", noInnerFolder, "VIBE64_PUBLISH_TOOLCHAIN_ARCHIVE_FOLDER_ABSENT", /nofolder\.zip has no cmdline-tools folder/u]
  ]) {
    await writeFile(path.join(root, name), bytes);
    const out = path.join(root, `out-${name}`);
    await assert.rejects(
      unpackInto(path.join(root, name), out, { inner: "cmdline-tools", kind: "zip", baseEnvironment: process.env }),
      (error) => error.code === code && message.test(error.message),
      name
    );
    assert.equal(await stat(out).catch(() => null), null, `${name} installed nothing`);
  }
  assert.deepEqual((await readdir(root)).filter((entry) => entry.includes("unpacking")), [], "no unpacking folder is left behind");
});

test("a download needs a full pin, and says whether the network or the server failed", async (t) => {
  const directory = await temporaryFolder(t, "vibe64-download-refusals-");
  const sha256 = "a".repeat(64);
  const url = "https://dl.invalid/tool.zip";
  const neverFetched = async () => { throw new Error("nothing may be fetched without a full pin"); };
  for (const archive of [
    { url, file: "tool.zip" },
    { url, file: "tool.zip", sha256: "abc123" },
    { url, file: "tool.zip", sha256: "G".repeat(64) },
    { file: "tool.zip", sha256 },
    { url, sha256 }
  ]) {
    await assert.rejects(
      downloadVerified(archive, directory, { fetchImpl: neverFetched }),
      (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_PIN_INVALID" && /needs a pinned URL, file name and checksum/u.test(error.message),
      JSON.stringify(archive)
    );
  }
  await assert.rejects(
    downloadVerified({ url, file: "tool.zip", sha256 }, directory, {
      fetchImpl: async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); }
    }),
    (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_UNREACHABLE" && error.message === "Could not download tool.zip: ENOTFOUND."
  );
  await assert.rejects(
    downloadVerified({ url, file: "tool.zip", sha256 }, directory, { fetchImpl: async () => new Response("down", { status: 500 }) }),
    (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_FAILED" && error.message === "Downloading tool.zip failed with HTTP 500."
  );
  assert.deepEqual(await readdir(directory), [], "no failed download leaves a file");
});

const ACCEPTED_AT = "2026-12-03T00:00:00Z";

test("a Java that is too old is never used, and the JDK and SDK installs refuse a platform with no pin", async (t) => {
  const { javaHome } = await fakeToolchains(await temporaryFolder(t, "vibe64-old-java-"));
  const javaSays = (text) => async () => ({ ok: true, exitCode: 0, stdout: "", stderr: text });
  const old = await describeJdk({ baseEnvironment: process.env, javaHome }, { runCommand: javaSays("openjdk version \"17.0.2\" 2022-01-18\n") });
  assert.deepEqual(old, {
    ok: false, javaHome, version: "17.0.2", major: 17, message: "Java 17.0.2 is too old; Android builds need Java 21 or newer."
  });
  const found = await findJdk({ directory: null, baseEnvironment: { JAVA_HOME: javaHome, PATH: "/nonexistent" } }, {
    runCommand: javaSays("openjdk version \"17.0.2\" 2022-01-18\n")
  });
  assert.equal(found.ok, false);
  assert.equal(found.javaHome, null);
  assert.match(found.message, /Java 17\.0\.2 is too old/u);
  assert.equal((await describeJdk({ baseEnvironment: process.env, javaHome }, { runCommand: javaSays("openjdk version \"21.0.9\"\n") })).ok, true);

  const directory = await temporaryFolder(t, "vibe64-jdk-unsupported-");
  await assert.rejects(
    installJdk({ directory, platform: "freebsd-x64", baseEnvironment: process.env }, { fetchImpl: async () => { throw new Error("no download"); } }),
    (error) => error.code === "VIBE64_PUBLISH_JDK_PLATFORM_UNSUPPORTED" && /no pinned JDK for freebsd-x64/u.test(error.message)
  );
  assert.deepEqual(await readdir(directory), []);

  // A JDK folder that is already installed but reports Java 17 is refused, not handed back as ready.
  // The pin's own archive name and folder, read from the address the install asks for.
  let pinnedUrl = "";
  await assert.rejects(
    installJdk({ directory, platform: "linux-x64", baseEnvironment: process.env }, {
      fetchImpl: async (url) => { pinnedUrl = decodeURIComponent(url); throw new Error("offline"); }
    }),
    (error) => error.code === "VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_UNREACHABLE"
  );
  const archiveName = pinnedUrl.split("/").at(-1);
  const folder = /\/(jdk-[^/]+)\//u.exec(pinnedUrl)[1];
  await writeFile(path.join(directory, "downloads", archiveName), "archive");
  await mkdir(path.join(directory, folder, "bin"), { recursive: true });
  await writeFile(path.join(directory, folder, "bin", "java"), "");
  await assert.rejects(
    installJdk({ directory, platform: "linux-x64", baseEnvironment: process.env }, { runCommand: javaSays("openjdk version \"17.0.2\"\n") }),
    (error) => error.code === "VIBE64_PUBLISH_JDK_INSTALL_INVALID" && /Java 17\.0\.2 is too old/u.test(error.message)
  );

  const sdkDirectory = await temporaryFolder(t, "vibe64-sdk-unsupported-");
  const licence = licenceFromRepository(REPOSITORY);
  await assert.rejects(
    installAndroidSdk({
      baseEnvironment: process.env,
      directory: sdkDirectory,
      javaHome,
      acceptance: { id: licence.id, hash: licence.hash, acceptedBy: "ada", acceptedAt: ACCEPTED_AT },
      platform: "darwin-arm64",
      repositoryUrl: "https://repo.invalid/r.xml"
    }, { fetchImpl: fetchStub({ "https://repo.invalid/r.xml": REPOSITORY }), runCommand: async () => { throw new Error("no tool may run"); } }),
    (error) => error.code === "VIBE64_PUBLISH_SDK_PLATFORM_UNSUPPORTED" && /not available on darwin-arm64/u.test(error.message)
  );
  assert.deepEqual(await readdir(sdkDirectory), []);
});
