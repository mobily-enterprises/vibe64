import {
  GENESIS_MACHINE_CITY_PATH,
  GENESIS_PROGRAM_CITY_PATH,
  genesisSymbolRange,
  inspectVibe64ArchitectureInspection,
  inspectVibe64ArchitectureLayout,
  mergeArchitectureObservations,
  refreshGenesisCities
} from "@local/vibe64-genesis/server";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { CAPTURE_OUTPUT_TOO_LARGE } from "@local/vibe64-execution/server/capture";
import { writeManagedGitExcludes } from "@local/vibe64-project/server/projectEnvironmentFiles";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { vibe64RuntimePacks } from "@local/vibe64-terminals/server/vibe64OutputTargets";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { createHeldWork, HELD_ANSWER_MS, HELD_OUTCOME_MS } from "@local/vibe64-core/server/heldWork";
import { pathExists, pathInsideOrEqual, vibe64Error } from "@local/vibe64-core/server/core";
import {
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  vibe64Result
} from "@local/vibe64-core/server/serverResponses";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

import {
  CALL_WEB_PATH,
  readGenesisCity,
  releaseGenesisCities,
  requireGenesisCity,
  validateGenesisCity
} from "./genesisCities.js";
import { releaseCallWeb } from "./usageService.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

// The largest inspection request an inspector receives on standard input.
const ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Genesis writes the call web only where Git ignores it. The session clone's
 * own exclude file ignores it, so no project file changes. When that cannot be
 * written, Genesis reports CALL_WEB_NOT_IGNORED and Usage explains the fix.
 */
async function excludeCallWeb(sourceRoot) {
  try {
    await writeManagedGitExcludes(sourceRoot, [CALL_WEB_PATH], { section: "Genesis call web" });
  } catch {
    // The scan still runs, without calls.
  }
}

function systemResult(operation) {
  return vibe64Result(operation, {
    fallbackCode: "vibe64_system_graph_failed",
    fallbackMessage: "Vibe64 architecture operation failed."
  });
}

function systemError(message, code, details = {}) {
  const error = vibe64Error(message, code);
  error.details = details;
  return error;
}

function cityStatus(record, error = null) {
  if (error) {
    return {
      available: false,
      error: {
        code: String(error.code || "vibe64_invalid_genesis_city"),
        message: String(error.message || error)
      },
      path: error.details?.path || record?.path || "",
      state: "invalid"
    };
  }
  if (!record?.exists) {
    return {
      available: false,
      error: null,
      path: record?.path || "",
      state: "missing"
    };
  }
  return {
    available: true,
    error: null,
    path: record.path,
    schema: record.city.schema,
    schemaVersion: record.city.schemaVersion,
    state: "ready",
    status: record.city.status
  };
}

function combinedStatus(cities) {
  const states = Object.values(cities).map((city) => city.state);
  if (states.includes("invalid")) {
    return "invalid";
  }
  if (states.includes("missing")) {
    return "missing";
  }
  return "ready";
}

function settledCityStatus(result, kind) {
  if (result.status === "fulfilled") {
    return cityStatus(result.value);
  }
  return cityStatus({ kind }, result.reason);
}

function architectureCancelled() {
  return systemError("Architecture analysis was cancelled.", "vibe64_architecture_cancelled");
}

function inspectorRuntime(inspector, runtimeReader) {
  const runtime = runtimeReader(inspector.runtimeRequirements);
  if (!runtime.available) throw systemError(runtime.disabledReason, "vibe64_architecture_runtime_unavailable");
  return runtime;
}

/**
 * The inspector's workdir and each ancestor must be a real project directory.
 */
async function assertInspectorWorkdir(sourceRoot, inspector) {
  const ancestors = inspector.workdir === "."
    ? []
    : inspector.workdir.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"));
  for (const directory of ["", ...ancestors]) {
    const info = await lstat(path.join(sourceRoot, directory)).catch((failure) => {
      if (failure?.code !== "ENOENT" && failure?.code !== "ENOTDIR") throw failure;
      throw systemError(
        `${inspector.title} needs the ${directory} folder in the project, and it is not there. Prepare this project, then retry.`,
        "vibe64_architecture_directory_invalid"
      );
    });
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw systemError("An architecture inspector directory must be a real project directory.", "vibe64_architecture_directory_invalid");
    }
  }
}

/**
 * Prerequisites are explicit consumer facts, not command/language guesses.
 */
