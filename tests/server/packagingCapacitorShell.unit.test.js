// The generated Capacitor shell: byte-reproducible from the saved commit, holding
// exactly the lockfile's native plugins (a mismatch blocks), patched with checked
// anchors, built through the credential-free Stage 1 without touching the project.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { __testables as generateShellTestables, generateShell, nativePlugins, nextVersionCode } from "../../packages/vibe64-packaging/src/server/packers/capacitor/generateShell.js";
import { __testables as iconsTestables, iconProblems } from "../../packages/vibe64-packaging/src/server/packers/capacitor/icons.js";
import { __testables as shellPatchTestables } from "../../packages/vibe64-packaging/src/server/packers/capacitor/shellPatch.js";
import { CAPACITOR_SHELL_TEMPLATE, shellTemplateRecord } from "../../packages/vibe64-packaging/src/server/packers/capacitor/shellTemplate/index.js";
import { capacitorRecipe } from "../../packages/vibe64-packaging/src/server/packers/capacitor/buildApk.js";
import { buildPackage } from "../../packages/vibe64-packaging/src/server/release/buildPackage.js";
import { canaryFiles, fakeToolchains, lockfile, packagingFor, pngBytes } from "./packagingAndroidTestTools.js";
import { CAPACITOR_9_ANDROID_PROJECT } from "./packagingCapacitorTemplate.js";
import { gitProject, temporaryFolder } from "./packagingRegistryTestTools.js";

const { shellFiles } = generateShellTestables;
const { inspectPng } = iconsTestables;
const {
  patchAppBuildGradle,
  patchManifest,
  patchStrings,
  patchWrapperProperties,
  variablesGradle
} = shellPatchTestables;

const run = promisify(execFile);
const SHELL_PATCH = fileURLToPath(new URL("../../packages/vibe64-packaging/src/server/packers/capacitor/shellPatch.js", import.meta.url));
const PUBLIC_PACKAGE = fileURLToPath(new URL("../../package.json", import.meta.url));
const sha = (value) => createHash("sha256").update(value).digest("hex");

async function writeTree(root, files) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
}

async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of (await readdir(path.join(root, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, await snapshot(root, relative));
    else result[relative] = sha(await readFile(path.join(root, relative)));
  }
  return result;
}

function appEntries(packaging) {
  return {
    app: packaging.packages.find(({ id }) => id === "app"),
    web: packaging.packages.find(({ id }) => id === "web")
  };
}

test("the shell holds exactly the lockfile's native plugins and the pinned Capacitor", async (t) => {
  const source = await temporaryFolder(t, "vibe64-shell-source-");
  await writeTree(source, canaryFiles({ dependencies: { "@capacitor/core": "9.0.0", "@capacitor/haptics": "^9.0.0", "left-pad": "1.3.0" }, locked: { "@capacitor/haptics": "9.0.0" } }));
  const { app, web } = appEntries(packagingFor());
  const first = await generateShell({ sourceRoot: source, entry: app, content: web, version: "1.4.2", versionCode: 7 });
  const second = await generateShell({ sourceRoot: source, entry: app, content: web, version: "1.4.2", versionCode: 7 });
  assert.deepEqual(first.files, second.files);
  assert.deepEqual(first.plugins, [{ name: "@capacitor/haptics", version: "9.0.0" }]);
  assert.equal(first.core, "9.0.0");
  const manifest = JSON.parse(first.files["package.json"]);
  assert.deepEqual(manifest.dependencies, {
    "@capacitor/android": CAPACITOR_SHELL_TEMPLATE.capacitor,
    "@capacitor/core": CAPACITOR_SHELL_TEMPLATE.capacitor,
    "@capacitor/haptics": "9.0.0"
  });
  assert.deepEqual(manifest.devDependencies, { "@capacitor/cli": CAPACITOR_SHELL_TEMPLATE.capacitor });
  assert.deepEqual(JSON.parse(first.files["capacitor.config.json"]), {
    appId: "dev.vibe64.canary.notes",
    appName: "Notes",
    webDir: "www",
    loggingBehavior: "none"
  });
  const spec = JSON.parse(first.files["vibe64-shell.json"]);
  assert.equal(spec.versionCode, 7);
  assert.equal(spec.output, "app-1.4.2-unsigned.apk");
  assert.deepEqual(spec.permissions, ["android.permission.CAMERA", "android.permission.INTERNET"]);
  const bumped = await generateShell({ sourceRoot: source, entry: app, content: web, version: "1.4.2", versionCode: 8 });
  assert.notEqual(bumped.files["vibe64-shell.json"], first.files["vibe64-shell.json"]);
  assert.equal(bumped.files["package.json"], first.files["package.json"]);
});

