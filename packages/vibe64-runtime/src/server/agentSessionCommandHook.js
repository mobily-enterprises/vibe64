// The session's hook for Claude Code and Codex. PreToolUse: every shell command runs through the session's wrapper.
// PostToolUse (`<hook> claude|codex`): every Read and shell command, with what it returned, goes to the session's control,
// which records the reads it proves (Terminals' readCoverage/readCoverageHooks.js); it prints nothing and never fails or
// holds the tool. SessionStart after a compaction (`<hook> claude`): the control's answer becomes the engine's context.
import http from "node:http";
import process from "node:process";

const INPUT_MAX_BYTES = 2 * 1024 * 1024;
const WRAPPER_ENV_NAME = "VIBE64_WRAPPER";
// The session control the agent's environment names (Terminals' agentSessionCommandRun.js SESSION_RENAME_CONTROL_ENV).
const CONTROL_ENV_NAME = "VIBE64_SESSION_RENAME_CONTROL";
const RECORD_TIMEOUT_MS = 20_000;

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > INPUT_MAX_BYTES) {
      throw new Error("Agent shell hook input is too large.");
    }
    chunks.push(chunk);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed
    : {};
}

function hookOutput(toolInput) {
  const { command } = toolInput;
  const quoted = `'${command.replaceAll("'", `'"'"'`)}'`;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: {
        ...toolInput,
        command: `"$${WRAPPER_ENV_NAME}" ${quoted}`
      }
    }
  };
}

function denyOutput(reason = "") {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason || "Vibe64 could not bind this shell command to its session."
    }
  };
}

/**
 * Hands an engine's event to the session's control at `route` and resolves with its JSON answer, or null: any failure
 * is the engine's no concern.
 */
function sendToControl(route, engine, event) {
  let control = null;
  try {
    control = JSON.parse(process.env[CONTROL_ENV_NAME] || "null");
  } catch {
    return Promise.resolve(null);
  }
  if (!["socketPath", "token", "sessionId", "generationId"].every((field) => typeof control?.[field] === "string" && control[field])) {
    return Promise.resolve(null);
  }
  const body = JSON.stringify({ token: control.token, sessionId: control.sessionId, generationId: control.generationId, engine, event });
  return new Promise((resolve) => {
    const request = http.request({
      socketPath: control.socketPath,
      method: "POST",
      path: route,
      timeout: RECORD_TIMEOUT_MS,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => {
        try {
          resolve(response.statusCode === 200 ? JSON.parse(text) : null);
        } catch {
          resolve(null);
        }
      });
      response.on("error", () => resolve(null));
    });
    request.on("error", () => resolve(null));
    request.on("timeout", () => request.destroy());
    request.end(body);
  });
}

const engine = process.argv[2] || "";
if (engine) {
  const event = await readInput().catch(() => null);
  if (event?.hook_event_name === "PostToolUse") await sendToControl("/agent-session-command/read-hook", engine, event);
  // After a compaction: the running routing request's outcome instructions, which the compaction took out of the
  // turn's opening message, come back as context (Terminals' compactionOutcomeInstructions).
  if (event?.hook_event_name === "SessionStart" && event.source === "compact") {
    const additionalContext = (await sendToControl("/agent-session-command/compaction-hook", engine, event))?.additionalContext;
    if (typeof additionalContext === "string" && additionalContext) {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } })}\n`);
    }
  }
  process.exit(0);
}

const input = await readInput();
const command = input?.tool_input?.command;
if (input.hook_event_name === "PreToolUse" && input.tool_name === "Bash") {
  const output = typeof command === "string" && command
    ? hookOutput(input.tool_input)
    : denyOutput("Vibe64 rejected a shell command without valid command text.");
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
