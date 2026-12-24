// Generates the throwaway Capacitor shell for a `capacitor` package. The shell is
// Vibe64's, never the project's: it holds exactly the native plugins installed in
// the Content package, at the versions in that package's lockfile, plus the
// pinned Capacitor runtime. Everything here is a pure function of its inputs, so
// the same saved commit always gives the same shell files; the packages those
// pin depend on are resolved by `npm install` when the shell is built
// (shellTemplate/index.js).
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { isBeneathRefusal } from "@local/vibe64-execution/server/filesBeneath";

import { canonicalJson } from "../../canonical.js";
import { publishError } from "../../errors.js";
import { pathWithin, readProjectFile } from "../../paths.js";
import { androidPermissionNames } from "./permissions.js";
import { CAPACITOR_SHELL_TEMPLATE, SHELL_RUNTIME_PACKAGES, SHELL_TOOL_PACKAGES } from "./shellTemplate/index.js";

const SHELL_SPEC_FILE = "vibe64-shell.json";
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
// Capacitor's own platform and tool packages are the shell's, never plugins.
const CAPACITOR_PLATFORM_PACKAGES = new Set(["@capacitor/android", "@capacitor/ios", "@capacitor/cli", "@capacitor/core"]);
const MAX_VERSION_CODE = 2_100_000_000;
// Capacitor's own libraries besides @capacitor/core, versioned with Capacitor's major.
const CAPACITOR_LIBRARIES = Object.freeze(["@capacitor/android", "@capacitor/cli", "@capacitor/ios"]);
// JSKIT's Capacitor package: its update moves an app to the Capacitor major JSKIT needs and lists the steps.
const JSKIT_CAPACITOR = "@jskit-ai/mobile-capacitor";

// A file the source does not have, or one that is no JSON, reads as null; a link
// out of the project is refused (readProjectFile).
async function readJson(sourceRoot, file) {
  try {
    return JSON.parse(await readProjectFile(sourceRoot, file, { encoding: "utf8" }));
  } catch (error) {
    if (isBeneathRefusal(error)) throw error;
    return null;
  }
}

/**
 * The Content package's package.json and the nearest package-lock.json at or
 * above it (a workspace keeps one lockfile at its root), never outside the source.
 */
async function readContentDependencies({ sourceRoot, content }) {
  const root = path.resolve(sourceRoot, content.workdir || ".");
  if (!pathWithin(sourceRoot, root, { allowRoot: true })) {
    throw publishError("VIBE64_PUBLISH_SHELL_WORKDIR_OUTSIDE", `Package ${content.id} Workdir leaves the project.`);
  }
  const manifest = await readJson(sourceRoot, path.join(root, "package.json"));
  let lockDirectory = root;
  let lockfile = null;
  while (pathWithin(sourceRoot, lockDirectory, { allowRoot: true })) {
    lockfile = await readJson(sourceRoot, path.join(lockDirectory, "package-lock.json"));
    if (lockfile) break;
    if (lockDirectory === path.resolve(sourceRoot)) break;
    lockDirectory = path.dirname(lockDirectory);
  }
  const workspaceKey = lockfile ? path.relative(lockDirectory, root).split(path.sep).join("/") : "";
  return { manifest, lockfile, workspaceKey };
}

function lockEntry(lockfile, workspaceKey, name) {
  const nested = workspaceKey ? lockfile.packages[`${workspaceKey}/node_modules/${name}`] : null;
  return nested || lockfile.packages[`node_modules/${name}`] || null;
}

/**
 * The native plugins the app really installed: its direct dependencies whose
 * lockfile entry is a Capacitor plugin (it peers on @capacitor/core). An
 * @capacitor/core on another major than the shell's, or, with it on the shell's,
 * a Capacitor library or plugin built for another major, is a problem with the
 * steps that move the app. Problems are reported, not repaired; preflight shows
 * them (a release stops there) and the packer refuses them before the shell
 * installs anything.
 */