test("a lockfile that disagrees with package.json, or none at all, blocks the shell", async (t) => {
  const { app, web } = appEntries(packagingFor());
  const refuses = async (files, pattern) => {
    const source = await temporaryFolder(t, "vibe64-shell-mismatch-");
    await writeTree(source, files);
    await assert.rejects(
      generateShell({ sourceRoot: source, entry: app, content: web, version: "1.4.2", versionCode: 1 }),
      (error) => error.code === "VIBE64_PUBLISH_SHELL_PLUGINS_INVALID" && pattern.test(error.message),
      pattern.source
    );
  };
  await refuses(canaryFiles({ dependencies: { "@capacitor/core": "9.0.0", "@capacitor/haptics": "9.0.1" }, locked: { "@capacitor/haptics": "9.0.0" } }), /9\.0\.1 in package\.json but 9\.0\.0 in package-lock\.json/u);
  await refuses(
    canaryFiles({ dependencies: { "@capacitor/core": "8.5.3", "@capacitor/haptics": "8.0.2" } }),
    /@capacitor\/core 8\.5\.3; Vibe64 builds apps with Capacitor 9\.0\.0\..*npm install --save-dev @capacitor\/cli@\^9\.0\.0/u
  );
  const stale = lockfile();
  delete stale.packages["node_modules/@capacitor/preferences"];
  await refuses(canaryFiles({ lock: stale }), /@capacitor\/preferences is in package\.json but not in package-lock\.json/u);
  const files = canaryFiles();
  delete files["package-lock.json"];
  await refuses(files, /needs a package-lock\.json/u);

  assert.deepEqual(nativePlugins({ manifest: { dependencies: {} }, lockfile: lockfile() }).plugins, []);
  assert.throws(() => shellFiles({ entry: app, plugins: [], version: "1.4.2", versionCode: 0 }), /build number/u);
  assert.equal(nextVersionCode(null), 1);
  assert.equal(nextVersionCode(41), 42);
  assert.throws(() => nextVersionCode(2_100_000_000), /below 2,100,000,000/u);
});

// The canary on Capacitor 9 with more packages: each { version, peer, dev } goes into package.json and its lockfile.
function canaryWith(packages) {
  const dependencies = { "@capacitor/core": "9.0.0" };
  const devDependencies = { vite: "8.3.5" };
  for (const [name, { version, dev }] of Object.entries(packages)) (dev ? devDependencies : dependencies)[name] = version;
  const lock = lockfile({ dependencies });
  for (const [name, { version, peer, dev }] of Object.entries(packages)) {
    lock.packages[`node_modules/${name}`] = { version, license: "MIT", ...(dev ? { dev: true } : {}), ...(peer ? { peerDependencies: { "@capacitor/core": peer } } : {}) };
  }
  const files = canaryFiles({ dependencies, lock });
  files["package.json"] = `${JSON.stringify({ ...JSON.parse(files["package.json"]), devDependencies }, null, 2)}\n`;
  return files;
}

