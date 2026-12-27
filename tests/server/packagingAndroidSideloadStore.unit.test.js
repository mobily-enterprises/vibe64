// Install on my phone's store of the signed APK (signed/<target> in the build's folder, with its proof), with stand-in
// tools: a second publish of the same build that finds the folder stored meanwhile, and a stored folder whose proof
// does not read.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64Destination } from "../../packages/vibe64-packaging/src/server/destinations/index.js";
import { artifactsDigest, fileSha256Hex, publishTarget, withStageCredentials } from "../../packages/vibe64-packaging/src/server/stages.js";
import { fakeToolchains } from "./packagingAndroidTestTools.js";

const TOOL = `
import { copyFileSync } from "node:fs";
const [name, ...args] = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
if (name === "zipalign") copyFileSync(args.at(-2), args.at(-1));
if (name === "java" && args.includes("sign")) copyFileSync(args.at(-1), after("--out"));
if (name === "java" && args.includes("verify")) console.log("Signer #1 certificate SHA-256 digest: " + "ab".repeat(32));
if (name === "aapt2") console.log("package: name='com.example.shop' versionCode='1' versionName='1.0.0'\\ntargetSdkVersion:'37'");
`;

async function sideloadHost(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-sideload-store-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const tempRoot = path.join(root, "editor-private");
  await mkdir(tempRoot, { mode: 0o700 });
  const tool = path.join(root, "tool.mjs");
  await writeFile(tool, TOOL);
  const toolchains = await fakeToolchains(root);
  const buildTools = path.join(toolchains.androidHome, "build-tools", "36.0.0");
  for (const [file, name] of [[path.join(toolchains.javaHome, "bin", "java"), "java"],
    [path.join(buildTools, "zipalign"), "zipalign"], [path.join(buildTools, "aapt2"), "aapt2"]]) {
    await writeFile(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(tool)} ${name} "$@"\n`);
    await chmod(file, 0o755);
  }
  const directory = path.join(root, "build");
  const apk = path.join(directory, "files", "shop-1.0.0-unsigned.apk");
  await mkdir(path.dirname(apk), { recursive: true });
  await writeFile(apk, "unsigned apk");
  const manifest = { files: [{ path: path.basename(apk), sha256: `sha256:${await fileSha256Hex(apk)}`, size: (await stat(apk)).size }] };
  const destination = vibe64Destination("android-sideload");
  const target = { id: "phone", destination: "android-sideload", settings: {} };
  return {
    artifacts: { directory, manifest, digest: artifactsDigest(manifest) },
    destination,
    obtainCredential: async (spec) => (spec.id === "android-sideload-keystore" ? "keystore" : "key-password\n"),
    signedFolder: path.join(directory, "signed", target.id),
    target,
    tempRoot,
    toolchains
  };
}

function publish(host) {
  const { artifacts, destination, obtainCredential, target, tempRoot, toolchains } = host;
  return publishTarget({
    destination, target, version: "1.0.0", artifacts, obtainCredential, tempRoot, toolchains,
    baseEnvironment: { PATH: process.env.PATH }
  });
}

// Stage 2 alone, as a second publish of the same build runs it once its read back found nothing yet.
function upload(host) {
  const { artifacts, destination, obtainCredential, target, tempRoot, toolchains } = host;
  return withStageCredentials({ credentials: destination.credentials, obtainCredential, tempRoot }, (credentials) =>
    destination.upload({ target, version: "1.0.0", artifacts, credentials, baseEnvironment: { PATH: process.env.PATH }, tempRoot, toolchains }));
}

test("a publish that finds the same build's signed APK stored meanwhile answers with that APK", async (t) => {
  const host = await sideloadHost(t);
  const first = await publish(host);
  assert.equal(first.status, "proven");
  const proof = await readFile(path.join(host.signedFolder, "proof.json"), "utf8");
  // The other publish read back before the first stored its folder, so it signs too and finds the folder there.
  const second = await upload(host);
  assert.equal(second.file, first.proof.file);
  assert.equal(second.sha256, first.proof.sha256);
  assert.equal(await readFile(path.join(host.signedFolder, "proof.json"), "utf8"), proof, "the stored proof stays");
});

test("a stored signed APK folder whose proof does not read is refused with what to do, and kept", async (t) => {
  const host = await sideloadHost(t);
  await publish(host);
  const proofFile = path.join(host.signedFolder, "proof.json");
  await rm(proofFile);
  await writeFile(proofFile, "{");
  await assert.rejects(publish(host), (error) => {
    assert.equal(error.code, "VIBE64_PUBLISH_SIGNED_APK_UNPROVEN");
    assert.match(error.message, /no proof that reads/u);
    assert.equal(error.message.includes(host.signedFolder), true, error.message);
    return true;
  });
  assert.equal(await readFile(proofFile, "utf8"), "{", "nothing stored is removed");
});
