// The three publish stages. Stage 1 builds third-party code with no credentials
// and snapshots unsigned artifacts with checksums into an immutable result store,
// which keeps each package's newest builds (pruneResultStore).
// Stage 2 hands the exact bytes and caller-supplied credentials (private temporary
// files or stdin, always removed) to a destination. Stage 3 reads the published
// version back; a target succeeds only then.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { spawnCommand } from "@local/vibe64-execution/server/commandSpawner";
import { lstatBeneath, openFileBeneath, readdirBeneath } from "@local/vibe64-execution/server/filesBeneath";

import { canonicalJson, sha256 } from "./canonical.js";
import { publishError } from "./errors.js";
import { pathWithin } from "./paths.js";
import { runStageCommand } from "./projectCommands.js";
import { tail } from "./tail.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/**
 * The environment the process started with. Only BUILD_ENVIRONMENT_PASSTHROUGH
 * names (PATH and locale) reach the tools Vibe64 runs.
 * @typedef {Readonly<Record<string, string | undefined>>} BaseEnvironment
 */

const VIBE64_PUBLISH_ARTIFACTS_CONTRACT = "vibe64.publish-artifacts.v1";
const BUILD_ENVIRONMENT_PASSTHROUGH = Object.freeze(["PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TERM"]);
const CREDENTIAL_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|PRIVATE_KEY|API_KEY|CREDENTIAL|_AUTH)/iu;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PLAN_HASH = /^sha256:([0-9a-f]{64})$/u;
const PLAN_FOLDER = /^[0-9a-f]{64}$/u;
// A folder a build or a signing writes before it is renamed into place: `<name>.partial-<uuid>`.
const PARTIAL = /\.partial-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// How many builds of each package the result store keeps (the person's answer, 27 Dec 2026): the newest three, besides
// those a caller still needs; a `*.partial-*` folder older than a day is a run that stopped before it finished.
const KEPT_BUILDS_PER_PACKAGE = 3;
const PARTIAL_KEPT_MS = 24 * 60 * 60 * 1000;

function absolute(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw publishError("VIBE64_PUBLISH_STAGE_PATH_INVALID", `${label} must be an absolute path.`);
  }
  return path.resolve(value);
}

/**
 * The fixed variables every Vibe64-run tool inherits from its base environment.
 * @param {BaseEnvironment} baseEnvironment
 */
function passthroughEnvironment(baseEnvironment) {
  const environment = {};
  for (const name of BUILD_ENVIRONMENT_PASSTHROUGH) {
    if (typeof baseEnvironment[name] === "string") environment[name] = baseEnvironment[name];
  }
  return environment;
}

/**
 * Stage 1 environment: a fixed passthrough (PATH and locale), a fresh credential-free
 * HOME, and the package's declared non-secret build Environment. Nothing else.
 * @param {{ baseEnvironment: BaseEnvironment, declared?: { name: string, value: string }[], home: string, cacheDirectory?: string }} input
 */