test("a Capacitor package or plugin built for another Capacitor major blocks the shell, with the npm commands that move it", async (t) => {
  const { app, web } = appEntries(packagingFor());
  const shellOf = async (files) => {
    const source = await temporaryFolder(t, "vibe64-shell-majors-");
    await writeTree(source, files);
    return generateShell({ sourceRoot: source, entry: app, content: web, version: "1.4.2", versionCode: 1 });
  };
  const refused = await shellOf(canaryWith({
    "@capacitor/haptics": { version: "8.0.2", peer: ">=8.0.0" },
    "@capacitor/inappbrowser": { version: "4.0.2", peer: ">=8.0.0" },
    "capacitor-plugin-foo": { version: "2.1.0", peer: "^8.0.0" },
    "@capacitor/cli": { version: "8.5.3", dev: true },
    "@capacitor/assets": { version: "3.0.5", dev: true }
  })).catch((error) => error);
  assert.equal(refused.code, "VIBE64_PUBLISH_SHELL_PLUGINS_INVALID");
  assert.equal(
    refused.message,
    "Capacitor packages the app installs are not on Capacitor 9, which Vibe64 builds apps with (9.0.0): " +
      "@capacitor/haptics 8.0.2 (built for Capacitor 8), @capacitor/inappbrowser 4.0.2 (built for Capacitor 8), " +
      "capacitor-plugin-foo 2.1.0 (built for Capacitor 8), @capacitor/cli 8.5.3 (Capacitor 8). Where its package.json is, run " +
      "npm install @capacitor/haptics@^9.0.0 @capacitor/inappbrowser@latest capacitor-plugin-foo@latest, then " +
      "npm install --save-dev @capacitor/cli@^9.0.0, then save. Preflight checks again that each plugin is built for " +
      "Capacitor 9: its @capacitor/core peer starts at 9.0.0."
  );

  const built = await shellOf(canaryWith({
    "@capacitor/haptics": { version: "9.0.0", peer: ">=9.0.0" },
    "@capacitor/inappbrowser": { version: "5.0.0", peer: ">=9.0.0" },
    "capacitor-plugin-span": { version: "3.0.0", peer: "^7.0.0 || ^8.0.0 || ^9.0.0" },
    "capacitor-plugin-bounded": { version: "1.2.0", peer: ">=8.0.0 <10.0.0" },
    "capacitor-plugin-any": { version: "0.4.0", peer: "*" },
    "@capacitor/cli": { version: "9.0.0", dev: true },
    "@capacitor/assets": { version: "3.0.5", dev: true }
  }));
  assert.deepEqual(built.plugins.map(({ name }) => name), [
    "@capacitor/haptics", "@capacitor/inappbrowser", "capacitor-plugin-any", "capacitor-plugin-bounded", "capacitor-plugin-span"
  ]);
});