async function assertInspectorPrerequisites(sourceRoot, realSourceRoot, inspector, runtimeReader) {
  inspectorRuntime(inspector, runtimeReader);
  await assertInspectorWorkdir(sourceRoot, inspector);
  for (const file of inspector.requiredFiles || []) {
    try {
      const resolved = await realpath(path.join(sourceRoot, file));
      const relative = path.relative(realSourceRoot, resolved);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await stat(resolved)).isFile()) {
        throw new Error("Invalid required file");
      }
    } catch {
      throw systemError(
        `${inspector.title} needs ${file}. Prepare this project's dependencies, then retry.`,
        "vibe64_architecture_prerequisite_missing"
      );
    }
  }
}

/**
 * Each inspector's own cache sits beside the session, outside its source, and is
 * prepared before every run. It is optional input: without it the inspector runs cold.
 */
async function inspectorCacheDirectory(current, realSourceRoot, inspector) {
  const sessionRoot = toText(current.session?.sessionRoot);
  if (!sessionRoot) return "";
  const directory = path.join(path.resolve(sessionRoot), "architecture-cache", inspector.id);
  if (pathInsideOrEqual(realSourceRoot, directory) || pathInsideOrEqual(path.resolve(current.sourceRoot), directory)) return "";
  try {
    await mkdir(directory, { recursive: true, mode: vibe64SharedModes().inheritingDirectory });
    return directory;
  } catch {
    return "";
  }
}

function architectureInspectionRequest(architecture, inspection, cacheDirectory = "") {
  const request = `${JSON.stringify({
    schema: "jskit.architecture-inspection-input.v1",
    files: architecture.files.map(file => ({ path: file.path, hash: file.hash })),
    packages: (architecture.packages || []).map(({ id, name, manifest, declarations, root, opaque, entryPoints }) => ({
      id,
      name,
      manifest,
      declarations,
      root,
      opaque,
      entryPoints: entryPoints.map(({ importPath, file }) => ({ importPath, file }))
    })),
    packageIdentity: architecture.packageIdentity,
    uiDiscovery: architecture.uiDiscovery,
    stackHash: inspection.stackHash,
    ...(cacheDirectory ? { cacheDirectory } : {})
  })}\n`;
  if (Buffer.byteLength(request) > ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES) {
    throw systemError("Architecture inspection inputs exceed the supported bound.", "vibe64_architecture_input_too_large");
  }
  return request;
}

/**
 * Runs one declared inspector and returns its parsed observation document.
 */
async function runArchitectureInspector({ inspector, request, current, signal, progress, runCommand, project, runtimeReader }) {
  if (signal.aborted) throw architectureCancelled();
  const runtime = inspectorRuntime(inspector, runtimeReader);
  await assertInspectorWorkdir(current.sourceRoot, inspector);
  const [command, ...args] = inspector.argv;
  await progress(`Running ${inspector.title}…`);
  const execution = await runCommand({
    actor: "app",
    allowedRoots: [current.sourceRoot],
    command,
    args,
    cwd: path.resolve(current.sourceRoot, inspector.workdir),
    mode: "capture",
    purpose: "source",
    envPolicy: "project",
    env: await project.projectInspectionEnvironment({ sessionId: current.sessionId }),
    project: await project.readCurrentProject(),
    session: current.session,
    runtimes: runtime.runtimes,
    input: request,
    maxBuffer: inspector.maxBuffer,
    timeout: inspector.timeout,
    signal
  });
  if (signal.aborted) throw architectureCancelled();
  const oversized = () => systemError(`${inspector.title} returned oversized output.`, "vibe64_architecture_output_too_large");
  // Its output passed maxBuffer: what came back is only its first part, though the inspector may have exited 0.
  if (execution?.code === CAPTURE_OUTPUT_TOO_LARGE) throw oversized();
  if (!execution?.ok) {
    throw systemError(
      execution?.timedOut
        ? `${inspector.title} timed out.`
        : `${inspector.title} failed${Number.isInteger(execution?.exitCode) ? ` (exit ${execution.exitCode})` : ""}.`,
      "vibe64_architecture_inspector_failed",
      {
        inspectorId: inspector.id,
        commandOutput: String(execution?.stderr || execution?.error || "").slice(-2000)
      }
    );
  }
  if (typeof execution.stdout !== "string" || Buffer.byteLength(execution.stdout) > inspector.maxBuffer) throw oversized();
  try {
    return JSON.parse(execution.stdout);
  } catch {
    throw systemError(
      `${inspector.title} must return one JSON observation document.`,
      "vibe64_architecture_output_invalid"
    );
  }
}

/**
 * readArchitecture's view needs file ownership, public interfaces and source edges.
 */