function buildStageEnvironment({ baseEnvironment, declared = [], home, cacheDirectory = "" }) {
  const environment = passthroughEnvironment(baseEnvironment);
  Object.assign(environment, {
    HOME: home,
    TMPDIR: path.join(home, "tmp"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: cacheDirectory || path.join(home, ".cache"),
    npm_config_userconfig: path.join(home, ".npmrc"),
    npm_config_cache: path.join(cacheDirectory || path.join(home, ".cache"), "npm"),
    GIT_TERMINAL_PROMPT: "0",
    CI: "1"
  });
  for (const entry of declared) {
    if (!/^[A-Z_][A-Z0-9_]*$/u.test(entry?.name || "") || typeof entry.value !== "string") {
      throw publishError("VIBE64_PUBLISH_BUILD_ENVIRONMENT_INVALID", "Build Environment entries need an uppercase name and a text value.");
    }
    if (CREDENTIAL_NAME.test(entry.name)) {
      throw publishError(
        "VIBE64_PUBLISH_CREDENTIAL_IN_BUILD",
        `Build Environment ${entry.name} looks like a credential; builds run without credentials.`
      );
    }
    if (Object.hasOwn(environment, entry.name)) {
      throw publishError("VIBE64_PUBLISH_BUILD_ENVIRONMENT_RESERVED", `Build Environment ${entry.name} is reserved by the build stage.`);
    }
    environment[entry.name] = entry.value;
  }
  return environment;
}

/**
 * Runs Vibe64's own pinned tools (signing, upload, toolchain setup) without a
 * shell, with exactly the given environment, through the editor's command
 * spawner. The project's own code never runs through this: Stage 1 goes
 * through the command gateway (projectCommands.js). An abort sends SIGTERM and
 * answers at once, as Node's spawn `signal` option does.
 */
function runPackagingTool({ command, args, cwd, env, stdin = null, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, exitCode: null, stdout: "", stderr: "", error: "The operation was aborted" });
      return;
    }
    const child = spawnCommand(command, args, {
      cwd,
      env,
      input: stdin,
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.on("stdout", (chunk) => {
      stdout = tail(stdout + chunk);
    });
    child.on("stderr", (chunk) => {
      stderr = tail(stderr + chunk);
    });
    // A command can exit without reading its input (Git refusing a directory that
    // is not a repository); writing it then fails with EPIPE, and the exit status
    // and stderr say what happened. Any other write failure fails the run.
    let inputError = null;
    child.on("input-error", (error) => {
      if (error.code !== "EPIPE") inputError = error;
    });
    const abort = () => {
      child.kill("SIGTERM");
      resolve({ ok: false, exitCode: null, stdout, stderr, error: "The operation was aborted" });
    };
    signal?.addEventListener("abort", abort, { once: true });
    const done = (result) => {
      signal?.removeEventListener("abort", abort);
      resolve(result);
    };
    child.on("error", (error) => done({ ok: false, exitCode: null, stdout, stderr, error: error.message }));
    child.on("close", (exitCode) => done(inputError
      ? { ok: false, exitCode, stdout, stderr, error: inputError.message }
      : { ok: exitCode === 0, exitCode, stdout, stderr }));
  });
}

