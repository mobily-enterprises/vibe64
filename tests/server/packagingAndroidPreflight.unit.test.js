// Android preflight: facts gathered from the saved source and toolchains, then
// pure checks — target API, icon, permissions and plugin match block; developer
// verification warns.
import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createPublishPlan } from "../../packages/vibe64-packaging/src/server/plan.js";
import { VIBE64_ANDROID_PREFLIGHT_CHECKS, gatherAndroidFacts } from "../../packages/vibe64-packaging/src/server/preflight/android.js";
import { preflightAllowsRelease, runPreflight } from "../../packages/vibe64-packaging/src/server/preflight/index.js";
import { PACKAGING_LINES, canaryFiles, fakeToolchains, lockfile, packagingFor, pngBytes } from "./packagingAndroidTestTools.js";
import { temporaryFolder } from "./packagingRegistryTestTools.js";

const COMMIT = "c".repeat(40);

async function sourceWith(t, files) {
  const root = await temporaryFolder(t, "vibe64-android-preflight-");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

function context(packaging, android) {
  const { plan } = createPublishPlan({
    savedCommit: COMMIT,
    packaging,
    versions: { app: "1.4.2" },
    buildNumbers: { app: 4 },
    targets: [{ id: "phone", destination: "android-sideload", package: "app" }]
  });
  return { plan, packaging, baseline: { saved: true, pushed: true, commit: COMMIT }, android };
}

function failed(result) {
  return result.checks.filter(({ ok }) => !ok).map(({ id }) => id);
}

test("a ready Android app passes every Block and shows the developer-verification notice", async (t) => {
  const packaging = packagingFor();
  const toolchains = await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"));
  const sourceRoot = await sourceWith(t, canaryFiles());
  const android = await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot, packaging, packageIds: ["app"], toolchains });
  const result = runPreflight(VIBE64_ANDROID_PREFLIGHT_CHECKS, context(packaging, android));
  assert.deepEqual(failed(result), ["android-developer-verification"]);
  assert.deepEqual(result.warnings, ["android-developer-verification"]);
  assert.equal(result.blocked, false);
  assert.equal(preflightAllowsRelease(result), true);
  assert.match(result.checks.find(({ id }) => id === "android-target-sdk").message, /API 37/u);
  assert.match(result.checks.find(({ id }) => id === "android-developer-verification").message, /Brazil, Indonesia, Singapore and Thailand/u);
  const registered = runPreflight(VIBE64_ANDROID_PREFLIGHT_CHECKS, context(packaging, { ...android, developerVerification: "registered" }));
  assert.deepEqual(failed(registered), []);
});

test("bad icons, unknown permissions, stale lockfiles, old Capacitor and missing tools block", async (t) => {
  const lines = PACKAGING_LINES.map((line) => line.startsWith("- Permission") ? "- Permission `teleport`: Move." : line);
  const packaging = packagingFor(lines);
  const sourceRoot = await sourceWith(t, canaryFiles({
    icon: pngBytes({ alpha: true }),
    dependencies: { "@capacitor/core": "7.4.0", "@capacitor/haptics": "8.0.3" },
    locked: { "@capacitor/haptics": "8.0.2" }
  }));
  const android = await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot, packaging, packageIds: ["app"], toolchains: {} });
  const result = runPreflight(VIBE64_ANDROID_PREFLIGHT_CHECKS, context(packaging, android));
  assert.equal(result.blocked, true);
  assert.deepEqual(failed(result).sort(), [
    "android-developer-verification", "android-icon", "android-permissions", "android-plugins", "android-toolchain"
  ]);
  const message = (id) => result.checks.find((check) => check.id === id).message;
  assert.match(message("android-icon"), /^app: The icon has transparency/u);
  assert.match(message("android-permissions"), /teleport is not one Vibe64 knows/u);
  assert.match(message("android-permissions"), /needs a reason a person would understand/u);
  assert.match(message("android-plugins"), /8\.0\.3 in package\.json but 8\.0\.2 in package-lock\.json/u);
  assert.match(
    message("android-plugins"),
    new RegExp([
      "@capacitor/core 7\\.4\\.0; Vibe64 builds apps with Capacitor 9\\.0\\.0\\. Move the app to Capacitor 9 with Capacitor's migration",
      " \\(https://capacitorjs\\.com/docs/updating/9-0\\), with Node\\.js 24 or newer, where its package\\.json is:",
      " 1\\. npm install --save-dev @capacitor/cli@\\^8\\.0\\.0 2\\. npx cap migrate",
      " 3\\. npm install --save-dev @capacitor/cli@\\^9\\.0\\.0 4\\. npx cap migrate",
      " 5\\. change by hand what npx cap migrate says it could not 6\\. save, so Vibe64 builds from the new package-lock\\.json\\."
    ].join(""), "u")
  );
  assert.match(message("android-toolchain"), /No Java home given/u);

  const lowTarget = { ...android, packages: android.packages.map((entry) => ({ ...entry, targetSdk: 35, icon: [], permissions: [], plugins: [] })) };
  assert.ok(failed(runPreflight(VIBE64_ANDROID_PREFLIGHT_CHECKS, context(packaging, lowTarget))).includes("android-target-sdk"));
});