test("the Android project patch sets the app's facts and fails loudly on template drift", () => {
  const spec = {
    applicationId: "dev.vibe64.canary.notes",
    name: "Bob's \"Notes\" & more",
    version: "1.4.2",
    versionCode: 12,
    permissions: ["android.permission.CAMERA", "android.permission.INTERNET"],
    deepLinkScheme: "notes",
    appLinkDomains: ["notes.example.com"]
  };
  const gradle = patchAppBuildGradle("defaultConfig {\n        versionCode 1\n        versionName \"1.0\"\n    }\n    release {\n            minifyEnabled true\n", spec);
  assert.match(gradle, /versionCode 12\n/u);
  assert.match(gradle, /minifyEnabled false\n/u);
  assert.doesNotMatch(gradle, /minifyEnabled true/u);
  assert.match(gradle, /versionName "1\.4\.2"/u);
  const strings = patchStrings([
    "<resources>",
    "    <string name=\"app_name\">x</string>",
    "    <string name=\"title_activity_main\">x</string>",
    "    <string name=\"package_name\">x</string>",
    "    <string name=\"custom_url_scheme\">x</string>",
    "</resources>"
  ].join("\n"), spec);
  assert.match(strings, /<string name="app_name">Bob\\'s \\"Notes\\" &amp; more<\/string>/u);
  assert.match(strings, /<string name="custom_url_scheme">notes<\/string>/u);
  const manifest = patchManifest([
    "<manifest>",
    "        <activity android:name=\".MainActivity\">",
    "            <intent-filter>",
    "                <action android:name=\"android.intent.action.MAIN\" />",
    "                <category android:name=\"android.intent.category.LAUNCHER\" />",
    "            </intent-filter>",
    "        </activity>",
    "    <!-- Permissions -->",
    "",
    "    <uses-permission android:name=\"android.permission.INTERNET\" />",
    "</manifest>"
  ].join("\n"), spec);
  assert.equal((manifest.match(/<uses-permission /gu) || []).length, 2);
  assert.match(manifest, /android\.permission\.CAMERA/u);
  assert.match(manifest, /<data android:scheme="notes" \/>/u);
  assert.match(manifest, /<intent-filter android:autoVerify="true">[\s\S]*<data android:host="notes\.example\.com" \/>/u);
  const wrapper = patchWrapperProperties("distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://example.invalid/gradle.zip\n");
  assert.match(wrapper, new RegExp(`distributionSha256Sum=${CAPACITOR_SHELL_TEMPLATE.gradle.distributionSha256Sum}\\n$`, "u"));
  assert.match(variablesGradle(), /targetSdkVersion = 37\n/u);
  assert.throws(() => patchAppBuildGradle("android {}", spec), /template changed: app\/build\.gradle has no versionCode/u);
  assert.throws(
    () => patchAppBuildGradle("versionCode 1\nversionName \"1.0\"\nminifyEnabled false\n", spec),
    /template changed: app\/build\.gradle has no release minifyEnabled true/u
  );
  assert.throws(() => patchManifest("<manifest></manifest>", spec), /template changed/u);
});

test("the shell pins Capacitor 9.0.0's Android template, the SDK parts AGP 9.4.1 needs and Node.js 24 for its CLI", async () => {
  const { compileSdk, targetSdk, minSdk, platform, buildTools, java, node } = CAPACITOR_SHELL_TEMPLATE;
  assert.equal(CAPACITOR_SHELL_TEMPLATE.id, "vibe64.capacitor-android.v2");
  assert.equal(CAPACITOR_SHELL_TEMPLATE.capacitor, "9.0.0");
  assert.deepEqual(
    { compileSdk, targetSdk, minSdk, platform, buildTools, java, node },
    { compileSdk: 37, targetSdk: 37, minSdk: 26, platform: "android-37.0", buildTools: "36.0.0", java: 21, node: 24 }
  );
  // Capacitor 9's app/build.gradle names no targetSdkVersion: AGP 9 targets compileSdk, so the two are one level.
  assert.doesNotMatch(CAPACITOR_9_ANDROID_PROJECT["app/build.gradle"], /targetSdk/u);
  assert.deepEqual(CAPACITOR_SHELL_TEMPLATE.gradle, {
    version: "9.8.2",
    distributionUrl: "https\\://services.gradle.org/distributions/gradle-9.8.2-all.zip",
    distributionSha256Sum: "a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf"
  });
  assert.equal(
    variablesGradle(),
    `// Generated by Vibe64 (vibe64.capacitor-android.v2).\n${CAPACITOR_9_ANDROID_PROJECT["variables.gradle"]}\n`,
    "the shell's variables.gradle holds the template's own levels, in its order"
  );
  assert.deepEqual(shellTemplateRecord(), {
    "capacitor-android-shell": "vibe64.capacitor-android.v2",
    capacitor: "9.0.0",
    "android-target-sdk": "37",
    "android-build-tools": "36.0.0",
    gradle: "9.8.2"
  });
  // The Capacitor CLI runs on the editor's own Node.js (buildApk.js), whose major the package declares.
  const { engines } = JSON.parse(await readFile(PUBLIC_PACKAGE, "utf8"));
  assert.ok(Number.parseInt(engines.node, 10) >= node, `Node.js ${engines.node} runs the Capacitor ${CAPACITOR_SHELL_TEMPLATE.capacitor} CLI`);
});

test("Capacitor 9's own Android project takes every patch: release builds without R8, the app's facts, the pinned Gradle", async (t) => {
  const shellRoot = await temporaryFolder(t, "vibe64-shell-patch-");
  const spec = {
    template: CAPACITOR_SHELL_TEMPLATE.id,
    package: "app",
    applicationId: "dev.vibe64.canary.notes",
    name: "Notes",
    version: "1.4.2",
    versionCode: 12,
    permissions: ["android.permission.CAMERA", "android.permission.INTERNET"],
    deepLinkScheme: "notes",
    appLinkDomains: [],
    icon: "icon.png",
    output: "app-1.4.2-unsigned.apk"
  };
  await writeTree(shellRoot, {
    "vibe64-shell.json": JSON.stringify(spec),
    ...Object.fromEntries(Object.entries(CAPACITOR_9_ANDROID_PROJECT).map(([name, text]) => [`android/${name}`, text]))
  });
  await run(process.execPath, [SHELL_PATCH, "apply", shellRoot]);
  const read = (name) => readFile(path.join(shellRoot, "android", name), "utf8");
  const template = CAPACITOR_9_ANDROID_PROJECT;

  assert.equal(await read("variables.gradle"), variablesGradle());
  assert.equal(
    await read("app/build.gradle"),
    template["app/build.gradle"]
      .replace("versionCode 1\n", "versionCode 12\n")
      .replace("versionName \"1.0\"", "versionName \"1.4.2\"")
      .replace("minifyEnabled true", "minifyEnabled false"),
    "only the build number, the version and R8 change"
  );
  assert.equal(await read("app/capacitor.build.gradle"), template["app/capacitor.build.gradle"]);
  const strings = await read("app/src/main/res/values/strings.xml");
  assert.match(strings, /<string name="app_name">Notes<\/string>/u);
  assert.match(strings, /<string name="custom_url_scheme">notes<\/string>/u);
  const manifest = await read("app/src/main/AndroidManifest.xml");
  assert.match(manifest, /<uses-permission android:name="android\.permission\.CAMERA" \/>/u);
  assert.match(manifest, /<data android:scheme="notes" \/>/u);
  assert.match(manifest, /android:configChanges="[^"]*\|density"/u);
  assert.equal(
    await read("gradle/wrapper/gradle-wrapper.properties"),
    `${template["gradle/wrapper/gradle-wrapper.properties"].trimEnd()}\ndistributionSha256Sum=${CAPACITOR_SHELL_TEMPLATE.gradle.distributionSha256Sum}\n`,
    "the template's own Gradle 9.8.2 URL, pinned by its checksum"
  );
});

test("icons must be 1024x1024 PNGs without transparency", () => {
  assert.deepEqual(iconProblems(pngBytes()), []);
  assert.equal(inspectPng(pngBytes()).colorType, 2);
  assert.match(iconProblems(pngBytes({ alpha: true })).join(" "), /transparency/u);
  assert.match(iconProblems(pngBytes({ width: 512, height: 512 })).join(" "), /512x512; it must be 1024x1024/u);
  assert.deepEqual(iconProblems(Buffer.from("not a png")), ["The icon is not a PNG file."]);
});

test("an app build runs Stage 1 once per package, in throwaway folders, without credentials, leaving the project clean", async (t) => {
  const project = await gitProject(t, canaryFiles());
  const toolchains = await fakeToolchains(await temporaryFolder(t, "vibe64-fake-tools-"));
  const packaging = packagingFor();
  const shells = [];
  const calls = [];
  const runCommand = async ({ command, args, cwd, env }) => {
    calls.push({ command, args, cwd, env });
    if (args.includes("build") && args[0] === "run") {
      await mkdir(path.join(cwd, "dist"), { recursive: true });
      await writeFile(path.join(cwd, "dist", "index.html"), "<h1>Notes</h1>\n");
    }
    if (args[0] === "install" && command === "npm") shells.push(await snapshot(cwd));
    if (args.at(-2) === "collect") {
      const spec = JSON.parse(await readFile(path.join(cwd, "vibe64-shell.json"), "utf8"));
      await mkdir(path.join(cwd, "out"), { recursive: true });
      await writeFile(path.join(cwd, "out", spec.output), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("apk")]));
    }
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  };
  const workRoot = await temporaryFolder(t, "vibe64-app-work-");
  const build = async (store) => buildPackage({
    baseEnvironment: process.env,
    projectRoot: project.root,
    commit: project.commit,
    packaging,
    packageId: "app",
    versionCode: 3,
    toolchains,
    resultStore: store,
    workRoot,
    cacheDirectory: path.join(store, "cache")
  }, { runCommand });

  const first = await build(await temporaryFolder(t, "vibe64-app-store-"));
  assert.deepEqual(first.artifacts.manifest.files.map(({ path: file }) => file), ["app-1.4.2-unsigned.apk"]);
  assert.equal(first.check.apk, "app-1.4.2-unsigned.apk");
  const labels = calls.map(({ command, args }) => `${path.basename(command)} ${args.slice(0, 2).join(" ")}`);
  assert.deepEqual(labels.slice(0, 2), ["npm ci", "npm run build"]);
  const appCalls = calls.slice(2);
  assert.equal(appCalls.length, 6);
  assert.ok(appCalls.some(({ args }) => args.join(" ") === "--no-daemon --console=plain --quiet assembleRelease"));
  for (const call of calls) {
    assert.ok(!call.cwd.startsWith(project.root), "no build step runs in the project");
    assert.ok(!Object.keys(call.env).some((name) => /TOKEN|SECRET|PASSWORD|KEY_PASS|CREDENTIAL/u.test(name)));
    assert.equal(path.dirname(call.env.HOME), workRoot, "each build's throwaway HOME is in the build's work folder");
  }
  assert.equal(appCalls[0].env.JAVA_HOME, toolchains.javaHome);
  assert.equal(appCalls[0].env.ANDROID_HOME, toolchains.androidHome);
  assert.match(appCalls[0].env.GRADLE_USER_HOME, /cache\/gradle$/u);
  const { stdout } = await run("git", ["-C", project.root, "status", "--porcelain", "--ignored"]);
  assert.equal(stdout, "");

  const again = await build(path.dirname(path.dirname(first.artifacts.directory)));
  assert.equal(again.artifacts.reused, true);
  assert.equal(calls.length, 8, "a finished build is reused, not rebuilt");

  await build(await temporaryFolder(t, "vibe64-app-store-"));
  assert.equal(shells.length, 2);
  assert.deepEqual(shells[0], shells[1], "the same saved commit gives byte-identical shells");
  assert.ok(shells[0]["www/index.html"] && shells[0]["icon.png"]);
});

