// The local publishing service: one per running Vibe64. The person's keys,
// licences and toolchains are theirs (one set on this computer); targets,
// history, confirmations and results are each project's own state.
import { createReadStream } from "node:fs";
import { chmod, mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CAPACITOR_SHELL_TEMPLATE,
  buildPackage,
  gatherAndroidSourceFacts,
  gatherAndroidToolchainFacts,
  generateSideloadKey,
  npmTokenUserconfig,
  pruneResultStore,
  publishTarget,
  pypiSettingsForAddress,
  vibe64Destination,
  withStageCredentials
} from "@local/vibe64-packaging/server";
import { createAgeStore, createRecoveryKit, restoreRecoveryKit } from "@local/vibe64-packaging/server/keys";
import { installTwine } from "@local/vibe64-packaging/server/toolchains";
import { gatherCredentialFacts } from "@local/vibe64-packaging/server/preflight/registries";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { runtimePackBinPaths } from "@local/vibe64-execution/server";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";
import { trustedProjectRoot } from "@local/vibe64-core/server/trustedSessionRecords";
import { resolveDefaultLocalEditorSystemRoot } from "@local/vibe64-core/server/studioRoots";

import { PUBLISH_ACCOUNT_KINDS, PUBLISH_DESTINATION_CATALOG } from "../shared/destinationCatalog.js";
import { confirmingActor, createConfirmationService } from "./confirmationService.js";
import { createCredentialBroker, sideloadKeyEntryId } from "./credentialBroker.js";
import { createLanShare } from "./lanShare.js";
import { createProjectRepository } from "./projectRepository.js";
import { createReleaseOrchestrator } from "./releaseOrchestrator.js";
import { createSessionReleaseWriter } from "./sessionReleaseWriter.js";
import { createReleaseHistoryStore } from "./state/releaseHistoryStore.js";
import { createTargetsStore } from "./state/targetsStore.js";
import { createToolchainManager } from "./toolchainLicence.js";
import { createVerificationRunner } from "./verificationRunner.js";
import { publishingError } from "./publishingError.js";

/** @typedef {ReturnType<typeof import("./toolchainLicence.js").createToolchainManager>} ToolchainManager */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@local/vibe64-source-editor/server/types").SourceEditorService} SourceEditorService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * Where publishing keeps the person's own files. Their publishing store (the passphrase-sealed keys file, its index and
 * the licence acceptances) is in the editor's private state, which every session, agent and Preview has hidden though
 * each runs as the editor's own account: below the state root a session could copy the keys file and guess the
 * passphrase offline (20261203-publishing-private-store moved it from there). So are the toolchains and the folder the
 * tools get their throwaway homes in, since the editor runs those tools itself, with a token or an install key at hand
 * (java, sdkmanager, apksigner, keytool, twine): a session that wrote either could have it run a tool of its own, or
 * read the token while a tool ran. The build cache stays in the cache folder: only Stage 1 builds use it, inside
 * units that have the private state hidden.
 * @param {RuntimeEnv} env
 */
function publishingRoots(env) {
  const systemRoot = String(getStudioProjectContext()?.systemRoot || "").trim() || resolveDefaultLocalEditorSystemRoot({ env });
  const cacheHome = String(env.XDG_CACHE_HOME || "").trim() || path.join(os.homedir(), ".cache");
  return {
    personalRoot: path.resolve(env.VIBE64_PUBLISHING_HOME || privateStatePath(systemRoot, "publishing")),
    toolchainsRoot: path.resolve(env.VIBE64_PUBLISHING_TOOLCHAINS || privateStatePath(systemRoot, "publishing-toolchains")),
    cacheRoot: path.resolve(env.VIBE64_PUBLISHING_CACHE || path.join(cacheHome, "vibe64", "publishing", "build-cache")),
    tempRoot: privateStatePath(systemRoot, "publishing-tmp")
  };
}

/**
 * The folder the publishing tools get their throwaway homes in, made private (0700) each time it is about to be used.
 * @param {string} folder
 * @returns {() => Promise<string>}
 */
function privateFolderOf(folder) {
  return async () => {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
    return folder;
  };
}

/** Shown for a failure that is not a refusal: its own words (a file path, a system error) are for the log. */
const PUBLISHING_FAILED_MESSAGE = "Publishing hit a problem on this computer. Try again; if it keeps happening, ask for the editor's log.";

