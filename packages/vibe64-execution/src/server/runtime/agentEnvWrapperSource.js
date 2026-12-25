import { agentControlEnvironmentIdentitySource } from "./agentControlIdentity.js";

// How long an Env command waits for the editor's answer. A Production change reads the project's saved work from
// GitHub before it is made (14 s on a hosted workspace just after its editor restarted, 19 Dec 2026), so a wait of a
// few seconds gave up on changes the editor then made.
const AGENT_ENV_CONTROL_TIMEOUT_MS = 120_000;

/**
 * @param {{ contractVersion?: string, controlFilePath?: string, timeoutMs?: number }} [options] controlFilePath: the
 * session's Env control file (agentControlIdentity.js); timeoutMs: how long a command waits for the editor's answer
 */
function agentEnvWrapperSource({
  contractVersion = "1",
  controlFilePath = "",
  timeoutMs = AGENT_ENV_CONTROL_TIMEOUT_MS
} = {}) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const commandName = path.basename(process.argv[1] || "");
const contractVersion = ${JSON.stringify(String(contractVersion || "1"))};
${agentControlEnvironmentIdentitySource({ controlFilePath, envPrefix: "VIBE64_AGENT_ENV_COMMAND" })}const { generationId, sessionId, socketPath, token } = controlIdentity;
const activeContractVersion = String(controlIdentity.contractVersion || "").trim();

function fail(message, code = 1) {
  process.stderr.write(String(message || "Vibe64 Env command failed.") + "\\n");
  process.exit(code);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function requestSocket(body) {
  const requestBody = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: "/agent-env-command/run",
      socketPath,
      timeout: ${Number(timeoutMs)}
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.once("end", () => resolve(text));
    });
    request.once("error", reject);
    request.once("timeout", () => {
      const error = new Error("Managed Env control timed out.");
      error.code = "ETIMEDOUT";
      request.destroy(error);
    });
    request.end(requestBody);
  });
}

function parsedResponse(responseText = "") {
  try {
    return JSON.parse(responseText || "{}");
  } catch {
    return null;
  }
}

function writePayload(payload = {}) {
  if (payload.stdout) {
    process.stdout.write(String(payload.stdout));
    if (!String(payload.stdout).endsWith("\\n")) {
      process.stdout.write("\\n");
    }
  }
  if (payload.stderr) {
    const stderr = String(payload.stderr);
    const prefix = payload.code === "vibe64_agent_control_unavailable" &&
      !stderr.includes("vibe64_agent_control_unavailable")
      ? "vibe64_agent_control_unavailable: "
      : "";
    process.stderr.write(prefix + stderr);
    if (!stderr.endsWith("\\n")) {
      process.stderr.write("\\n");
    }
  } else if (payload.ok === false && payload.error) {
    const prefix = payload.code === "vibe64_agent_control_unavailable"
      ? "vibe64_agent_control_unavailable: "
      : "";
    process.stderr.write(prefix + String(payload.error) + "\\n");
  }
}

if (commandName !== "vibe64-env") {
  fail("Vibe64 Env command wrapper was invoked with an unsupported command.");
}
if (!socketPath || !sessionId || !token || !generationId) {
  fail("vibe64_agent_control_unavailable: Managed Env control identity is unavailable. Reconnect the assistant.");
}
if (activeContractVersion !== contractVersion) {
  fail("Vibe64 Env command contract does not match this session.");
}

const args = process.argv.slice(2);
// The editor reads the command in any case (SET is set), so its value is read from stdin for every spelling.
const command = String(args.find((arg) => !String(arg || "").startsWith("-")) || "").toLowerCase();
const scope = args.filter((arg) => !String(arg || "").startsWith("-"))[1] || "";
const stdin = command === "set" ? await readStdin() : "";
const response = await requestSocket({
  args,
  generationId,
  sessionId,
  stdin,
  token
}).catch((error) => {
  // The editor took the command but gave no answer in time: it may still have made its change.
  if (String(error?.code || "") === "ETIMEDOUT") {
    fail("vibe64_agent_control_timeout: Vibe64 gave no answer to this Env command within ${Math.ceil(Number(timeoutMs) / 1000)} s, so its " +
      "outcome is unknown: a change may have been made. Run vibe64-helper env status" + (scope ? " " + scope : "") +
      " to see before trying again.");
  }
  if (["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(String(error?.code || ""))) {
    fail("vibe64_agent_control_unavailable: Managed Env control is unavailable. Reconnect the assistant.");
  }
  fail(error?.message || error);
});
const payload = parsedResponse(response);
if (!payload || typeof payload !== "object") {
  // A plain-text or HTML answer (a route mismatch after a restart or version skew): the change may or may not have been made.
  fail("vibe64_agent_control_unavailable: Vibe64 answered this Env command in a form this helper cannot read, so its " +
    "outcome is unknown: a change may have been made. Run vibe64-helper env status" + (scope ? " " + scope : "") +
    " to see, then reconnect the assistant if this keeps happening.");
}
writePayload(payload);
process.exit(Number.isInteger(payload.exitCode) ? payload.exitCode : (payload.ok === false ? 1 : 0));
`;
}

export {
  AGENT_ENV_CONTROL_TIMEOUT_MS,
  agentEnvWrapperSource
};
