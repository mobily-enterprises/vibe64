import {
  logOperationalEvent,
  sanitizeLogText
} from "@local/vibe64-core/server/logging";
import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { collectSessionPreviewOpenAnswers } from "@local/vibe64-core/server/sessionUiSyncState";
import {
  AGENT_PREVIEW_USAGE
} from "@local/vibe64-execution/server";
import {
  PREVIEW_OPEN_REQUESTED_REASON,
  previewAppPathError
} from "../shared/launchPreviewProtocol.js";
import {
  logsStdout,
  parsePreviewCommandArgs,
  previewInspectionUrl,
  previewStartStdout,
  previewStatusSummary,
  previewSummaryLines,
  statusStdout,
  waitForPreviewReady
} from "./agentPreviewStatusText.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { previewApplicationIdentityLabel } from "@local/vibe64-core/shared/previewIdentity";
import { commandFailure } from "./commandFailure.js";

/** @typedef {import("./types.js").AgentPreviewWorkerRegistry} AgentPreviewWorkerRegistry */
/** @typedef {import("./types.js").OutputTargetTerminalController} OutputTargetTerminalController */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {typeof import("@local/vibe64-core/server/sessionUiSyncState").readSessionUiSyncStateForSession} ReadSessionUiSyncState */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

const PREVIEW_OPEN_USAGE = "Usage: vibe64-helper preview open <path> [--json]";

/**
 * @param {RuntimeLogger} logger
 * @param {object} result
 * @param {object} fields
 */
function logPreviewCommandResult(logger, result = {}, fields = {}) {
  const ok = result.ok !== false && Number(result.exitCode || 0) === 0;
  logOperationalEvent(logger, ok ? "info" : "warn", {
    code: result.code || "",
    command: normalizeText(fields.command),
    component: "vibe64.agent_preview_command",
    cwd: normalizeText(fields.cwd),
    durationMs: Number(fields.durationMs || 0),
    event: "vibe64.agent_preview_command.finished",
    exitCode: Number(result.exitCode ?? (ok ? 0 : 1)),
    ok,
    outputTail: ok ? "" : sanitizeLogText(result.stderr || result.error || "").slice(-1000),
    sessionId: normalizeText(fields.sessionId)
  }, "Vibe64 agent preview command finished.");
}

/**
 * A status read that failed, as the command's result with its error on stderr.
 */
function failedStatusResult(status, fallbackError) {
  return {
    ...status,
    exitCode: 1,
    stderr: `${status.error || fallbackError}\n`
  };
}

/**
 * What `vibe64-helper preview open` prints: how many of the person's Previews
 * moved to the page, as JSON or a line, and when none did, why and what to do.
 * @param {{ errors: string[], moved: number, path: string }} report
 * @param {boolean} json
 */
function previewOpenResult(report, json) {
  const stdout = json ? `${JSON.stringify(report, null, 2)}\n` : "";
  if (report.moved > 0) {
    return {
      exitCode: 0,
      ok: true,
      stdout: stdout || `moved: ${report.moved} open Preview${report.moved === 1 ? "" : "s"} to ${report.path}\n`
    };
  }
  const reason = (report.errors.length
    ? `the person's Preview did not move: ${report.errors.join(" ")}`
    : "nobody has this session's Preview open").replace(/\.+$/u, "");
  return commandFailure(
    `moved: 0 - ${reason}. Give the person the path to type into their Preview address box instead: ${report.path}`,
    "vibe64_agent_preview_open_not_moved",
    { exitCode: 1, stdout }
  );
}

/**
 * The `vibe64-helper preview` command line: status, targets, inspection URL,
 * logs, stop, ensure and restart, opening a page in the person's Preview, the
 * project's managed app identities, and the browser identity a Preview page
 * asks for.
 * @param {object} dependencies
 * @param {AgentPreviewWorkerRegistry} dependencies.workerRegistry
 * @param {OutputTargetTerminalController} dependencies.launchTarget
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {number} [dependencies.previewOpenTimeoutMs] How long an open waits for the first editor's answer.
 * @param {ReadSessionUiSyncState} dependencies.readSessionUiState
 */