function nativePlugins({ manifest, lockfile, workspaceKey = "" }) {
  const problems = [];
  if (!manifest || typeof manifest !== "object") {
    return {
      plugins: [],
      core: null,
      problems: [{ code: "content-manifest-missing", message: "The Content package has no readable package.json." }]
    };
  }
  if (!lockfile || typeof lockfile.packages !== "object" || lockfile.packages === null) {
    return {
      plugins: [],
      core: null,
      problems: [{
        code: "lockfile-missing",
        message: "The Content package needs a package-lock.json (lockfile version 2 or later) so the app's native plugins have exact versions."
      }]
    };
  }
  const plugins = [];
  let core = null;
  for (const [name, wanted] of Object.entries(manifest.dependencies || {}).sort(([left], [right]) => left.localeCompare(right))) {
    const entry = lockEntry(lockfile, workspaceKey, name);
    if (!entry || typeof entry.version !== "string") {
      problems.push({
        code: "lockfile-stale",
        package: name,
        message: `${name} is in package.json but not in package-lock.json. Install dependencies and save the lockfile.`
      });
      continue;
    }
    if (EXACT_VERSION.test(String(wanted)) && wanted !== entry.version) {
      problems.push({
        code: "lockfile-mismatch",
        package: name,
        message: `${name} is ${wanted} in package.json but ${entry.version} in package-lock.json. Install dependencies and save the lockfile.`
      });
      continue;
    }
    if (name === "@capacitor/core") {
      core = entry.version;
      continue;
    }
    if (CAPACITOR_PLATFORM_PACKAGES.has(name) || !entry.peerDependencies?.["@capacitor/core"]) continue;
    if (!EXACT_VERSION.test(entry.version)) {
      problems.push({ code: "plugin-version", package: name, message: `${name} has no exact registry version in package-lock.json.` });
      continue;
    }
    plugins.push({ name, version: entry.version });
  }
  const moving = core ? capacitorMajorProblem(core, manifest) : null;
  if (moving) {
    problems.push({ code: "capacitor-major", package: "@capacitor/core", message: moving });
  } else if (core) {
    const off = offMajorPackages({ manifest, lockfile, workspaceKey, plugins });
    if (off.length) problems.push({ code: "capacitor-package-major", packages: off.map(({ name }) => name), message: offMajorProblem(off) });
  }
  return { plugins, core, problems };
}

/**
 * The Capacitor major a plugin is built for, from its @capacitor/core peer range, or null when the range does not
 * say. An open-ended part (">=8.0.0", what Capacitor's plugin template writes) names the major it was built for; a
 * bounded part that admits the shell's major (^9.0.0, ">=8.0.0 <10.0.0", "^8.0.0 || ^9.0.0") claims it.
 */
function builtForMajor(range, target) {
  const parts = String(range || "").split("||").map(peerPart);
  if (!parts.length || parts.some((part) => part === null || part.any)) return null;
  const admitting = parts.filter(({ lower, upper }) => lower <= target && (upper === null || upper > target));
  if (!admitting.length) return Math.min(...parts.map(({ lower }) => lower));
  if (admitting.some(({ lower, upper }) => lower === target || upper !== null)) return target;
  return Math.min(...admitting.map(({ lower }) => lower));
}

// One part of a peer range as the majors it admits, { lower, upper } (upper exclusive, null when open), { any } for a
// wildcard, or null when it is not a plain comparator list.
function peerPart(text) {
  let lower = 0;
  let upper = null;
  const tokens = text.trim().split(/\s+/u).filter(Boolean);
  if (!tokens.length) return null;
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?$/u.exec(token);
    if (!match) return null;
    const [, operator = "", majorText, minor = "0", patch = "0"] = match;
    if (!/^\d+$/u.test(majorText)) {
      if (operator || tokens.length > 1) return null;
      return { any: true };
    }
    const major = Number(majorText);
    if (operator === ">=" || operator === ">") {
      lower = Math.max(lower, major);
    } else if (operator === "<") {
      upper = Math.min(upper ?? Infinity, Number(minor) || Number(patch) ? major + 1 : major);
    } else if (operator === "<=") {
      upper = Math.min(upper ?? Infinity, major + 1);
    } else {
      lower = Math.max(lower, major);
      upper = Math.min(upper ?? Infinity, major + 1);
    }
  }
  return { lower, upper };
}