async function fileSha256Hex(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function fileSha256(file) {
  return `sha256:${await fileSha256Hex(file)}`;
}

async function listFiles(root, prefix = "") {
  const files = [];
  for (const entry of (await readdir(path.join(root, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(root, relative));
    else if (entry.isFile()) files.push(relative);
    else throw publishError("VIBE64_PUBLISH_ARTIFACT_INVALID", `Artifact ${relative} is not a regular file.`);
  }
  return files;
}

/**
 * One digest names a whole artifact set: every file's path and checksum.
 */
function artifactsDigest(manifest) {
  return sha256(manifest.files.map(({ path: file, sha256: checksum }) => `${checksum}  ${file}\n`).join(""));
}

function resultDirectory(resultStore, planHash, packageId) {
  const match = PLAN_HASH.exec(planHash || "");
  if (!match) throw publishError("VIBE64_PUBLISH_STAGE_PLAN_HASH_REQUIRED", "A stage needs the plan hash.");
  if (!ID.test(packageId || "")) throw publishError("VIBE64_PUBLISH_STAGE_PACKAGE_REQUIRED", "A stage needs a package id.");
  return path.join(absolute(resultStore, "Result store"), match[1], packageId);
}

async function readArtifacts(directory) {
  const manifest = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8"));
  if (manifest?.contract !== VIBE64_PUBLISH_ARTIFACTS_CONTRACT) {
    throw publishError("VIBE64_PUBLISH_ARTIFACT_MANIFEST_ABSENT", "The result store holds no Vibe64 artifact manifest.");
  }
  return { directory, manifest, digest: artifactsDigest(manifest) };
}

/**
 * Re-hashes the stored bytes so Stage 2 signs and uploads exactly what Stage 1 built.
 */
async function verifyArtifacts(artifacts) {
  const filesRoot = path.join(artifacts.directory, "files");
  const present = await listFiles(filesRoot);
  const declared = artifacts.manifest.files.map(({ path: file }) => file);
  if (present.join("\n") !== declared.join("\n")) {
    throw publishError("VIBE64_PUBLISH_ARTIFACTS_MANIFEST_CHANGED", "The stored artifacts no longer match their manifest.");
  }
  for (const file of artifacts.manifest.files) {
    if (await fileSha256(path.join(filesRoot, file.path)) !== file.sha256) {
      throw publishError("VIBE64_PUBLISH_ARTIFACT_CHANGED", `Artifact ${file.path} changed after it was built.`);
    }
  }
  return artifacts;
}

/**
 * A completed, still-intact build of this plan and package, or null.
 */
async function storedArtifacts({ resultStore, planHash, packageId }) {
  const directory = resultDirectory(resultStore, planHash, packageId);
  if (!await stat(path.join(directory, "manifest.json")).catch(() => null)) return null;
  return { ...await verifyArtifacts(await readArtifacts(directory)), reused: true };
}

// The build's folders are the project's own code's to change while it builds, so
// its outputs are read from inside its root only (filesBeneath): a link on the
// way that leads out of the root is refused, and an output that is or holds a
// link is no regular file, as ever.
const BUILD_FILES = Object.freeze({ area: "the build's folder" });

function notRegular(artifactPath) {
  return publishError("VIBE64_PUBLISH_ARTIFACT_INVALID", `Artifact ${artifactPath} is not a regular file.`);
}

/**
 * Copies the output at `relativePath` below `root` (a file, or a folder of
 * files and folders) to `target`, which must not exist yet.
 */
async function snapshotOutput(root, relativePath, target, artifactPath, entry = null) {
  const found = entry || await lstatBeneath(root, relativePath, BUILD_FILES);
  if (found.isDirectory()) {
    await mkdir(target);
    for (const child of await readdirBeneath(root, relativePath, { ...BUILD_FILES, withFileTypes: true })) {
      await snapshotOutput(root, path.posix.join(relativePath, child.name), path.join(target, child.name), `${artifactPath}/${child.name}`, child);
    }
    return;
  }
  if (!found.isFile()) throw notRegular(artifactPath);
  const { handle } = await openFileBeneath(root, relativePath, BUILD_FILES);
  try {
    // A name swapped since it was listed is looked at again, as opened.
    if (!(await handle.stat()).isFile()) throw notRegular(artifactPath);
    await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), createWriteStream(target, { flags: "wx" }));
  } finally {
    await handle.close();
  }
}

/**
 * Stage 1: the build steps in a credential-free environment, then the declared
 * outputs snapshotted with checksums into the result store.
 * @param {object} input
 * @param {BaseEnvironment} input.baseEnvironment PATH and locale for the build steps
 * @param {string} [input.tempRoot] the caller's own temporary folder, where the throwaway build HOME is made (else TMPDIR)
 */
async function runBuildStage({
  planHash,
  packageId,
  steps = [],
  outputs = [],
  environment = [],
  resultStore,
  allowedRoots = [],
  baseEnvironment,
  cacheDirectory = "",
  projectSlug = "",
  tempRoot = os.tmpdir(),
  signal
}, {
  runCommand = runStageCommand
} = {}) {
  // Resumable: a completed build for this plan and package is reused after verification.
  const stored = await storedArtifacts({ resultStore, planHash, packageId });
  if (stored) return stored;
  const directory = resultDirectory(resultStore, planHash, packageId);
  const roots = allowedRoots.map((root) => absolute(root, "Allowed root"));
  if (!roots.length) throw publishError("VIBE64_PUBLISH_STAGE_ROOTS_REQUIRED", "A build stage needs the roots it may run in.");
  const outputPaths = outputs.map((output) => absolute(output, "Build output"));
  if (!outputPaths.length) throw publishError("VIBE64_PUBLISH_STAGE_OUTPUT_REQUIRED", "A build stage needs at least one output.");
  for (const candidate of [...outputPaths, ...steps.map((step) => absolute(step.cwd, "Build step directory"))]) {
    if (!roots.some((root) => pathWithin(root, candidate, { allowRoot: true }))) {
      throw publishError("VIBE64_PUBLISH_STAGE_PATH_OUTSIDE", `${candidate} is outside the build's allowed roots.`);
    }
  }
  const home = await mkdtemp(path.join(absolute(tempRoot, "Build temp root"), "vibe64-build-home-"));
  const partial = `${directory}.partial-${randomUUID()}`;
  try {
    await mkdir(path.join(home, "tmp"), { recursive: true });
    const env = buildStageEnvironment({ baseEnvironment, declared: environment, home, cacheDirectory });
    for (const step of steps) {
      if (!Array.isArray(step.argv) || !step.argv.length || step.argv.some((value) => typeof value !== "string")) {
        throw publishError("VIBE64_PUBLISH_STAGE_STEP_INVALID", `Build step ${step.label} needs argv.`);
      }
      const result = await runCommand({ command: step.argv[0], args: step.argv.slice(1), cwd: step.cwd, env, signal, projectSlug });
      if (result?.ok !== true) {
        throw publishError(
          "VIBE64_PUBLISH_BUILD_FAILED",
          `${step.label} failed${result?.exitCode == null ? "" : ` with exit code ${result.exitCode}`}.`,
          {
            step: step.label,
            output: tail(`${result?.stdout || ""}${result?.stderr || ""}${result?.error || ""}`)
          }
        );
      }
    }
    const filesRoot = path.join(partial, "files");
    await mkdir(filesRoot, { recursive: true });
    for (const output of outputPaths) {
      const root = roots.find((candidate) => pathWithin(candidate, output, { allowRoot: true }));
      const relativePath = path.relative(root, output).split(path.sep).join("/");
      const details = await lstatBeneath(root, relativePath, BUILD_FILES).catch((error) => {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
        throw error;
      });
      if (!details) throw publishError("VIBE64_PUBLISH_BUILD_OUTPUT_ABSENT", `The build did not produce ${path.basename(output)}.`);
      const name = path.basename(output);
      await snapshotOutput(root, relativePath, path.join(filesRoot, name), name, details);
    }
    const files = [];
    for (const file of await listFiles(filesRoot)) {
      const absoluteFile = path.join(filesRoot, file);
      files.push({ path: file, size: (await stat(absoluteFile)).size, sha256: await fileSha256(absoluteFile) });
      await chmod(absoluteFile, 0o444);
    }
    const manifest = { contract: VIBE64_PUBLISH_ARTIFACTS_CONTRACT, planHash, package: packageId, files };
    await writeFile(path.join(partial, "manifest.json"), canonicalJson(manifest), { mode: 0o444 });
    await mkdir(path.dirname(directory), { recursive: true });
    await rename(partial, directory);
    return { directory, manifest, digest: artifactsDigest(manifest), reused: false };
  } finally {
    await removeTree(home);
    await removeTree(partial);
  }
}

/** The folders in `folder` (never a link to one), or none when it is gone. */
async function foldersIn(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** Removes the `*.partial-*` folders in `folder` last changed before `cutoff`: each a run that stopped part way. */
async function sweepPartials(folder, names, cutoff, removed) {
  for (const name of names.filter((candidate) => PARTIAL.test(candidate))) {
    const info = await lstat(path.join(folder, name)).catch(() => null);
    if (!info?.isDirectory() || info.mtimeMs >= cutoff) continue;
    await removeTree(path.join(folder, name));
    removed.push(path.join(folder, name));
  }
}

/**
 * Keeps each package's newest KEPT_BUILDS_PER_PACKAGE builds in the result store (`<store>/<plan>/<package>`, newest by
 * when its manifest was written), and every build of a plan `keep` names (a release that has not finished, the run just
 * done, whose reused build may be older), removing the rest with their signed APKs, and the `*.partial-*` folders a run
 * left more than a day ago. A caller runs it after a run ends, when no build of its writes; its cost follows the
 * builds the store holds, which this keeps to a few per package. Answers the folders it removed.
 * @param {{ resultStore: string, keep?: string[], now?: () => number }} input
 */
async function pruneResultStore({ resultStore, keep = [], now = Date.now }) {
  const root = absolute(resultStore, "Result store");
  const kept = new Set(keep.map((planHash) => PLAN_HASH.exec(planHash || "")?.[1]).filter(Boolean));
  const cutoff = now() - PARTIAL_KEPT_MS;
  const removed = [];
  const builds = new Map();
  for (const plan of (await foldersIn(root)).filter((name) => PLAN_FOLDER.test(name))) {
    const planFolder = path.join(root, plan);
    const names = await foldersIn(planFolder);
    await sweepPartials(planFolder, names, cutoff, removed);
    for (const packageId of names.filter((name) => ID.test(name))) {
      const folder = path.join(planFolder, packageId);
      const manifest = await lstat(path.join(folder, "manifest.json")).catch(() => null);
      if (!manifest?.isFile()) continue;
      const signed = path.join(folder, "signed");
      await sweepPartials(signed, await foldersIn(signed), cutoff, removed);
      builds.set(packageId, [...(builds.get(packageId) || []), { plan, folder, at: manifest.mtimeMs }]);
    }
  }
  for (const list of builds.values()) {
    list.sort((left, right) => right.at - left.at || right.plan.localeCompare(left.plan));
    for (const build of list.slice(KEPT_BUILDS_PER_PACKAGE).filter(({ plan }) => !kept.has(plan))) {
      await removeTree(build.folder);
      removed.push(build.folder);
      // The plan's folder goes with its last build; one still holding another package's stays.
      await rmdir(path.dirname(build.folder)).catch((error) => {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error?.code)) throw error;
      });
    }
  }
  return { removed };
}

