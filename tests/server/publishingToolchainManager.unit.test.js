// The Android build tools download once at a time: a second Download tools request while the first is starting or
// running shares that install instead of downloading Java and the SDK into the same folders beside it.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createToolchainManager } from "../../packages/vibe64-publishing/src/server/toolchainLicence.js";

test("two Download tools requests at once download the Android build tools once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-toolchains-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const personalRoot = path.join(root, "personal");
  await mkdir(personalRoot, { recursive: true });
  await writeFile(path.join(personalRoot, "licences.json"), JSON.stringify({
    contract: "vibe64.publishing-licences.v1",
    accepted: [{ id: "android-sdk-license", hash: "abc", acceptedBy: "ada", acceptedAt: "2026-12-01T00:00:00.000Z" }]
  }));
  const downloads = [];
  let finishJava;
  const javaDownloaded = new Promise((resolve) => { finishJava = resolve; });
  t.after(() => finishJava());
  const manager = createToolchainManager({
    personalRoot,
    toolchainsRoot: path.join(root, "toolchains"),
    baseEnvironment: {},
    tempFolder: async () => root,
    installers: {
      installJdk: async () => {
        downloads.push("java");
        await javaDownloaded;
        return { javaHome: path.join(root, "toolchains", "jdk") };
      },
      installAndroidSdk: async () => { downloads.push("android-sdk"); }
    },
    finders: { findJdk: async () => ({ ok: false }), findAndroidSdk: async () => ({ ok: false }) }
  });

  const [first, second] = await Promise.all([manager.installAndroid(), manager.installAndroid()]);
  assert.deepEqual([first.status, second.status], ["running", "running"]);
  assert.deepEqual(downloads, ["java"], "one download, not one per request");

  finishJava();
  const deadline = Date.now() + 8000;
  while ((await manager.status()).install.status === "running") {
    assert.ok(Date.now() < deadline, "the Android build tools install never left running");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal((await manager.status()).install.status, "done");
  assert.deepEqual(downloads, ["java", "android-sdk"]);
});
