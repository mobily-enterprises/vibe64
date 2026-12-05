// The Android SDK an APK build needs: the shell template's platform and the
// build-tools AGP expects (which also hold zipalign and apksigner). An SDK set up
// for an earlier template lacks them, and the same install adds them beside the
// old ones. The SDK licence binds the person who accepts it, so Vibe64 never
// accepts it for them:
// androidSdkLicence() returns the text and its hash for the caller to show, and
// installAndroidSdk() refuses to download anything unless the caller passes the
// person's recorded acceptance of exactly that text, which it then records where
// sdkmanager reads it (licenses/<id>): sdkmanager runs with no input, so it
// installs a package only under a licence the person accepted. The SDK goes into
// the folder the caller names (always user-space) with Google's own `sdkmanager`;
// nothing is redistributed and nothing is written to the real home folder.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { publishError } from "../errors.js";
import { CAPACITOR_SHELL_TEMPLATE } from "../packers/capacitor/shellTemplate/index.js";
import { runPackagingTool } from "../stages.js";
import { downloadVerified, exists, javaToolEnvironment, runOrFail, toolchainEnvironment, unpackInto } from "./download.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const ANDROID_REPOSITORY_URL = "https://dl.google.com/android/repository/repository2-3.xml";
const ANDROID_TERMS_URL = "https://developer.android.com/studio/terms";
const ANDROID_LICENCE_ID = "android-sdk-license";
const ACCEPTANCE_FILE = "vibe64-licence-acceptance.json";
// sdkmanager's record of accepted licences: licenses/<id>, a line per accepted text, its SHA-1 (License.getLicenseHash).
const SDKMANAGER_LICENCES = "licenses";
const SDK_PACKAGES = Object.freeze([
  `platforms;${CAPACITOR_SHELL_TEMPLATE.platform}`,
  `build-tools;${CAPACITOR_SHELL_TEMPLATE.buildTools}`
]);
// Command-line tools 22.0, the last whose bin/sdkmanager is Google's Java SdkManagerCli. From 23.0 it is a script that
// runs bin/android, which downloads Google's Android CLI from a "latest" address at run time (no version or checksum to
// pin, so Vibe64 would run a binary it never checked) and collects usage data by default. Google publishes SHA-1;
// Vibe64 pins SHA-256. It is unpacked into a folder named by its version, so a 23.0 an earlier release unpacked as
// cmdline-tools/latest is never run.
const PINNED_COMMAND_LINE_TOOLS = Object.freeze({
  "linux-x64": Object.freeze({
    version: "22.0",
    url: "https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip",
    file: "commandlinetools-linux-15859902_latest.zip",
    size: 181833628,
    sha256: "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583"
  })
});

function xmlUnescape(text) {
  return text
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, "\"")
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gu, "&");
}