/**
 * A refusal speaks for itself: an AppError, or an error with a Vibe64 code, which every publishing and packaging
 * refusal carries (`vibe64_...`, `VIBE64_PUBLISH_...`). Anything else is a fault: a system error, git's own output.
 */
function isPublishingRefusal(error) {
  return error instanceof AppError || /^vibe64_/iu.test(String(error?.code || ""));
}

/**
 * A result shape the routes and assistant contracts share: a refusal keeps its code and words; any other failure is
 * logged and answers a plain sentence under `vibe64_publishing_failed`, which answers 500.
 * @param {RuntimeLogger} logger
 */
function createPublishingResult(logger) {
  return async function publishingResult(operation) {
    try {
      return { ok: true, ...await operation() };
    } catch (error) {
      if (!isPublishingRefusal(error)) {
        logger.error({ error }, "Publishing failed.");
        return { ok: false, code: "vibe64_publishing_failed", error: PUBLISHING_FAILED_MESSAGE };
      }
      return {
        ok: false,
        code: String(error.code || "vibe64_publishing_failed"),
        error: String(error.message || "Publishing failed."),
        ...(error.messageCode ? { messageCode: String(error.messageCode) } : {}),
        ...(error.details && typeof error.details === "object" ? { details: error.details } : {})
      };
    }
  };
}

/**
 * The toolchains publishing uses: this computer's Android toolchains, and the
 * Python publishing tools in their own folder.
 * @param {object} dependencies
 * @param {ToolchainManager} dependencies.baseToolchains
 * @param {string} dependencies.pythonTools
 */
function createPublishingToolchains({ baseToolchains, pythonTools }) {
  async function status() {
    return {
      ...await baseToolchains.status(),
      python: { ready: Boolean(await stat(path.join(pythonTools, "bin", "python")).catch(() => null)), folder: pythonTools }
    };
  }

  async function registryTools() {
    return await stat(path.join(pythonTools, "bin", "python")).catch(() => null)
      ? { twine: [path.join(pythonTools, "bin", "python"), "-m", "twine"] }
      : {};
  }

  return Object.freeze({
    accept: baseToolchains.accept,
    androidToolchains: baseToolchains.androidToolchains,
    installAndroid: baseToolchains.installAndroid,
    licence: baseToolchains.licence,
    status,
    toolchainsRoot: baseToolchains.toolchainsRoot,
    registryTools
  });
}

/**
 * The packaging operations releases use, from @local/vibe64-packaging.
 */
function createPublishingPackaging() {
  return Object.freeze({
    androidTemplate: CAPACITOR_SHELL_TEMPLATE,
    buildPackage,
    gatherAndroidSourceFacts,
    gatherAndroidToolchainFacts,
    gatherCredentialFacts,
    generateSideloadKey,
    npmTokenUserconfig,
    pruneResultStore,
    publishTarget,
    vibe64Destination,
    withStageCredentials
  });
}

/**
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {SourceEditorService} dependencies.sourceEditor
 * @param {RuntimeEnv} dependencies.env the process environment: publishing folders, PATH and locale for the tools
 * @param {{ personalRoot: string, toolchainsRoot: string, cacheRoot: string, tempRoot: string } | null} [dependencies.roots]
 * @param {() => string} [dependencies.now]
 * @param {typeof import("@local/vibe64-packaging/server/stages").runPackagingTool} [dependencies.runCommand] what runs
 *   the Python publishing tools' install (by default packaging's own runner, outside every unit: a unit has the
 *   private state they install into hidden)
 */