function fileView(file, sourceMetrics) {
  const metrics = sourceMetrics.get(file.id);
  const lines = metrics?.hash === file.hash && Number.isSafeInteger(metrics.lines) && metrics.lines >= 0 ? metrics.lines : null;
  return {
    id: file.id,
    path: file.path,
    title: file.title,
    language: file.language,
    hash: file.hash,
    lines: file.lines,
    sourceLines: lines,
    analysis: file.analysis,
    subsystemId: file.subsystemId
  };
}

function publicSymbolView(symbol) {
  const { start, end, rangeAvailable } = genesisSymbolRange(symbol);
  return {
    id: symbol.id,
    fileId: symbol.fileId,
    name: symbol.name,
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    visibility: symbol.visibility,
    visibilityScope: symbol.visibilityScope,
    parameters: symbol.parameters,
    returnType: symbol.returnType,
    start,
    end,
    rangeAvailable
  };
}

function relationView(relation) {
  return {
    id: relation.id,
    fromFileId: relation.fromFileId,
    targetFileId: relation.targetFileId,
    targetPackageId: relation.targetPackageId,
    importPath: relation.importPath,
    kind: relation.kind,
    typeOnly: relation.typeOnly,
    specifier: relation.specifier,
    resolution: relation.resolution,
    reason: relation.reason,
    evidence: relation.evidence,
    importedNames: relation.importedNames,
    importedSymbolIds: relation.importedSymbolIds
  };
}

/**
 * @param {object} dependencies
 * @param {typeof readGenesisCity} [dependencies.cityReader]
 * @param {typeof inspectVibe64ArchitectureInspection} [dependencies.inspectorReader]
 * @param {typeof inspectVibe64ArchitectureLayout} [dependencies.layoutReader]
 * @param {typeof runVibe64Command} [dependencies.runCommand]
 * @param {typeof vibe64RuntimePacks} [dependencies.runtimeReader]
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {RuntimeLogger} dependencies.logger
 * @param {typeof refreshGenesisCities} [dependencies.refresher]
 * @param {number} [dependencies.answerMs] how long a refresh request waits for its scan before answering that it is
 *   refreshing (`createHeldWork`), by default two seconds
 * @param {number} [dependencies.outcomeMs] how long a finished scan's status stays readable, by default the held
 *   outcome's fifteen minutes
 */
