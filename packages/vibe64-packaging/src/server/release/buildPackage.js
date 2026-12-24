// Builds one declared package from one saved commit: export the commit into a
// throwaway folder, run the packer's credential-free Stage 1 recipe there, store
// the checksummed artifacts and check them. The editor and `vibe64-publish build`
// both use this, so a commit is built by the same recipe wherever it is built.
// Its bytes are the same too, except a `capacitor` package's: its shell has no
// lockfile, so `npm install` resolves the shell's own transitive packages on the
// day (shellTemplate/index.js), and a later build of the commit can differ.
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { VIBE64_PACKAGING_SOURCE_EXCLUSIONS } from "@local/vibe64-genesis/server/packaging";

import { canonicalJson, sha256 } from "../canonical.js";
import { publishError } from "../errors.js";
import { vibe64Packer } from "../packers/index.js";
import { runBuildStage, storedArtifacts } from "../stages.js";
import { exportSavedCommit } from "./exportCommit.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/**
 * Without a release plan (a build on its own), the result store is keyed by
 * everything Vibe64 pins for the bytes: commit, Packaging, package, version and,
 * for app packages, the build number and the pinned native template (a
 * `capacitor` shell's transitive npm packages, resolved on the day, are not).
 */
function buildOnlyKey({ commit, packagingHash, packageId, version, versionCode = null, template = null }) {
  return sha256(canonicalJson({
    contract: "vibe64.publish-build.v1",
    commit,
    packagingHash,
    package: packageId,
    version,
    ...(versionCode === null ? {} : { versionCode }),
    ...(template === null ? {} : { template })
  }));
}

/**
 * @param {object} request
 * @param {string} request.projectRoot
 * @param {string} request.commit
 * @param {object} request.packaging the project's parsed Packaging
 * @param {string} request.packageId
 * @param {string | null} [request.version]
 * @param {string | null} [request.planHash]
 * @param {string} request.resultStore
 * @param {string} [request.workRoot] the caller's own temporary folder, where the exported source and the build's
 *   throwaway HOME are made (else TMPDIR)
 * @param {import("../stages.js").BaseEnvironment} request.baseEnvironment the environment the process started with;
 *   its PATH and locale reach the build
 * @param {string} [request.cacheDirectory]
 * @param {number | null} [request.versionCode]
 * @param {object} [request.toolchains] the local toolchains the packer's recipe uses
 * @param {object[] | null} [request.contentArtifacts]
 * @param {string} [request.projectSlug]
 * @param {AbortSignal} [request.signal]
 * @param {object} [commands]
 * @param {Function} [commands.runCommand] what the build stage runs commands with
 */
async function buildPackage({
  projectRoot,
  commit,
  packaging,
  packageId,
  // readable-check: allow dependency-default - data: the release version, none for a build-only package
  version = null,
  // readable-check: allow dependency-default - data: the release plan's hash, none for a build-only package
  planHash = null,
  resultStore,
  workRoot = os.tmpdir(),
  baseEnvironment,
  cacheDirectory = "",
  // readable-check: allow dependency-default - data: an Android version code, none for other packers
  versionCode = null,
  // readable-check: allow dependency-default - data: the local toolchain folders, none for a packer that needs none
  toolchains = {},
  contentArtifacts = null,
  projectSlug = "",
  signal
}, { runCommand } = {}) {
  const entry = packaging?.packages?.find((candidate) => candidate.id === packageId);
  if (!entry) throw publishError("VIBE64_PUBLISH_PACKAGE_UNKNOWN", `Packaging declares no package ${packageId}.`);
  const packer = vibe64Packer(entry.packer);
  // readable-check: allow method-probe - optional operation: a packer definition has templates() only when it builds from a template
  const template = typeof packer.templates === "function" ? packer.templates() : null;
  const key = planHash || buildOnlyKey({ commit, packagingHash: packaging.packagingHash, packageId, version, versionCode, template });
  const stored = await storedArtifacts({ resultStore, planHash: key, packageId });
  if (stored) {
    return {
      planHash: key,
      package: packageId,
      packer: entry.packer,
      artifacts: stored,
      check: await packer.checkArtifacts({ artifacts: stored, version })
    };
  }
  // An app package's Content (a web-bundle) builds first, once, into the same store.
  const content = entry.content ? packaging.packages.find((candidate) => candidate.id === entry.content) : null;
  if (entry.content && !content) {
    throw publishError(
      "VIBE64_PUBLISH_CONTENT_UNKNOWN",
      `Package ${entry.id} names Content ${entry.content}, which Packaging does not declare.`
    );
  }
  const builtContent = content && !contentArtifacts
    ? (await buildPackage({
        projectRoot,
        commit,
        packaging,
        packageId: content.id,
        planHash,
        resultStore,
        workRoot,
        baseEnvironment,
        cacheDirectory,
        projectSlug,
        signal
      }, { runCommand })).artifacts
    : contentArtifacts;
  const source = await mkdtemp(path.join(workRoot, "vibe64-release-source-"));
  try {
    const { commitTime } = await exportSavedCommit({
      projectRoot,
      commit,
      directory: path.join(source, "project"),
      exclude: VIBE64_PACKAGING_SOURCE_EXCLUSIONS
    });
    const sourceRoot = path.join(source, "project");
    const recipe = await packer.buildRecipe({
      sourceRoot,
      entry,
      version,
      commitTime,
      content,
      contentArtifacts: builtContent,
      versionCode,
      toolchains,
      baseEnvironment,
      cacheDirectory
    });
    const artifacts = await runBuildStage({
      planHash: key,
      packageId,
      steps: recipe.steps,
      outputs: recipe.outputs,
      environment: recipe.environment,
      resultStore,
      allowedRoots: recipe.allowedRoots,
      baseEnvironment,
      cacheDirectory,
      projectSlug,
      tempRoot: workRoot,
      signal
    }, { runCommand });
    const check = await packer.checkArtifacts({ artifacts, version });
    return { planHash: key, package: packageId, packer: entry.packer, artifacts, check };
  } finally {
    await removeTree(source);
  }
}

export { buildOnlyKey, buildPackage };