// The app's Capacitor libraries and native plugins that are not on the shell's major, in package.json's order.
function offMajorPackages({ manifest, lockfile, workspaceKey, plugins }) {
  const target = majorOf(CAPACITOR_SHELL_TEMPLATE.capacitor);
  const off = [];
  for (const { name, version } of plugins) {
    const builtFor = builtForMajor(lockEntry(lockfile, workspaceKey, name)?.peerDependencies?.["@capacitor/core"], target);
    if (builtFor === null || builtFor === target) continue;
    // A plugin versioned with Capacitor's major moves to the shell's; any other to its latest release.
    off.push({ name, version, note: `built for Capacitor ${builtFor}`, spec: majorOf(version) === builtFor ? `^${target}.0.0` : "latest" });
  }
  for (const [field, dev] of [["dependencies", false], ["devDependencies", true]]) {
    for (const name of Object.keys(manifest[field] || {}).filter((candidate) => CAPACITOR_LIBRARIES.includes(candidate)).sort()) {
      const version = lockEntry(lockfile, workspaceKey, name)?.version;
      if (!version || majorOf(version) === target) continue;
      off.push({ name, version, note: `Capacitor ${majorOf(version)}`, spec: `^${target}.0.0`, dev });
    }
  }
  return off;
}

function offMajorProblem(off) {
  const pinned = CAPACITOR_SHELL_TEMPLATE.capacitor;
  const target = majorOf(pinned);
  const install = (entries, flag) => entries.length
    ? [`npm install ${flag}${entries.map(({ name, spec }) => `${name}@${spec}`).join(" ")}`]
    : [];
  const commands = [...install(off.filter(({ dev }) => !dev), ""), ...install(off.filter(({ dev }) => dev), "--save-dev ")];
  return `Capacitor packages the app installs are not on Capacitor ${target}, which Vibe64 builds apps with (${pinned}): ` +
    `${off.map(({ name, version, note }) => `${name} ${version} (${note})`).join(", ")}. Where its package.json is, run ` +
    `${commands.join(", then ")}, then save. Preflight checks again that each plugin is built for Capacitor ${target}: ` +
    `its @capacitor/core peer starts at ${target}.0.0.`;
}

function majorOf(version) {
  return Number.parseInt(String(version || ""), 10);
}

/**
 * Why an app whose @capacitor/core is on another major than the shell's cannot be built, with the steps that move
 * it: Capacitor's own migration, one major at a time (each major's `npx cap migrate` takes only the major before
 * it), or for a JSKIT app JSKIT's update, which refuses it and lists them. Null on the shell's major.
 */
function capacitorMajorProblem(core, manifest) {
  const pinned = CAPACITOR_SHELL_TEMPLATE.capacitor;
  const target = majorOf(pinned);
  const found = majorOf(core);
  if (found === target) return null;
  const head = `The app uses @capacitor/core ${core}; Vibe64 builds apps with Capacitor ${pinned}`;
  if (!(found < target)) {
    return `${head} and cannot build ${Number.isInteger(found) ? `a Capacitor ${found} app` : "it"} yet: keep the app on Capacitor ${target}.`;
  }
  if (manifest.dependencies?.[JSKIT_CAPACITOR] || manifest.devDependencies?.[JSKIT_CAPACITOR]) {
    return `${head}. The app uses JSKIT's ${JSKIT_CAPACITOR}, whose update moves it: run npm run jskit:update where its ` +
      `package.json is; it refuses the app and lists each step that moves it to Capacitor ${target}, starting with ` +
      "npx cap migrate; follow them, then save.";
  }
  const steps = [];
  for (let step = found + 1; step <= target; step += 1) steps.push(`npm install --save-dev @capacitor/cli@^${step}.0.0`, "npx cap migrate");
  steps.push("change by hand what npx cap migrate says it could not", "save, so Vibe64 builds from the new package-lock.json");
  return `${head}. Move the app to Capacitor ${target} with Capacitor's migration ` +
    `(https://capacitorjs.com/docs/updating/${target}-0), with Node.js ${CAPACITOR_SHELL_TEMPLATE.node} or newer, ` +
    `where its package.json is: ${steps.map((step, index) => `${index + 1}. ${step}`).join(" ")}.`;
}