/**
 * Credentials exist only for the duration of one Stage 2 operation: files are 0600
 * in a private 0700 directory, stdin values are buffers, and both are removed or
 * zeroed whatever happens.
 */
async function withStageCredentials({ credentials = [], obtainCredential, tempRoot = os.tmpdir() }, operation) {
  // readable-check: allow method-probe - input validation: the publishing caller hands over the operation that uses the credentials
  if (typeof operation !== "function") throw new TypeError("withStageCredentials requires an operation.");
  // readable-check: allow method-probe - input validation: a destination with credentials needs the caller's credential source
  if (credentials.length && typeof obtainCredential !== "function") {
    throw publishError("VIBE64_PUBLISH_CREDENTIAL_MISSING", "This destination needs credentials and none were supplied.");
  }
  const directory = await mkdtemp(path.join(absolute(tempRoot, "Credential temp root"), "vibe64-credentials-"));
  const buffers = [];
  try {
    await chmod(directory, 0o700);
    const files = {};
    const stdin = {};
    for (const spec of credentials) {
      if (!ID.test(spec?.id || "") || !["file", "stdin"].includes(spec.delivery)) {
        throw publishError("VIBE64_PUBLISH_CREDENTIAL_SPEC_INVALID", "Credential specs need an id and a file or stdin delivery.");
      }
      const value = await obtainCredential(spec);
      if (typeof value !== "string" && !Buffer.isBuffer(value)) {
        throw publishError("VIBE64_PUBLISH_CREDENTIAL_UNAVAILABLE", `${spec.label || spec.id} is not available.`);
      }
      const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
      buffers.push(buffer);
      if (spec.delivery === "file") {
        files[spec.id] = path.join(directory, spec.id);
        await writeFile(files[spec.id], buffer, { mode: 0o600, flag: "wx" });
      } else {
        stdin[spec.id] = buffer;
      }
    }
    return await operation({ files, stdin });
  } finally {
    for (const buffer of buffers) buffer.fill(0);
    await removeTree(directory);
  }
}