function createPublishingService({
  logger,
  project,
  sourceEditor,
  env,
  roots = null,
  now = () => new Date().toISOString(),
  runCommand
}) {
  const { personalRoot, toolchainsRoot, cacheRoot, tempRoot } = roots || publishingRoots(env);
  const publishingResult = createPublishingResult(logger);
  if (!path.isAbsolute(tempRoot || "")) throw new TypeError("Publishing needs a temporary folder of its own for its tools.");
  const tempFolder = privateFolderOf(tempRoot);
  const keys = createAgeStore({ directory: path.join(personalRoot, "keys") });
  const pythonTools = path.join(toolchainsRoot, "python-publish");
  const baseToolchains = createToolchainManager({
    personalRoot,
    toolchainsRoot,
    baseEnvironment: env,
    tempFolder,
    now
  });
  const toolchains = createPublishingToolchains({ baseToolchains, pythonTools });
  const packaging = createPublishingPackaging();
  const broker = createCredentialBroker({
    keys,
    packaging,
    baseEnvironment: env,
    tempFolder,
    now
  });
  const lanShare = createLanShare({ logger });
  const repository = createProjectRepository({ readProject: () => project.readCurrentProject(), tempFolder });
  const writer = createSessionReleaseWriter({ project, sourceEditor });
  const projects = new Map();

  function projectRuntime() {
    const context = currentProjectRequestContext();
    const runtimeRoot = String(context?.projectRuntimeRoot || "").trim();
    if (!path.isAbsolute(runtimeRoot)) throw publishingError("Open a project to publish it.", "vibe64_publishing_project_required");
    if (!projects.has(runtimeRoot)) {
      // The project's publishing records (targets with their accounts and registries, the person's confirmations,
      // release history and built artifacts) are the editor's alone, in the project's private folder of its private
      // state, which no session writes (Core's trustedSessionRecords.js).
      const publishingRoot = path.join(trustedProjectRoot(runtimeRoot) || runtimeRoot, "publishing");
      const targets = createTargetsStore({ runtimeRoot: publishingRoot, now });
      const history = createReleaseHistoryStore({ runtimeRoot: publishingRoot, now, logger });
      const verification = createVerificationRunner({
        runtimeRoot: publishingRoot,
        repository,
        baseEnvironment: env,
        now
      });
      const confirmations = createConfirmationService({ runtimeRoot: publishingRoot });
      const orchestrator = createReleaseOrchestrator({
        projectRuntimeRoot: runtimeRoot,
        resultStore: path.join(publishingRoot, "results"),
        cacheDirectory: cacheRoot,
        targets,
        history,
        confirmations,
        keys,
        toolchains,
        repository,
        verification,
        credentials: broker,
        sourceWriter: writer,
        packaging,
        baseEnvironment: env,
        logger,
        now
      });
      projects.set(runtimeRoot, { targets, history, verification, orchestrator });
    }
    return projects.get(runtimeRoot);
  }

  async function defaultSettings({ destination, account }) {
    const accounts = await broker.accounts();
    const chosen = accounts.find((entry) => entry.id === account) || null;
    if (destination === "npm") return { registry: chosen?.address || PUBLISH_ACCOUNT_KINDS.npm.defaultAddress };
    if (destination === "pypi") return pypiSettingsForAddress(chosen?.address || "");
    if (destination === "github-releases") {
      const baseline = await repository.baseline();
      if (!baseline.remote?.githubRepository) {
        throw publishingError("GitHub Releases needs this project's remote on GitHub.", "vibe64_publishing_github_remote_missing");
      }
      return { repository: baseline.remote.githubRepository };
    }
    return {};
  }

  /**
   * What a person may choose for a target beyond its account and channel: npm's access and PyPI's instance, each one of
   * the destination's own values. A target's addresses come from its account (defaultSettings) and its tools from the
   * destination, never from the request: a registry, API address or command a request named was run, or sent the
   * account's token, by whoever publishes it.
   * @param {string} destination
   * @param {Record<string, unknown>} [settings]
   */
  function chosenSettings(destination, settings = {}) {
    const choices = {
      npm: { access: ["public", "restricted"] },
      pypi: { instance: Object.keys(vibe64Destination("pypi").instances || {}) }
    }[destination] || {};
    for (const [name, value] of Object.entries(settings)) {
      if (!Object.hasOwn(choices, name) || !choices[name].includes(value)) {
        throw publishingError(
          `Target setting ${name} is not one you can choose: a target's addresses come from its account.`,
          "vibe64_publishing_target_setting_refused",
          { params: { name } }
        );
      }
    }
    return { ...settings };
  }

  function requireAccountKind(destination, account, accounts) {
    const kind = Object.values(PUBLISH_ACCOUNT_KINDS).find((entry) => entry.destination === destination);
    if (!kind) return null;
    const chosen = accounts.find((entry) => entry.id === account);
    if (!chosen || chosen.kind !== kind.id) {
      throw publishingError(`Choose a ${kind.label} account for this target.`, "vibe64_publishing_target_account_missing", {
        params: { accountKind: kind.label }
      });
    }
    return chosen;
  }

  function restoreFromRecoveryKit(input) {
    return publishingResult(async () => restoreRecoveryKit({
      store: keys,
      bytes: Buffer.from(String(input.data || ""), "base64"),
      passphrase: input.passphrase
    }));
  }

  function readState() {
    return publishingResult(async () => {
      const { orchestrator } = projectRuntime();
      const state = await orchestrator.readState();
      return {
        ...state,
        destinations: PUBLISH_DESTINATION_CATALOG.map((entry) => ({ ...entry, packers: vibe64Destination(entry.id).packers })),
        accountKinds: Object.values(PUBLISH_ACCOUNT_KINDS),
        accounts: await broker.accounts(),
        keys: {
          ...state.keys,
          entries: state.keys.entries.map(({
            id,
            kind,
            label,
            createdAt,
            certificateSha256,
            accountKind,
            address,
            coveredByRecoveryKit
          }) => ({
            id,
            kind,
            label,
            createdAt,
            certificateSha256,
            accountKind,
            address,
            coveredByRecoveryKit
          }))
        },
        share: lanShare.status()
      };
    });
  }

  function suggestRelease() {
    return publishingResult(() => projectRuntime().orchestrator.suggestRelease());
  }

  function prepareRelease(input) {
    return publishingResult(() => projectRuntime().orchestrator.prepareRelease({
      sessionId: input.sessionId,
      versions: input.versions,
      notes: input.notes,
      user: input.vibe64User
    }));
  }

  function addTarget(input) {
    return publishingResult(async () => {
      const { targets, orchestrator } = projectRuntime();
      const state = await orchestrator.readState();
      const entry = state.packaging.packages.find((candidate) => candidate.id === input.package);
      if (!entry) {
        throw publishingError(
          "Packaging does not declare that package. Ask a coding conversation to add it, then Save.",
          "vibe64_publishing_package_missing"
        );
      }
      const destination = vibe64Destination(input.destination);
      if (!destination.packers.includes(entry.packer)) {
        throw publishingError(`${destination.label} cannot publish a ${entry.packer} package.`, "vibe64_publishing_target_packer_unsupported", {
          params: { destination: destination.label, packer: entry.packer }
        });
      }
      const accounts = await broker.accounts();
      requireAccountKind(destination.id, input.account, accounts);
      const chosen = chosenSettings(destination.id, input.settings || {});
      const settings = { ...await defaultSettings({ destination: destination.id, account: input.account }), ...chosen };
      const target = await targets.add({
        destination: destination.id,
        package: entry.id,
        channel: input.channel || null,
        account: input.account || null,
        settings
      });
      return { target };
    });
  }

  function updateTarget(input) {
    return publishingResult(async () => {
      const { targets } = projectRuntime();
      const existing = await targets.get(input.targetId);
      if (!existing) throw publishingError(`There is no target ${input.targetId}.`, "vibe64_publishing_target_missing");
      const changes = {};
      if (input.account !== undefined) {
        requireAccountKind(existing.destination, input.account, await broker.accounts());
        changes.account = input.account;
        Object.assign(changes, {
          settings: {
            ...existing.settings,
            ...await defaultSettings({ destination: existing.destination, account: input.account })
          }
        });
      }
      if (input.channel !== undefined) changes.channel = input.channel || null;
      return { target: await targets.update(existing.id, changes) };
    });
  }

  function removeTarget(input) {
    return publishingResult(() => projectRuntime().targets.remove(input.targetId));
  }

  function plan(input) {
    return publishingResult(async () => ({
      plan: await projectRuntime().orchestrator.plan({
        targetIds: input.targetIds || [],
        acknowledged: input.acknowledged || []
      })
    }));
  }

  function runChecks() {
    return publishingResult(async () => {
      const baseline = await repository.baseline();
      if (!baseline.supported) throw publishingError(baseline.message, "vibe64_publishing_repository_unavailable");
      const { verification } = projectRuntime();
      verification.run({ repositoryRoot: baseline.repositoryRoot, commit: baseline.commit });
      return { checks: await verification.status(baseline.commit) };
    });
  }

  /**
   * The release needs the saved work on the remote; the person pushes it from
   * the Release dialog instead of hunting for the branch menu.
   */
  function pushSavedWork() {
    return publishingResult(async () => {
      const baseline = await repository.baseline();
      if (!baseline.supported) throw publishingError(baseline.message, "vibe64_publishing_repository_unavailable");
      if (!baseline.saved) throw publishingError("Save your changes before pushing them.", "vibe64_publishing_baseline_unsaved");
      const pushed = await repository.pushSaved(baseline);
      return { ...pushed, baseline: await repository.baseline() };
    });
  }

  function dryRun(input) {
    return publishingResult(() => projectRuntime().orchestrator.dryRun({
      planHash: input.planHash,
      targetIds: input.targetIds || [],
      acknowledged: input.acknowledged || []
    }));
  }

  function openConfirmation(input, context) {
    return publishingResult(() => projectRuntime().orchestrator.openConfirmation({
      planHash: input.planHash,
      targetIds: input.targetIds || [],
      acknowledged: input.acknowledged || [],
      actor: confirmingActor({ channel: context.channel, assistant: Boolean(context.colleague), user: input.vibe64User })
    }));
  }

  function confirmRelease(input, context) {
    return publishingResult(() => projectRuntime().orchestrator.confirmRelease({
      planHash: input.planHash,
      token: input.token,
      targetIds: input.targetIds || [],
      acknowledged: input.acknowledged || [],
      actor: confirmingActor({ channel: context.channel, assistant: Boolean(context.colleague), user: input.vibe64User })
    }));
  }

  /** The person's own typed yes to the AI's Publish the packages question (personActs.js), as Publish confirms it. */
  function confirmAnswered(input, context) {
    return publishingResult(() => projectRuntime().orchestrator.confirmAnswered({
      asked: input.asked,
      actor: confirmingActor({
        channel: context.channel,
        assistant: Boolean(context.colleague || context.orchestrator),
        user: input.vibe64User
      })
    }));
  }

  function listHistory(input) {
    return publishingResult(async () => ({
      releases: await projectRuntime().orchestrator.listHistory({ limit: input.limit || 30, kind: input.kind || "" })
    }));
  }

  function readRelease(input) {
    return publishingResult(async () => ({ release: await projectRuntime().orchestrator.readRelease(input.releaseId) }));
  }

  function readLogs(input) {
    return publishingResult(() => projectRuntime().orchestrator.readLogs(input.releaseId));
  }

  function createKeys(input) {
    return publishingResult(async () => ({
      keys: await keys.create({
        passphrase: input.passphrase,
        windowMs: minutes(input.windowMinutes)
      })
    }));
  }

  function unlockKeys(input) {
    return publishingResult(async () => ({
      keys: await keys.unlock({
        passphrase: input.passphrase,
        windowMs: minutes(input.windowMinutes)
      })
    }));
  }

  function lockKeys() {
    return publishingResult(async () => ({ keys: await keys.lock() }));
  }

  function addAccount(input) {
    return publishingResult(async () => ({ account: await broker.addAccount(input) }));
  }

  function removeAccount(input) {
    return publishingResult(() => broker.removeAccount(input.accountId));
  }

  function recoveryKit(input) {
    return publishingResult(async () => {
      const kit = await createRecoveryKit({
        store: keys,
        passphrase: input.passphrase,
        now
      });
      return { fileName: kit.fileName, data: kit.bytes.toString("base64"), record: kit.record };
    });
  }

  function createInstallKey(input) {
    return publishingResult(async () => {
      const { targets, orchestrator } = projectRuntime();
      const target = await targets.get(input.targetId);
      if (target?.destination !== "android-sideload") {
        throw publishingError("Install keys belong to an Install on my phone target.", "vibe64_publishing_install_keys_target_invalid");
      }
      // The key stays in the person's keys when its target is removed, so a target added again finds it there with no
      // fingerprint of its own: it takes the key's, instead of being refused for a key it cannot see.
      const stored = (await keys.status()).entries.find((entry) => entry.id === sideloadKeyEntryId(target));
      if (stored?.certificateSha256) {
        if (target.settings?.certificateSha256 !== stored.certificateSha256) {
          await targets.update(target.id, { settings: { ...target.settings, certificateSha256: stored.certificateSha256 } });
        }
        return { key: { certificateSha256: stored.certificateSha256 } };
      }
      const status = await toolchains.status();
      if (!status.java.ready) {
        throw publishingError("Set up the Android build tools first: the key is made with Java.", "vibe64_publishing_toolchain_missing");
      }
      const state = await orchestrator.readState();
      const entry = state.packaging.packages.find((candidate) => candidate.id === target.package);
      const key = await broker.createSideloadKey({
        target,
        appName: entry?.applicationName || target.package,
        javaHome: status.java.javaHome
      });
      await targets.update(target.id, { settings: { ...target.settings, certificateSha256: key.certificateSha256 } });
      return { key: { certificateSha256: key.certificateSha256, algorithm: key.algorithm } };
    });
  }

  function toolchainLicence() {
    return publishingResult(async () => ({ licence: await toolchains.licence() }));
  }

  function acceptToolchainLicence(input) {
    return publishingResult(async () => ({
      acceptance: await toolchains.accept({
        id: input.id,
        hash: input.hash,
        acceptedBy: input.vibe64User?.username || input.vibe64User?.id || os.userInfo().username
      })
    }));
  }

  function installAndroidToolchain() {
    return publishingResult(async () => ({ install: await toolchains.installAndroid() }));
  }

  /**
   * Installs the Python publishing tools into the toolchains folder, outside every unit, with the python3 project
   * commands get: the host's runtime pack first, then the editor's PATH.
   */
  function installPythonTools() {
    return publishingResult(async () => {
      await mkdir(toolchainsRoot, { recursive: true, mode: 0o700 });
      const searchPath = [...runtimePackBinPaths("python"), env.PATH].filter(Boolean).join(path.delimiter);
      try {
        const tools = { directory: pythonTools, baseEnvironment: { ...env, PATH: searchPath }, tempRoot: await tempFolder() };
        await installTwine(tools, { runCommand });
      } catch (error) {
        const said = String(error?.details?.output || error?.message || "").trim().slice(-600);
        throw publishingError(`Installing the Python publishing tools failed: ${said}`, "vibe64_publishing_toolchain_failed");
      }
      return { python: { ready: true, folder: pythonTools } };
    });
  }

  function shareInstall(input) {
    return publishingResult(async () => ({ share: await lanShare.start(await signedApk(input)) }));
  }

  /** Stops the phone share, or only the share `shareId` names when given. */
  function stopShare(input = {}) {
    return publishingResult(async () => ({ share: await lanShare.stop({ id: input.shareId || "" }) }));
  }

  return Object.freeze({
    keys,
    lanShare,
    readState,
    suggestRelease,
    prepareRelease,
    addTarget,
    updateTarget,
    removeTarget,
    plan,
    runChecks,
    pushSavedWork,
    dryRun,
    openConfirmation,
    confirmRelease,
    confirmAnswered,
    listHistory,
    readRelease,
    readLogs,
    createKeys,
    unlockKeys,
    lockKeys,
    addAccount,
    removeAccount,
    recoveryKit,
    restoreRecoveryKit: restoreFromRecoveryKit,
    createInstallKey,
    toolchainLicence,
    acceptToolchainLicence,
    installAndroidToolchain,
    installPythonTools,
    shareInstall,
    stopShare,
    signedApkDownload
  });

  /**
   * The signed APK of one proven phone target.
   */
  async function signedApk({ releaseId, targetId }) {
    const { history } = projectRuntime();
    const record = await history.read(releaseId);
    const outcome = record.targets?.[targetId];
    if (outcome?.status !== "proven" ||
        !outcome.localFile ||
        record.plan?.targets?.find((target) => target.id === targetId)?.destination !== "android-sideload") {
      throw publishingError("That release has no signed phone app to download.", "vibe64_publishing_download_missing");
    }
    return {
      key: `${releaseId}/${targetId}`,
      file: outcome.localFile,
      fileName: outcome.proof?.fileName || path.basename(outcome.localFile)
    };
  }

  /**
   * The signed APK of one proven phone target, opened for the download route.
   */
  async function signedApkDownload({ releaseId, targetId }) {
    const apk = await signedApk({ releaseId, targetId });
    const details = await stat(apk.file).catch(() => null);
    if (!details?.isFile()) throw publishingError("The signed APK is gone. Release again.", "vibe64_publishing_signed_apk_missing");
    return { fileName: apk.fileName, size: details.size, stream: createReadStream(apk.file) };
  }
}

function minutes(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return Math.round(Number(value) * 60 * 1000);
}

export { createPublishingPackaging, createPublishingService, createPublishingToolchains, publishingRoots };