function nextVersionCode(previous = null) {
  if (previous === null || previous === undefined) return 1;
  if (!Number.isInteger(previous) || previous < 1 || previous >= MAX_VERSION_CODE) {
    throw publishError(
      "VIBE64_PUBLISH_BUILD_NUMBER_INVALID",
      "The previous Android build number must be a whole number below 2,100,000,000."
    );
  }
  return previous + 1;
}

function assertVersionCode(versionCode) {
  if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > MAX_VERSION_CODE) {
    throw publishError(
      "VIBE64_PUBLISH_SHELL_VERSION_CODE_INVALID",
      "An Android build needs its build number (versionCode), a whole number from 1 to 2,100,000,000."
    );
  }
}

/**
 * The shell's files as text, keyed by shell-relative path.
 */
function shellFiles({ entry, plugins, version, versionCode }) {
  assertVersionCode(versionCode);
  if (!EXACT_VERSION.test(version || "")) {
    throw publishError("VIBE64_PUBLISH_SHELL_VERSION_REQUIRED", `Package ${entry.id} needs its release version, such as 1.5.0.`);
  }
  const pinned = CAPACITOR_SHELL_TEMPLATE.capacitor;
  const dependencies = Object.fromEntries([
    ...SHELL_RUNTIME_PACKAGES.map((name) => [name, pinned]),
    ...plugins.map(({ name, version: pluginVersion }) => [name, pluginVersion])
  ].sort(([left], [right]) => left.localeCompare(right)));
  const packageJson = {
    name: "vibe64-capacitor-shell",
    private: true,
    description: `Generated by Vibe64 for ${entry.application.id}. Disposable; never edit.`,
    dependencies,
    devDependencies: Object.fromEntries(SHELL_TOOL_PACKAGES.map((name) => [name, pinned]))
  };
  const config = {
    appId: entry.application.id,
    appName: entry.application.name,
    webDir: "www",
    loggingBehavior: "none"
  };
  const spec = {
    template: CAPACITOR_SHELL_TEMPLATE.id,
    package: entry.id,
    applicationId: entry.application.id,
    name: entry.application.name,
    version,
    versionCode,
    permissions: androidPermissionNames(entry.permissions),
    deepLinkScheme: entry.deepLinkScheme || null,
    appLinkDomains: [...(entry.appLinkDomains || [])].sort(),
    icon: "icon.png",
    output: `${entry.id}-${version}-unsigned.apk`
  };
  return {
    "package.json": `${JSON.stringify(packageJson, null, 2)}\n`,
    "capacitor.config.json": `${JSON.stringify(config, null, 2)}\n`,
    [SHELL_SPEC_FILE]: canonicalJson(spec)
  };
}

/**
 * Reads the source facts, refuses problems, and returns the shell files.
 */
async function generateShell({ sourceRoot, entry, content, version, versionCode }) {
  if (entry?.packer !== "capacitor") {
    throw publishError("VIBE64_PUBLISH_SHELL_NOT_CAPACITOR", "Only a capacitor package has a native shell.");
  }
  if (content?.packer !== "web-bundle" || content.id !== entry.content) {
    throw publishError("VIBE64_PUBLISH_SHELL_CONTENT_REQUIRED", `Package ${entry.id} needs its web-bundle Content package.`);
  }
  const found = nativePlugins(await readContentDependencies({ sourceRoot, content }));
  if (found.problems.length) {
    throw publishError(
      "VIBE64_PUBLISH_SHELL_PLUGINS_INVALID",
      found.problems.map(({ message }) => message).join(" "),
      { problems: found.problems }
    );
  }
  return { files: shellFiles({ entry, plugins: found.plugins, version, versionCode }), plugins: found.plugins, core: found.core };
}

/**
 * Writes the shell into an empty throwaway folder: its files, the built web
 * content as `www`, and the app icon.
 */
async function writeShell({ shellRoot, files, webRoot, iconBytes }) {
  await mkdir(shellRoot, { recursive: false });
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(shellRoot, name), text, { flag: "wx" });
  await cp(webRoot, path.join(shellRoot, "www"), { recursive: true, errorOnExist: true, force: false });
  await writeFile(path.join(shellRoot, "icon.png"), iconBytes, { flag: "wx" });
}

const __testables = Object.freeze({ shellFiles });

export {
  generateShell,
  nativePlugins,
  nextVersionCode,
  readContentDependencies,
  writeShell,
  __testables
};