function createService({
  answerMs = HELD_ANSWER_MS,
  outcomeMs = HELD_OUTCOME_MS,
  cityReader = readGenesisCity,
  inspectorReader = inspectVibe64ArchitectureInspection,
  layoutReader = inspectVibe64ArchitectureLayout,
  runCommand = runVibe64Command,
  runtimeReader = vibe64RuntimePacks,
  project,
  publishSessionChanged,
  logger,
  refresher = refreshGenesisCities
}) {
  const refreshes = new Map();
  // A scan, a configured inspector included, can run longer than the hosted edge lets a request wait (about a
  // minute): its request answers within two seconds, and the refresh status follows the rest.
  const heldScans = createHeldWork({ component: "vibe64.architecture_refresh", logger, answerMs, outcomeMs });

  function refreshSnapshot(pending) {
    if (!pending) return null;
    const progress = pending.progress;
    return { ...progress, elapsedSeconds: Math.floor(((progress.finishedAt || Date.now()) - progress.startedAt) / 1000) };
  }

  async function publishRefresh(context) {
    try {
      await publishSessionChanged(context.sessionId, { reason: "architecture-refresh", session: context.session });
    } catch (error) {
      // A notification failure must not turn a successful scan into a failure.
      // Readers reconcile from the same authoritative status after reconnect.
      logger.warn("Architecture progress notification failed.", { sessionId: context.sessionId, error });
    }
  }

  async function systemContext(sessionId = "") {
    const normalizedSessionId = toText(sessionId);
    if (!normalizedSessionId) {
      throw systemError("Missing Vibe64 session id.", "vibe64_invalid_session_id_missing");
    }
    const runtime = await project.createRuntime({
      sessionId: normalizedSessionId
    });
    const session = await runtime.getSession(normalizedSessionId);
    const sourceRoot = sessionSourcePath(session);
    if (!sourceRoot || !await pathExists(sourceRoot)) {
      throw systemError(
        "Create the active session source before opening Architecture.",
        "vibe64_system_source_unavailable",
        { sessionId: normalizedSessionId }
      );
    }
    return {
      sessionId: normalizedSessionId,
      session,
      runtime,
      sourceRoot
    };
  }

  async function readStatus(input = {}) {
    return systemResult(async () => {
      const context = await systemContext(input.sessionId);
      const [machineResult, programResult] = await Promise.allSettled([
        cityReader(context.sourceRoot, "machine"),
        cityReader(context.sourceRoot, "program")
      ]);
      const cities = {
        machine: settledCityStatus(machineResult, "machine"),
        program: settledCityStatus(programResult, "program")
      };
      return {
        cities,
        ok: true,
        status: combinedStatus(cities)
      };
    });
  }

  async function readArchitecture(input = {}) {
    return systemResult(async () => {
      const context = await systemContext(input.sessionId);
      const record = await cityReader(context.sourceRoot, "machine");
      const machine = requireGenesisCity(record, "machine");
      const native = machine.architecture;
      // Machine City 3 has no buildings: its architecture files carry each indexed file's role and lines.
      const sourceMetrics = new Map((machine.buildings || native?.files || []).filter(file => file.role === "source").map(file => [file.id, file]));
      // Stack supplies application entry identity; the renderer never guesses
      // server/main filenames. Reading declarations executes no inspector.
      let inspection = null;
      let layout = null;
      let layoutDiagnostic = "";
      let entryPointDiagnostic = "";
      if (native) {
        try {
          inspection = await inspectorReader({ projectRoot: context.sourceRoot });
        } catch (error) {
          entryPointDiagnostic = `Entry point declarations need attention: ${error.message}`;
        }
        try {
          layout = await layoutReader({ projectRoot: context.sourceRoot });
        } catch (error) {
          layoutDiagnostic = `Architecture layout needs attention: ${error.message}`;
        }
      }
      const entryPaths = [...new Set((inspection?.inspectors || []).flatMap(inspector => inspector.entryFiles || []))];
      const entryPoints = entryPaths.map(file => {
        const source = native.files.find(candidate => candidate.path === file);
        return {
          file,
          fileId: source?.id || null,
          subsystemId: source?.subsystemId || null,
          resolution: source ? "resolved" : "unresolved"
        };
      });
      const architecture = native ? {
        ...native,
        layout,
        layoutDiagnostic,
        entryPoints,
        entryPointStatus: inspection?.status || "unconfigured",
        entryPointDiagnostic,
        files: native.files.map(file => fileView(file, sourceMetrics)),
        symbols: native.symbols.filter(symbol => symbol.visibility === "public").map(publicSymbolView),
        relations: native.relations.map(relationView)
      } : null;
      return { ok: true, architecture };
    });
  }

  async function readRefreshStatus(input = {}) {
    return systemResult(async () => {
      const context = await systemContext(input.sessionId);
      return { ok: true, refresh: refreshSnapshot(refreshes.get(context.sourceRoot)) };
    });
  }

  async function cancelRefresh(input = {}) {
    return systemResult(async () => {
      const context = await systemContext(input.sessionId);
      const pending = refreshes.get(context.sourceRoot);
      if (pending?.progress.status !== "running") return { ok: true, cancelled: false, completed: pending?.progress.status === "complete" };
      pending.progress = { ...pending.progress, message: "Stopping analysis…", updatedAt: Date.now() };
      pending.controller.abort();
      await publishRefresh(context);
      await pending.done;
      return { ok: true, cancelled: pending.cancelled === true, completed: !pending.cancelled };
    });
  }

  async function refresh(input = {}) {
    return systemResult(async () => {
      const context = await systemContext(input.sessionId);
      const existing = refreshes.get(context.sourceRoot);
      if (existing?.progress.status === "running") return { ok: true, alreadyRunning: true, refresh: refreshSnapshot(existing) };
      const controller = new AbortController();
      let complete;
      const pending = {
        controller,
        cancelled: false,
        progress: {
          id: randomUUID(),
          status: "running",
          startedAt: Date.now(),
          updatedAt: Date.now(),
          message: "Checking analysis prerequisites…"
        },
        done: new Promise(resolve => {
          complete = resolve;
        })
      };
      const progress = async message => {
        pending.progress = { ...pending.progress, message, updatedAt: Date.now() };
        await publishRefresh(context);
      };
      refreshes.set(context.sourceRoot, pending);
      // The scan's stages are logged from its arrival (`session-write`, `prerequisites`, `scanning`, `publishing`).
      const scan = async ({ stage }) => {
        try {
          await publishRefresh(context);
          stage("session-write");
          const exclusive = await runVibe64AgentWriteExclusive(context.runtime, context.sessionId, async () => {
            stage("prerequisites");
            const current = await systemContext(context.sessionId);
            // This scan supersedes the loaded snapshot; do not hold it through the scan.
            releaseGenesisCities(current.sourceRoot);
            releaseCallWeb(current.sourceRoot);
            const inspection = await inspectorReader({ projectRoot: current.sourceRoot });
            if (inspection.status === "blocked") {
              throw systemError(
                "Architecture inspection declarations need attention.",
                "vibe64_architecture_inspection_blocked",
                { diagnostics: inspection.diagnostics }
              );
            }
            const realSourceRoot = await realpath(current.sourceRoot);
            for (const inspector of inspection.inspectors || []) {
              await assertInspectorPrerequisites(current.sourceRoot, realSourceRoot, inspector, runtimeReader);
            }
            stage("scanning");
            await progress("Scanning project source and existing Genesis documents…");
            const observations = inspection.inspectors?.length ? async architecture => {
              const documents = [];
              for (const inspector of inspection.inspectors) {
                const request = architectureInspectionRequest(
                  architecture,
                  inspection,
                  await inspectorCacheDirectory(current, realSourceRoot, inspector)
                );
                documents.push(await runArchitectureInspector({
                  inspector,
                  request,
                  current,
                  signal: controller.signal,
                  progress,
                  runCommand,
                  project,
                  runtimeReader
                }));
              }
              await progress("Validating UI observations…");
              const merged = mergeArchitectureObservations(documents, { files: architecture.files, packages: architecture.packages || [] });
              const finalInspection = await inspectorReader({ projectRoot: current.sourceRoot });
              if (finalInspection.stackHash !== inspection.stackHash) {
                throw systemError(
                  "Stack changed during architecture inspection. Retry after changes settle.",
                  "vibe64_architecture_stack_changed"
                );
              }
              await progress("Updating the browsing index…");
              return merged;
            } : null;
            if (controller.signal.aborted) throw architectureCancelled();
            await excludeCallWeb(current.sourceRoot);
            return refresher({
              projectRoot: current.sourceRoot,
              write: true,
              callWeb: true,
              ...(observations ? { observations } : {}),
              signal: controller.signal
            });
          }, { operation: "architecture-refresh" });
          if (!exclusive.acquired) {
            throw systemError(exclusive.value?.error || "Source work is busy.", exclusive.value?.code || "vibe64_architecture_refresh_busy");
          }
          stage("publishing");
          const result = exclusive.value;
          const machine = validateGenesisCity(result?.machine, "machine");
          const program = validateGenesisCity(result?.program, "program");
          pending.progress = { ...pending.progress, status: "complete", message: "Analysis complete." };
          // Report the new Cities' status like readStatus; views read the
          // documents themselves, so the large native results end here.
          return {
            changedFiles: Array.isArray(result.changedFiles) ? result.changedFiles : [],
            cities: {
              machine: cityStatus({ city: machine, exists: true, path: GENESIS_MACHINE_CITY_PATH }),
              program: cityStatus({ city: program, exists: true, path: GENESIS_PROGRAM_CITY_PATH })
            },
            diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [],
            ok: true,
            status: toText(result.status) || "ready",
            summary: toText(result.summary)
          };
        } catch (error) {
          pending.cancelled = controller.signal.aborted;
          const failure = pending.cancelled ? architectureCancelled() : error;
          pending.progress = {
            ...pending.progress,
            status: pending.cancelled ? "cancelled" : "failed",
            message: String(failure.message),
            code: String(failure.code || "vibe64_system_graph_failed"),
            commandOutput: String(failure.details?.commandOutput || "")
          };
          throw failure;
        } finally {
          pending.progress = { ...pending.progress, finishedAt: Date.now(), updatedAt: Date.now() };
          // Keep only the last small status for this source, never the City results.
          // A returning view can observe completion or failure without replaying work,
          // for as long as the held outcome: kept longer, the editor would hold one for
          // every session it ever scanned.
          pending.controller = null;
          complete();
          setTimeout(() => {
            if (refreshes.get(context.sourceRoot) === pending) refreshes.delete(context.sourceRoot);
          }, outcomeMs).unref();
          await publishRefresh(context);
        }
      };
      const answer = await heldScans.run(pending.progress.id, scan);
      if (answer.settled) return answer.result;
      return { ok: true, refreshing: true, refresh: refreshSnapshot(pending) };
    });
  }

  return Object.freeze({
    readStatus,
    readArchitecture,
    readRefreshStatus,
    cancelRefresh,
    refresh
  });
}

const __testables = Object.freeze({ ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES });

export {
  createService,
  __testables
};
