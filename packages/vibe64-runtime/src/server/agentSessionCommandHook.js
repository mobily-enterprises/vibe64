// The session's hook for Claude Code and Codex. PreToolUse: every shell command runs through the session's wrapper.
// PostToolUse (`<hook> claude|codex`): every Read and shell command, with what it returned, goes to the session's control,
// which records the reads it proves (Terminals' readCoverage/readCoverageHooks.js); it prints nothing and never fails or
// holds the tool.
import http from "node:http";
import process from "node:process";

const INPUT_MAX_BYTES = 2 * 1024 * 1024;
const WRAPPER_ENV_NAME = "VIBE64_WRAPPER";
// The helper agent a command comes from, for the repeated-command count alone (Terminals' agentSessionCommandRun.js
// AGENT_ID_ENV and AGENT_ID_PATTERN): Claude Code's hook input names a subagent's agent_id, and nothing else ever.
const AGENT_ID_ENV_NAME = "VIBE64_AGENT_ID";
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
// The session control the agent's environment names (Terminals' agentSessionCommandRun.js SESSION_RENAME_CONTROL_ENV).
const CONTROL_ENV_NAME = "VIBE64_SESSION_RENAME_CONTROL";
const RECORD_TIMEOUT_MS = 20_000;

/** The hook's input object; it throws for input over the limit (read to its end, kept only to the limit) or not a JSON object. */
async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size <= INPUT_MAX_BYTES) chunks.push(chunk);
  }
  if (size > INPUT_MAX_BYTES) throw Object.assign(new Error("Agent shell hook input is too large."), { tooLarge: true });
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Agent shell hook input is not a JSON object.");
  return parsed;
}

function hookOutput(toolInput, agentId) {
  const { command } = toolInput;
  const quoted = `'${command.replaceAll("'", `'"'"'`)}'`;
  // An id of another shape is left out, so the command counts as the Main agent's and nothing unquoted reaches the shell.
  const agent = typeof agentId === "string" && AGENT_ID_PATTERN.test(agentId) ? `${AGENT_ID_ENV_NAME}=${agentId} ` : "";
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: {
        ...toolInput,
        command: `${agent}"$${WRAPPER_ENV_NAME}" ${quoted}`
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

/** Hands a PostToolUse event to the session's control; any failure is the tool's no concern. */
function recordRead(engine, event) {
  let control = null;
  try {
    control = JSON.parse(process.env[CONTROL_ENV_NAME] || "null");
  } catch {
    return Promise.resolve();
  }
  if (!["socketPath", "token", "sessionId", "generationId"].every((field) => typeof control?.[field] === "string" && control[field])) {
    return Promise.resolve();
  }
  const body = JSON.stringify({ token: control.token, sessionId: control.sessionId, generationId: control.generationId, engine, event });
  return new Promise((resolve) => {
    const request = http.request({
      socketPath: control.socketPath,
      method: "POST",
      path: "/agent-session-command/read-hook",
      timeout: RECORD_TIMEOUT_MS,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, (response) => {
      response.resume();
      response.on("end", resolve);
      response.on("error", resolve);
    });
    request.on("error", resolve);
    request.on("timeout", () => request.destroy());
    request.end(body);
  });
}

const engine = process.argv[2] || "";
if (engine) {
  const event = await readInput().catch(() => null);
  if (event?.hook_event_name === "PostToolUse") await recordRead(engine, event);
  process.exit(0);
}

// A hook that fails, or prints nothing, lets the agent run the original command outside the wrapper: input this hook
// cannot read is refused, and so is any that is not a PreToolUse Bash call, the only call both engines register it for.
let unreadable = null;
const input = await readInput().catch((error) => {
  unreadable = error;
  return null;
});
const command = input?.tool_input?.command;
let output;
if (!input) {
  // A command over the size limit is the one failure the agent can fix: say so, so it does not send the same text again.
  output = denyOutput(unreadable?.tooLarge
    ? "Vibe64 could not read this shell command because it is too large, so it did not run it. Put the content in a file and run that."
    : "Vibe64 could not read this shell command, so it did not run it.");
} else if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") {
  output = denyOutput();
} else {
  output = typeof command === "string" && command
    ? hookOutput(input.tool_input, input.agent_id)
    : denyOutput("Vibe64 rejected a shell command without valid command text.");
}
process.stdout.write(`${JSON.stringify(output)}\n`);