function createAgentPreviewCommandLine({
  workerRegistry,
  launchTarget,
  logger,
  project,
  publishSessionChanged,
  previewOpenTimeoutMs,
  readSessionUiState
}) {
  /** The identity `identity` names, as Preview identity selection takes it; a refusal when it names none. */
  function requestedIdentity(sessionId, identity) {
    const requested = normalizeText(identity).toLowerCase();
    if (!normalizeText(sessionId)) {
      return commandFailure(
        "Vibe64 preview command session id is required.",
        "vibe64_agent_preview_command_session_required"
      );
    }
    if (!requested) {
      return commandFailure(
        "Choose default, guest, or a configured managed app identity name.",
        "vibe64_agent_preview_identity_required"
      );
    }
    return requested === "guest" ? { mode: "guest" } : { identityName: requested, mode: "identity" };
  }

  /** A grant for the managed browser's sign-in as `identity` through the Preview. */
  async function authorizeBrowserIdentity(sessionId = "", identity = "") {
    const input = requestedIdentity(sessionId, identity);
    return input.ok === false ? input : launchTarget.selectPreviewIdentity(normalizeText(sessionId), input);
  }

  /**
   * Playwright's signed-in state as `identity` on app server `worker` of the Preview's target (0, the only one, for
   * every other Preview), signed in by the editor itself once the target is ready (previewSignIn.js).
   */
  async function signedInState(sessionId = "", identity = "", worker = 0) {
    const input = requestedIdentity(sessionId, identity);
    return input.ok === false ? input : launchTarget.signedInState(normalizeText(sessionId), { ...input, worker });
  }

  /**
   * Managed app identities belong to the project; the session's bound project
   * and source scope every read and save, never a caller-supplied target.
   */
  async function previewIdentities(sessionId = "", projectSlug = "", args = [], stdin = "") {
    const words = (Array.isArray(args) ? args : []).map(normalizeText).filter(Boolean);
    const subcommand = words[1] || "";
    if (words[0] !== "identities" || words.length > (subcommand === "save" ? 2 : 1) || (subcommand && subcommand !== "save")) {
      return commandFailure(
        "Usage: vibe64-helper preview identities [save < identities.json]",
        "vibe64_agent_preview_identities_usage",
        { exitCode: 64 }
      );
    }
    if (!projectSlug) {
      return commandFailure(
        "Managed app identities are not bound to this session's project. Reconnect the assistant.",
        "vibe64_agent_preview_identities_project_required"
      );
    }
    return project.runInProjectContext(projectSlug, async () => {
      const status = await launchTarget.launchStatus(sessionId);
      if (status?.ok === false) return status;
      const identityTypes = [...new Set((status.outputTargets || []).flatMap((target) => target.identityTypes || []))];
      let result;
      if (subcommand === "save") {
        let value;
        try {
          value = JSON.parse(String(stdin || ""));
        } catch {
          // Invalid JSON is reported with the usage error below.
        }
        // The list itself, or an object whose only field is the list, under the name a read returns it.
        if (value && typeof value === "object" && !Array.isArray(value)) {
          try {
            refuseUnreadFields(value, { operation: "preview identities save", fields: ["identities"], required: ["identities"] });
          } catch (error) {
            return commandFailure(error.message, error.code, { exitCode: 64 });
          }
        }
        const identities = Array.isArray(value) ? value : value?.identities;
        if (!Array.isArray(identities)) {
          return commandFailure(
            "Provide the complete ordered identity list as a JSON array on stdin.",
            "vibe64_agent_preview_identities_input_invalid",
            { exitCode: 64 }
          );
        }
        const undeclared = identities
          .map((identity, index) => ({ name: identity?.name, position: index + 1, type: normalizeText(identity?.type) }))
          .filter((identity) => !identityTypes.includes(identity.type));
        if (undeclared.length) {
          const named = undeclared.slice(0, 5).map((identity) => (
            `${previewApplicationIdentityLabel(identity, { sentenceStart: true })} ${identity.type
              ? `uses the app identifier "${identity.type.slice(0, 60)}", which this project's Stack does not declare`
              : "has no app identifier"}`
          )).join("; ");
          return commandFailure(
            identityTypes.length
              ? `${named}. Identity types must be ones this project's Stack declares in #### Preview identity: ${identityTypes.join(", ")}.`
              : "This project's Stack declares no #### Preview identity types; add the application's Preview identity command first (vibe64-helper spec outputs).",
            "vibe64_agent_preview_identities_type_undeclared"
          );
        }
        result = await project.savePreviewApplicationIdentities({ identities, sessionId });
      } else {
        result = await project.readPreviewApplicationIdentities({ sessionId });
      }
      // A read also shows each entry Preview skips and why, and a file that is not an identity list; a
      // complete replacement must rename or remove them, since a save refuses an invalid entry.
      return result?.ok === false ? result : {
        exitCode: 0,
        ok: true,
        stdout: `${JSON.stringify({
          identities: result.identities,
          identityTypes,
          ...(result.invalidIdentities?.length ? { invalidIdentities: result.invalidIdentities } : {}),
          ...(result.fileProblem ? { fileProblem: result.fileProblem } : {})
        }, null, 2)}\n`
      };
    });
  }

  /**
   * The Preview state the session's editor last synced, in the session's project.
   */
  function previewState(sessionId = "", projectSlug = "") {
    return readSessionUiState({ projectSlug, sessionId })?.preview || null;
  }

  function statusSummary(status = {}, sessionId = "", projectSlug = "") {
    return previewStatusSummary(status, {
      previewState: previewState(sessionId, projectSlug)
    });
  }

  function inspectionUrl(status = {}, sessionId = "", projectSlug = "") {
    return previewInspectionUrl(status, {
      previewState: previewState(sessionId, projectSlug)
    });
  }

  /**
   * Sends the session's open Preview panes to a page of the running app, as
   * their address box would, through the session's editors; reports how many
   * moved. Only a path inside the app is sent.
   */
  async function openPreviewPage(sessionId = "", projectSlug = "", args = [], json = false) {
    const words = (Array.isArray(args) ? args : []).map(normalizeText).filter((word) => word && word !== "--json");
    if (words.length !== 2 || words[0] !== "open") {
      return commandFailure(PREVIEW_OPEN_USAGE, "vibe64_agent_preview_open_usage", { exitCode: 64 });
    }
    const pagePath = words[1];
    const pathError = previewAppPathError(pagePath);
    if (pathError) {
      return commandFailure(`${pathError}\n${PREVIEW_OPEN_USAGE}`, "vibe64_agent_preview_open_path_invalid", { exitCode: 64 });
    }
    const status = await launchTarget.launchStatus(sessionId);
    if (status?.ok === false) return failedStatusResult(status, "Vibe64 preview status failed.");
    if (!inspectionUrl(status, sessionId, projectSlug)) {
      return commandFailure(
        "The Preview is not running, so it cannot show a page; nothing moved. Start it deliberately with vibe64-helper preview ensure --wait if the person wants it running.",
        "vibe64_agent_preview_open_not_running",
        { exitCode: 1 }
      );
    }
    // Without a project nothing can be sent, so "nobody has it open" would be a guess: say what is wrong instead.
    if (!projectSlug) {
      return commandFailure(
        "Vibe64 cannot tell which project this session's Preview belongs to; nothing moved. Reconnect the assistant.",
        "vibe64_agent_preview_open_project_required",
        { exitCode: 1 }
      );
    }
    const answers = await collectSessionPreviewOpenAnswers({
      projectSlug,
      send: (requestId) => publishSessionChanged(sessionId, {
        payload: { previewOpen: { path: pagePath, requestId } },
        projectSlug,
        reason: PREVIEW_OPEN_REQUESTED_REASON
      }),
      sessionId,
      ...(previewOpenTimeoutMs ? { timeoutMs: previewOpenTimeoutMs } : {})
    });
    return previewOpenResult({
      errors: [...new Set(answers.filter((answer) => !answer.moved).map((answer) => answer.error).filter(Boolean))],
      moved: answers.filter((answer) => answer.moved).length,
      path: pagePath
    }, json);
  }

  /**
   * @param {object} input the command as the session's wrapper sent it
   * @param {{ projectSlug?: string }} [options] projectSlug: the project the session's control was prepared in, which the
   *   command acts in (a session's id is unique only in its project); never a project the input names
   */
  async function run(input = {}, options = {}) {
    const startedAtMs = Date.now();
    const parsed = parsePreviewCommandArgs(input.args);
    const sessionId = normalizeText(input.sessionId);
    const baseFields = {
      command: parsed.command,
      cwd: normalizeText(input.cwd),
      sessionId
    };
    const finish = (result = {}) => {
      logPreviewCommandResult(logger, result, {
        ...baseFields,
        durationMs: Date.now() - startedAtMs
      });
      return result;
    };

    if (!sessionId) {
      return finish(commandFailure("Vibe64 preview command session id is required.", "vibe64_agent_preview_command_session_required"));
    }
    const projectSlug = workerRegistry.sessionProjectSlug(sessionId, options.projectSlug);
    if (parsed.error) return finish(commandFailure(parsed.error, parsed.errorCode));
    if (!parsed.command || parsed.command === "help" || parsed.command === "--help" || parsed.command === "-h") {
      return finish({
        exitCode: 0,
        ok: true,
        stdout: AGENT_PREVIEW_USAGE
      });
    }
    if (["status", "targets"].includes(parsed.command)) {
      const status = await launchTarget.launchStatus(sessionId);
      if (status?.ok === false) return finish(failedStatusResult(status, "Vibe64 preview status failed."));
      if (parsed.command === "targets") {
        const targets = (status.outputTargets || []).map((target) => ({
          id: target.id,
          label: target.label,
          default: target.default === true,
          available: target.available !== false,
          presentation: target.presentation?.kind || "",
          disabledReason: target.disabledReason || ""
        }));
        const output = parsed.json
          ? JSON.stringify({ targets }, null, 2)
          : targets.map((target) => {
            const reason = target.disabledReason ? ` — ${target.disabledReason}` : "";
            return `${target.id}: ${target.label} (${target.presentation})${reason}`;
          }).join("\n");
        return finish({
          ok: true,
          exitCode: 0,
          stdout: `${output}\n`
        });
      }
      return finish({
        exitCode: 0,
        ok: true,
        stdout: statusStdout(statusSummary(status, sessionId, projectSlug), {
          json: parsed.json
        })
      });
    }
    if (parsed.command === "inspect-url") {
      const status = await launchTarget.launchStatus(sessionId);
      if (status?.ok === false) return finish(failedStatusResult(status, "Vibe64 preview status failed."));
      const url = inspectionUrl(status, sessionId, projectSlug);
      if (!url) {
        return finish(commandFailure(
          "Managed preview inspection URL is unavailable. Run vibe64-helper preview ensure --wait --json first.",
          "vibe64_agent_preview_command_inspection_url_unavailable",
          {
            exitCode: 1
          }
        ));
      }
      return finish({
        exitCode: 0,
        ok: true,
        stdout: `${url}\n`
      });
    }
    if (parsed.command === "logs") {
      const status = await launchTarget.launchStatus(sessionId);
      if (status?.ok === false) return finish(failedStatusResult(status, "Vibe64 preview logs failed."));
      return finish({
        exitCode: 0,
        ok: true,
        stdout: logsStdout(status, {
          json: parsed.json,
          lines: parsed.lines
        })
      });
    }
    if (parsed.command === "stop") {
      const current = await launchTarget.launchStatus(sessionId);
      if (current?.ok === false) return finish(failedStatusResult(current, "Vibe64 preview stop failed."));
      const stopped = await launchTarget.stopTerminal(sessionId, current.activeTerminal?.id || "");
      if (stopped?.ok === false) return finish(failedStatusResult(stopped, "Vibe64 preview stop failed."));
      const status = await launchTarget.launchStatus(sessionId);
      if (status?.ok === false) return finish(failedStatusResult(status, "Vibe64 preview stop failed."));
      const summary = statusSummary(status, sessionId, projectSlug);
      return finish({
        ok: true,
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(summary, null, 2)}\n`
          : `${previewSummaryLines(summary).join("\n")}\n`
      });
    }
    if (parsed.command === "open") {
      return finish(await openPreviewPage(sessionId, projectSlug, input.args, parsed.json));
    }
    if (parsed.command === "identities") {
      const result = await previewIdentities(sessionId, projectSlug, input.args, input.stdin);
      return finish(result?.ok === false
        ? { ...result, exitCode: result.exitCode || 1, stderr: `${result.error || "Managed app identities failed."}\n` }
        : result);
    }
    if (!["ensure", "restart"].includes(parsed.command)) {
      const unknown = `Unknown Vibe64 preview command: ${parsed.command}`;
      return finish(commandFailure(unknown, "vibe64_agent_preview_command_unknown", {
        exitCode: 2,
        stderr: `${unknown}\n\n${AGENT_PREVIEW_USAGE}`
      }));
    }
    const ensuring = parsed.command === "ensure";

    let started;
    if (ensuring) {
      started = await launchTarget.ensurePreview(sessionId, {
        ...(parsed.targetId ? { outputTargetId: parsed.targetId } : {}),
        requestedBy: "agent-preview-command"
      });
    } else {
      started = await launchTarget.restartPreview(sessionId, { requestedBy: "agent-preview-command" });
    }
    if (started?.ok === false) {
      return finish({
        ...started,
        exitCode: 1,
        stderr: `${started.error || (ensuring ? "Vibe64 managed preview could not start." : "Vibe64 preview restart failed.")}\n`
      });
    }
    // Open editor tabs hear of this start as of one made in the editor, so none keeps showing the run
    // before it, or Stop's "Start preview", and starts again over it.
    await publishSessionChanged(sessionId, {
      projectSlug,
      reason: "output-target-started"
    });
    let status = await launchTarget.launchStatus(sessionId);
    if (parsed.wait) {
      const waited = await waitForPreviewReady(launchTarget, sessionId, {
        terminal: started,
        timeoutMs: parsed.timeoutMs
      });
      status = waited.status || status;
      if (!waited.ok) {
        const timedOut = waited.timeout === true;
        const summary = statusSummary(status || {}, sessionId, projectSlug);
        return finish(commandFailure(
          timedOut
            ? "Timed out waiting for Vibe64 preview to become ready."
            : "Vibe64 preview did not become ready.",
          timedOut ? "vibe64_agent_preview_command_wait_timeout" : "vibe64_agent_preview_command_not_ready",
          {
            exitCode: 1,
            stdout: previewStartStdout({
              ...summary,
              timedOut
            }, {
              command: parsed.command,
              json: parsed.json
            })
          }
        ));
      }
    }
    return finish({
      exitCode: 0,
      ok: true,
      stdout: previewStartStdout({
        ...statusSummary(status || {}, sessionId, projectSlug),
        ...(started?.waitedForPrepare ? { waitedForPrepare: true } : {}),
        ...(started?.prepareCut ? { prepareCut: true } : {})
      }, {
        command: parsed.command,
        json: parsed.json
      })
    });
  }

  return Object.freeze({
    authorizeBrowserIdentity,
    signedInState,
    run
  });
}

export {
  createAgentPreviewCommandLine
};
