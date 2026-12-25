import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { RAISES_PER_PERSON, RAISES_PER_SESSION } from "./problemReportService.js";

/** @typedef {import("../types.js").ProblemReportsRaise} ProblemReportsRaise */

// What `vibe64-helper raise-problem` reads.
const RAISE_PROBLEM_FIELDS = Object.freeze({ operation: "raise-problem", fields: ["title", "details"], required: ["title", "details"] });
const UNAVAILABLE = "Raising a problem is unavailable while Vibe64 starts or stops. Try again in a minute.";
// What the details read on stdin hold at most; the service bounds the words themselves.
const STDIN_BYTES = 64 * 1024;

// The usage `vibe64-helper raise-problem --help` prints, and what it is for.
const RAISE_PROBLEM_USAGE = [
  'Usage: vibe64-helper raise-problem "<title>" "<what is wrong, what you tried, what you need>"',
  "       (details - reads them on stdin)",
  "Raise a problem when something you need is outside your reach and you can't fix it yourself (the platform, a",
  "managed service, access you don't have), instead of waiting or guessing. A report of this session (never its chat's",
  "words) goes to whoever hosts this editor, with your title and details, for the person you work for; the host may",
  "turn it into a ticket, and may ask the person for access on a card in the session. You are told its reference and",
  "link: tell the person in your reply, then carry on with whatever you can. You are not told of replies. Every raise",
  `is a new problem: a session raises at most ${RAISES_PER_SESSION} in an hour, and its person ${RAISES_PER_PERSON},`,
  "and the same title and details again within the hour are refused. Where nothing hosts this editor, nothing is sent:",
  "tell the person what is wrong and what you need."
].join("\n");

/**
 * The session's `vibe64-raise-problem` command (`vibe64-helper raise-problem`): it uses the session control socket and
 * identity, the control environment variable's, else the session control file's, as the plan command does.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 */
function raiseProblemCommandSource(controlEnvironmentName, controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(RAISE_PROBLEM_USAGE)};
if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
if (args.length !== 2 || !args[0].trim() || !args[1].trim()) {
  console.error(usage);
  process.exit(2);
}
try {
  const [title] = args;
  let details = args[1];
  if (details === "-") {
    details = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      details += chunk;
      if (Buffer.byteLength(details) > ${STDIN_BYTES}) throw new Error("The details are too large.");
    }
  }
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ title, details, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/raise-problem", timeout: 45000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("Raising the problem didn't answer in time: it may or may not have gone. Tell the person what is wrong and what you need.")));
    request.end(body);
  });
  if (result.ok !== true) throw new Error(result.error || "Raising the problem failed.");
  console.log(result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/** What the AI is told of a raised problem: where it went, its reference and link, and to tell the person. */
function raisedText({ label = "", reference = "", link = "", message = "" }) {
  return [
    `Problem raised${label ? ` (${label})` : ""}: reference ${reference || "none given"}.`,
    ...(link ? [`The person follows it at ${link}`] : []),
    ...(message ? [message] : []),
    "Tell the person in your reply, then carry on."
  ].join("\n");
}

/**
 * The session command `vibe64-helper raise-problem "<title>" "<details>"` reaches: the AI raises a problem for the
 * person whose request it works on, in the session's bound project. An unread or missing field is refused before
 * Report a problem is asked.
 * @param {object} dependencies
 * @param {() => ProblemReportsRaise | null} dependencies.readProblemReports Report a problem, or null while Vibe64 starts or stops
 * @param {(sessionId: string, operation: (bound: { binding: object, store: object }) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(store: object, sessionId: string, binding: object) => Promise<object | null>} dependencies.requestActor
 */
function createAgentRaiseProblemCommand({ readProblemReports, runInSessionProject, requestActor }) {
  /**
   * @param {string} sessionId
   * @param {{ title?: string, details?: string }} input
   */
  return function raiseProblem(sessionId, input = {}) {
    return runInSessionProject(sessionId, async ({ binding, store }) => {
      refuseUnreadFields(input, RAISE_PROBLEM_FIELDS);
      const problems = readProblemReports();
      if (!problems) {
        throw vibe64Error(UNAVAILABLE, "vibe64_problem_raise_unavailable", { status: 503 });
      }
      const actor = await requestActor(store, sessionId, binding);
      const raised = await problems.raise({ sessionId, title: input.title, details: input.details, actor });
      return raised.sent ? { ...raised, text: raisedText(raised) } : raised;
    });
  };
}

export { RAISE_PROBLEM_USAGE, createAgentRaiseProblemCommand, raiseProblemCommandSource, raisedText };