test("an app on another Capacitor major is refused with the steps that move it, JSKIT's for a JSKIT app", async (t) => {
  const packaging = packagingFor();
  const pluginsOf = async (dependencies) => {
    const sourceRoot = await sourceWith(t, canaryFiles({ dependencies }));
    const android = await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot, packaging, packageIds: ["app"], toolchains: {} });
    return android.packages[0].plugins.join(" ");
  };
  assert.equal(await pluginsOf({ "@capacitor/core": "9.0.0", "@capacitor/haptics": "9.0.0" }), "");
  const plain = await pluginsOf({ "@capacitor/core": "8.5.3", "@capacitor/haptics": "8.0.2" });
  assert.match(plain, /^The app uses @capacitor\/core 8\.5\.3; Vibe64 builds apps with Capacitor 9\.0\.0\./u);
  assert.match(plain, / 1\. npm install --save-dev @capacitor\/cli@\^9\.0\.0 2\. npx cap migrate 3\. change by hand/u);
  assert.doesNotMatch(plain, /cli@\^8|jskit/u);
  const jskit = await pluginsOf({ "@capacitor/core": "8.5.3", "@jskit-ai/mobile-capacitor": "0.2.0" });
  assert.match(jskit, /The app uses JSKIT's @jskit-ai\/mobile-capacitor, whose update moves it: run npm run jskit:update where its package\.json is/u);
  assert.match(jskit, /it refuses the app and lists each step that moves it to Capacitor 9, starting with npx cap migrate; follow them, then save\./u);
  const halfMoved = lockfile({ dependencies: { "@capacitor/core": "9.0.0", "@capacitor/haptics": "8.0.2" } });
  halfMoved.packages["node_modules/@capacitor/haptics"].peerDependencies = { "@capacitor/core": ">=8.0.0" };
  const halfSource = await sourceWith(t, canaryFiles({ dependencies: { "@capacitor/core": "9.0.0", "@capacitor/haptics": "8.0.2" }, lock: halfMoved }));
  const half = await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot: halfSource, packaging, packageIds: ["app"], toolchains: {} });
  assert.match(half.packages[0].plugins.join(" "), /@capacitor\/haptics 8\.0\.2 \(built for Capacitor 8\)\. Where its package\.json is, run npm install @capacitor\/haptics@\^9\.0\.0, then save\./u);
  const newer = await pluginsOf({ "@capacitor/core": "10.0.0" });
  assert.match(newer, /Vibe64 builds apps with Capacitor 9\.0\.0 and cannot build a Capacitor 10 app yet: keep the app on Capacitor 9\./u);
});

test("Android checks do not apply to releases without an app package", async (t) => {
  const packaging = packagingFor(["### Package `sdk`: SDK", "- Packer: `npm`", "- Version from: `package.json`"]);
  assert.equal(await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot: await sourceWith(t, {}), packaging, packageIds: ["sdk"] }), null);
  const { plan } = createPublishPlan({
    savedCommit: COMMIT,
    packaging,
    versions: { sdk: "1.0.0" },
    targets: [{ id: "npm", destination: "npm", package: "sdk" }]
  });
  const result = runPreflight(VIBE64_ANDROID_PREFLIGHT_CHECKS, { plan, packaging, baseline: { saved: true, pushed: true, commit: COMMIT }, android: null });
  assert.deepEqual(result.checks.map(({ id }) => id), ["baseline-saved-pushed", "packaging-ready"]);
});

test("the icon and lockfile are read only from inside the saved source, never through a link out of it", async (t) => {
  const packaging = packagingFor();
  const sourceRoot = await sourceWith(t, canaryFiles());
  const outside = await temporaryFolder(t, "vibe64-android-outside-");
  await writeFile(path.join(outside, "icon-1024.png"), pngBytes());
  await rm(path.join(sourceRoot, "assets"), { recursive: true });
  await symlink(outside, path.join(sourceRoot, "assets"));
  const android = await gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot, packaging, packageIds: ["app"], toolchains: {} });
  assert.match(android.packages[0].icon.join(" "), /assets\/icon-1024\.png.+is a link to a place outside the project/u);
  await writeFile(path.join(outside, "package-lock.json"), JSON.stringify(lockfile()));
  await rm(path.join(sourceRoot, "package-lock.json"));
  await symlink(path.join(outside, "package-lock.json"), path.join(sourceRoot, "package-lock.json"));
  await assert.rejects(gatherAndroidFacts({ baseEnvironment: process.env, sourceRoot, packaging, packageIds: ["app"], toolchains: {} }),
    { code: "vibe64_path_outside_root" });
});