function licenceHash(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/**
 * The licence text exactly as Google's SDK repository publishes it.
 */
function licenceFromRepository(xml, id = ANDROID_LICENCE_ID) {
  const match = new RegExp(`<license id="${id}" type="text">([\\s\\S]*?)</license>`, "u").exec(String(xml || ""));
  if (!match) throw publishError("VIBE64_PUBLISH_SDK_LICENCE_TEXT_ABSENT", `Google's SDK repository has no ${id} text.`);
  const text = xmlUnescape(match[1]).trim();
  return { id, text, hash: licenceHash(text), termsUrl: ANDROID_TERMS_URL, packages: [...SDK_PACKAGES] };
}

async function fetchRepository({ fetchImpl = fetch, repositoryUrl = ANDROID_REPOSITORY_URL, signal } = {}) {
  let response;
  try {
    response = await fetchImpl(repositoryUrl, { redirect: "follow", signal });
  } catch (error) {
    throw publishError(
      "VIBE64_PUBLISH_SDK_REPOSITORY_UNREACHABLE",
      `Could not reach Google's SDK repository: ${error?.cause?.code || error?.name || "network error"}.`
    );
  }
  if (!response.ok) throw publishError("VIBE64_PUBLISH_SDK_REPOSITORY_FAILED", `Google's SDK repository answered HTTP ${response.status}.`);
  return response.text();
}

/**
 * What the caller shows the person before anything is downloaded.
 */
async function androidSdkLicence(options = {}) {
  return licenceFromRepository(await fetchRepository(options));
}

function assertAcceptance(acceptance, licence) {
  if (!acceptance || acceptance.id !== licence.id || acceptance.hash !== licence.hash) {
    throw publishError(
      "VIBE64_PUBLISH_LICENCE_NOT_ACCEPTED",
      "The Android SDK licence has not been accepted. Show it to the person and pass their recorded acceptance.",
      { licence: licence.id, hash: licence.hash }
    );
  }
  if (typeof acceptance.acceptedBy !== "string" || !acceptance.acceptedBy.trim() || Number.isNaN(Date.parse(acceptance.acceptedAt || ""))) {
    throw publishError("VIBE64_PUBLISH_LICENCE_ACCEPTANCE_INCOMPLETE", "A licence acceptance records who accepted it and when.");
  }
}

/**
 * The hash sdkmanager records for a licence: it reads the text through its TrimStringAdapter (whitespace after
 * whitespace dropped, a single line break made a space, runs of spaces made one, the ends trimmed) and takes the SHA-1
 * of its UTF-8 (License.getLicenseHash). Google's android-sdk-license gives 24333f8a63b6825ea9c5514f83c2829b004d1fee.
 */
function sdkmanagerLicenceHash(text) {
  const read = String(text)
    .replace(/(?<=[ \t\n\v\f\r])[ \t]*/gu, "")
    .replace(/(?<!\n)\n(?!\n)/gu, " ")
    .replace(/ +/gu, " ")
    .trim();
  return createHash("sha1").update(read, "utf8").digest("hex");
}

/**
 * Records the person's acceptance where sdkmanager reads it, keeping any earlier lines. Called only after
 * assertAcceptance has matched it to the text Google publishes now, so sdkmanager installs under the licence the
 * person accepted and is never answered on their behalf.
 */
async function recordAcceptanceForSdkManager(directory, licence) {
  const file = path.join(directory, SDKMANAGER_LICENCES, licence.id);
  const hash = sdkmanagerLicenceHash(licence.text);
  const current = await readFile(file, "utf8").catch((error) => {
    if (error?.code === "ENOENT") return "";
    throw error;
  });
  if (current.split(/\r?\n/u).some((line) => line.trim() === hash)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${hash}\n`, { mode: 0o644 });
}

function buildToolsOf(androidHome) {
  const root = path.join(androidHome, "build-tools", CAPACITOR_SHELL_TEMPLATE.buildTools);
  return {
    root,
    zipalign: path.join(root, "zipalign"),
    apksigner: path.join(root, "apksigner"),
    aapt2: path.join(root, "aapt2")
  };
}

/**
 * { ok, androidHome, missing: [package], buildTools } for one SDK folder.
 */
async function describeAndroidSdk({ androidHome } = {}) {
  if (typeof androidHome !== "string" || !path.isAbsolute(androidHome)) {
    return { ok: false, androidHome: null, missing: [...SDK_PACKAGES], message: "No Android SDK folder given." };
  }
  const buildTools = buildToolsOf(androidHome);
  const missing = [];
  if (!await exists(path.join(androidHome, "platforms", CAPACITOR_SHELL_TEMPLATE.platform, "android.jar"))) missing.push(SDK_PACKAGES[0]);
  if (!await exists(buildTools.zipalign) || !await exists(buildTools.apksigner)) missing.push(SDK_PACKAGES[1]);
  return {
    ok: missing.length === 0,
    androidHome,
    missing,
    buildTools,
    message: missing.length ? `The Android SDK at ${androidHome} lacks ${missing.join(", ")}.` : "Android SDK ready."
  };
}

/**
 * The first complete SDK: Vibe64's install in `directory`, then ANDROID_HOME / ANDROID_SDK_ROOT.
 * @param {{ directory?: string | null, baseEnvironment: import("../stages.js").BaseEnvironment }} input
 */
async function findAndroidSdk({ directory = null, baseEnvironment }) {
  const candidates = [
    directory,
    baseEnvironment.ANDROID_HOME,
    baseEnvironment.ANDROID_SDK_ROOT
  ].filter((value) => typeof value === "string" && path.isAbsolute(value));
  let last = null;
  for (const androidHome of [...new Set(candidates)]) {
    last = await describeAndroidSdk({ androidHome });
    if (last.ok) return last;
  }
  return last || { ok: false, androidHome: null, missing: [...SDK_PACKAGES], message: "No Android SDK found." };
}

/**
 * sdkmanager installs SDK_PACKAGES with a private HOME, which also holds its Java temporary files, and no stdin: it can
 * never be answered "yes" on the person's behalf, and leaves nothing in their home folder or the shared /tmp. It installs
 * a package only under a licence recorded in licenses/, which Vibe64 writes only from the person's acceptance; without
 * one it skips the package and still exits 0. Its analytics report only when analytics.settings in ANDROID_USER_HOME
 * opts in, and that folder is the run's own new one. Checked offline on a test host (3 Dec 2026, a local repository
 * with a made-up licence): it asked for nothing but the repository's lists and archives. Returns its result, so a run
 * that leaves a package out can say what it printed.
 */
async function runSdkManager({ baseEnvironment, commandLineTools, directory, javaHome, runCommand, tempRoot = os.tmpdir() }) {
  const home = await mkdtemp(path.join(tempRoot, "vibe64-sdkmanager-"));
  try {
    return await runOrFail([
      path.join(commandLineTools, "bin", "sdkmanager"),
      `--sdk_root=${directory}`,
      ...SDK_PACKAGES
    ], {
      cwd: home,
      env: javaToolEnvironment(
        toolchainEnvironment(baseEnvironment, { HOME: home, JAVA_HOME: javaHome, ANDROID_USER_HOME: path.join(home, ".android") }),
        home
      ),
      label: "Installing the Android SDK",
      runCommand
    });
  } finally {
    await removeTree(home);
  }
}

/**
 * Installs command-line tools and SDK_PACKAGES into `directory` after checking
 * the acceptance against the licence Google publishes right now.
 * @param {object} input
 * @param {import("../stages.js").BaseEnvironment} input.baseEnvironment PATH and locale for unpacking and sdkmanager
 * @param {string} [input.tempRoot] the caller's own temporary folder, where sdkmanager's home is made (else TMPDIR)
 */
async function installAndroidSdk({
  directory,
  acceptance,
  javaHome,
  platform = `${process.platform}-${process.arch}`,
  baseEnvironment,
  repositoryUrl,
  signal,
  tempRoot
}, options = {}) {
  const { fetchImpl = fetch, runCommand = runPackagingTool } = options;
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw publishError("VIBE64_PUBLISH_SDK_FOLDER_INVALID", "The Android SDK needs an absolute install folder.");
  }
  if (typeof javaHome !== "string" || !path.isAbsolute(javaHome)) {
    throw publishError("VIBE64_PUBLISH_SDK_JAVA_HOME_REQUIRED", "Installing the Android SDK needs a Java home.");
  }
  const licence = licenceFromRepository(await fetchRepository({ fetchImpl, repositoryUrl, signal }));
  assertAcceptance(acceptance, licence);
  const tools = PINNED_COMMAND_LINE_TOOLS[platform];
  if (!tools) {
    throw publishError(
      "VIBE64_PUBLISH_SDK_PLATFORM_UNSUPPORTED",
      `Android builds are not available on ${platform}: Google publishes no Android build tools for it.`
    );
  }
  const archive = await downloadVerified(tools, path.join(directory, "downloads"), { fetchImpl, signal });
  const commandLineTools = await unpackInto(archive, path.join(directory, "cmdline-tools", tools.version), {
    inner: "cmdline-tools",
    kind: "zip",
    baseEnvironment,
    runCommand
  });
  await writeFile(path.join(directory, ACCEPTANCE_FILE), `${JSON.stringify({
    id: licence.id,
    hash: licence.hash,
    acceptedBy: acceptance.acceptedBy,
    acceptedAt: acceptance.acceptedAt
  }, null, 2)}\n`, { mode: 0o644 });
  await recordAcceptanceForSdkManager(directory, licence);
  const result = await runSdkManager({ baseEnvironment, commandLineTools, directory, javaHome, runCommand, tempRoot });
  const description = await describeAndroidSdk({ androidHome: directory });
  if (!description.ok) {
    throw publishError(
      "VIBE64_PUBLISH_SDK_INSTALL_INCOMPLETE",
      `sdkmanager finished without installing ${description.missing.join(", ")} into ${directory}.`,
      { output: `${result?.stdout || ""}${result?.stderr || ""}`.slice(-8000) }
    );
  }
  return { ...description, licence: { id: licence.id, hash: licence.hash }, commandLineTools: tools.version };
}

const __testables = Object.freeze({ PINNED_COMMAND_LINE_TOOLS, licenceFromRepository, runSdkManager });

export {
  ANDROID_TERMS_URL,
  androidSdkLicence,
  describeAndroidSdk,
  findAndroidSdk,
  installAndroidSdk,
  __testables
};