test("the app icon goes into the shell only from inside the saved source, never through a link out of it", async (t) => {
  const root = await temporaryFolder(t, "vibe64-icon-link-");
  const [sourceRoot, outside, content] = ["project", "outside", "content"].map((name) => path.join(root, name));
  for (const [name, bytes] of Object.entries(canaryFiles())) {
    if (name.startsWith("assets/")) continue;
    await mkdir(path.dirname(path.join(sourceRoot, name)), { recursive: true });
    await writeFile(path.join(sourceRoot, name), bytes);
  }
  const secretIcon = pngBytes();
  await mkdir(outside);
  await writeFile(path.join(outside, "icon-1024.png"), secretIcon);
  await symlink(outside, path.join(sourceRoot, "assets"));
  await mkdir(path.join(content, "files", "dist"), { recursive: true });
  await writeFile(path.join(content, "files", "dist", "index.html"), "<!doctype html>");
  const packaging = packagingFor();
  const entry = packaging.packages.find((candidate) => candidate.id === "app");
  const result = await capacitorRecipe({
    sourceRoot,
    entry,
    content: packaging.packages.find((candidate) => candidate.id === entry.content),
    contentArtifacts: { directory: content, manifest: { files: [{ path: "dist/index.html" }] } },
    versionCode: 1,
    toolchains: await fakeToolchains(path.join(root, "tools")),
    baseEnvironment: process.env
  }).catch((error) => error);
  const shellIcon = await readFile(path.join(root, "shell", "icon.png")).catch(() => null);
  assert.equal(shellIcon?.equals(secretIcon) === true, false, "the shell took its icon from outside the saved source");
  assert.equal(result.code, "vibe64_path_outside_root");
});