function expectedChecksum(destination, artifacts) {
  // readable-check: allow method-probe - optional operation: a destination definition may compute its own expected checksum
  return typeof destination.expectedChecksum === "function" ? destination.expectedChecksum(artifacts) : artifacts.digest;
}

/**
 * Stage 3 alone: what the destination reports for this target and version. A
 * destination that cannot read without signing in declares readBackCredentials.
 * `toolchains` (such as { javaHome, androidHome }) passes through to destinations
 * that run local signing tools; registry destinations ignore it. `addressPolicy`, the
 * outbound address policy a host holds registry requests to, passes through too.
 */
async function readBackTarget({ destination, target, version, artifacts, obtainCredential, tempRoot, toolchains = {}, addressPolicy }) {
  const credentials = destination.readBackCredentials(target);
  const result = credentials.length
    ? await withStageCredentials({
      credentials,
      obtainCredential,
      tempRoot
    }, (supplied) => destination.readBack({
      target,
      version,
      artifacts,
      credentials: supplied,
      tempRoot,
      toolchains,
      addressPolicy
    }))
    : await destination.readBack({ target, version, artifacts, tempRoot, toolchains, addressPolicy });
  if (!result || typeof result.published !== "boolean") {
    throw publishError("VIBE64_PUBLISH_READ_BACK_INVALID", `${destination.label} returned no read-back result.`);
  }
  return { ...result, expected: assertPublishedContents({ destination, target, version, artifacts, result }) };
}

/**
 * A version the destination already holds must hold exactly these artifacts: anything else is a conflict, which the
 * read-back and every dry run refuse alike. Returns the expected checksum.
 */
function assertPublishedContents({ destination, target, version, artifacts, result }) {
  const expected = expectedChecksum(destination, artifacts);
  if (result.published && result.checksum !== expected) {
    throw publishError(
      "VIBE64_PUBLISH_VERSION_CONFLICT",
      `${destination.label} already has ${version} with different contents. Publish a new version instead.`,
      { target: target.id, version, published: result.checksum || null, expected }
    );
  }
  return expected;
}

/**
 * Stage 2 + 3 for one target, resumable and idempotent: the same version and
 * checksum already published is success; a different checksum is an error.
 * `baseEnvironment` gives the destination's upload tools their PATH and locale.
 * @param {object} input
 * @param {BaseEnvironment} input.baseEnvironment
 */
async function publishTarget({
  destination,
  target,
  version,
  artifacts,
  previous = null,
  obtainCredential,
  tempRoot,
  baseEnvironment,
  toolchains = {},
  addressPolicy,
  now = () => new Date().toISOString()
}) {
  const startedAt = now();
  await verifyArtifacts(artifacts);
  const checksum = expectedChecksum(destination, artifacts);
  if (previous?.status === "proven" && previous.version === version && previous.checksum === checksum) return previous;
  const before = await readBackTarget({ destination, target, version, artifacts, obtainCredential, tempRoot, toolchains, addressPolicy });
  if (before.published) {
    return {
      target: target.id,
      version,
      checksum,
      status: "proven",
      alreadyPublished: true,
      proof: before.proof || null,
      startedAt,
      finishedAt: now()
    };
  }
  const upload = await withStageCredentials({
    credentials: destination.credentials,
    obtainCredential,
    tempRoot
  }, (credentials) => destination.upload({
    target, version, artifacts, credentials, baseEnvironment, tempRoot, toolchains, addressPolicy
  }));
  const after = await readBackTarget({ destination, target, version, artifacts, obtainCredential, tempRoot, toolchains, addressPolicy });
  if (!after.published) {
    throw publishError("VIBE64_PUBLISH_NOT_PROVEN", `${destination.label} accepted the upload but does not show ${version} yet.`, {
      target: target.id,
      version,
      upload: upload ?? null
    });
  }
  return {
    target: target.id,
    version,
    checksum,
    status: "proven",
    alreadyPublished: false,
    proof: after.proof || null,
    startedAt,
    finishedAt: now()
  };
}

const __testables = Object.freeze({ BUILD_ENVIRONMENT_PASSTHROUGH, KEPT_BUILDS_PER_PACKAGE, PARTIAL_KEPT_MS });

export {
  VIBE64_PUBLISH_ARTIFACTS_CONTRACT,
  artifactsDigest,
  assertPublishedContents,
  buildStageEnvironment,
  fileSha256Hex,
  passthroughEnvironment,
  pruneResultStore,
  publishTarget,
  readArtifacts,
  readBackTarget,
  runBuildStage,
  runPackagingTool,
  storedArtifacts,
  verifyArtifacts,
  withStageCredentials,
  __testables
};
