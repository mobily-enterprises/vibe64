// `vibe64-helper reply`: the AI's answer to a message the person sent while it worked, which the chat shows as a
// reply linked to that message (steerReplies.js). It runs over the session control socket, as `coverage` does, so
// Claude Code, Codex and OpenCode use it alike. The command line is parsed on the server, so every refusal names what
// the command takes.
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { usageError } from "./commandUsageError.js";
import { STEER_REPLY_MAX_CHARACTERS, recordSteerReply } from "./steerReplies.js";

const REPLY_USAGE = [
  "Usage: vibe64-helper reply [--to <messageId>] <text>",
  "Answers a message the person sent while you were working. The chat shows your text as an ordinary message linked",
  "to theirs; your other updates stay folded as progress. Vibe64 adds a line to each such message naming its id and",
  "this command: answer it at once, in plain words, then carry on with your work. Without --to the reply answers the",
  "newest message still waiting for one. Text after -- is taken as it is, even when it starts with a dash.",
  `A reply is at most ${STEER_REPLY_MAX_CHARACTERS} characters and each message takes one. A message that was not sent`,
  "while you were working, or already has your reply, is refused: answer it in your message to the person instead."
].join("\n");


/**
 * The command line as `{ to, text }`: the words after the options, joined by spaces.
 * @param {string[]} args
 */
function replyCommandInput(args) {
  let to = "";
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] ?? "");
    if (arg === "--") {
      words.push(...args.slice(index + 1).map(String));
      break;
    }
    if (arg === "--to" || arg.startsWith("--to=")) {
      const value = arg === "--to" ? args[++index] : arg.slice("--to=".length);
      if (value === undefined || !String(value).trim()) throw usageError("--to takes the message's id.", "vibe64_steer_reply_option_value_missing");
      to = String(value).trim();
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1 && !words.length) {
      throw usageError(`reply does not read ${arg.split("=")[0]}.`, "vibe64_steer_reply_option_unknown");
    }
    words.push(arg);
  }
  const text = words.join(" ").trim();
  if (!text) throw usageError("Give the reply's text.", "vibe64_steer_reply_text_required");
  if (text.length > STEER_REPLY_MAX_CHARACTERS) {
    throw usageError(`A reply is at most ${STEER_REPLY_MAX_CHARACTERS} characters; this one has ${text.length}.`, "vibe64_steer_reply_text_too_long");
  }
  return { to, text };
}

/**
 * The session's `vibe64-reply` command (`vibe64-helper reply`), over the session control socket and identity as the
 * coverage command uses them.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 */
function replyCommandSource(controlEnvironmentName, controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(REPLY_USAGE)};
// "help" alone asks for the usage; a reply that merely starts with the word is still a reply.
if (!args.length || ["--help", "-h"].includes(args[0]) || (args.length === 1 && args[0] === "help")) {
  console.log(usage);
  process.exit(0);
}
try {
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/reply", timeout: 30000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("The reply command didn't answer in time.")));
    request.end(body);
  });
  if (result.ok !== true) {
    const usageError = ["option", "text"].some((kind) => String(result.code || "").startsWith(\`vibe64_steer_reply_\${kind}\`));
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The reply command failed."));
    process.exit(usageError ? 2 : 1);
  }
  console.log(result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper reply` reaches: it records the reply in the steered message's turn and shows it
 * to the chat's open views.
 * @param {object} dependencies
 * @param {(sessionId: string, operation: (bound: object) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(store: object, sessionId: string, binding: object) => Promise<{ turnId: string }>} dependencies.requestTurn
 *   the routed request's running turn, which the reply names
 * @param {import("@local/vibe64-core/server/types").PublishSessionChanged} dependencies.publishSessionChanged
 * @param {() => Date} [dependencies.now]
 */
function createAgentReplyCommand({ runInSessionProject, requestTurn, publishSessionChanged, now = () => new Date() }) {
  /** @param {string} sessionId @param {{ args?: string[] }} input */
  return function replyToSteer(sessionId, input = {}) {
    return runInSessionProject(sessionId, async ({ store, binding }) => {
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const { to, text } = replyCommandInput(args);
      const { turnId } = await requestTurn(store, sessionId, binding);
      const recorded = await recordSteerReply(store, sessionId, { to, text, at: now().toISOString(), turnId: turnId || "" });
      await publishSessionChanged(sessionId, {
        reason: "steer-reply-recorded",
        payload: {
          ...(recorded.conversationId ? { conversationId: recorded.conversationId } : {}),
          conversationLogPatch: { type: "upsert-turn", turn: recorded.turn }
        }
      });
      return {
        ok: true,
        messageId: recorded.messageId,
        conversationId: recorded.conversationId,
        text: `Reply recorded for the message ${recorded.messageId}.`
      };
    });
  };
}

export { REPLY_USAGE, createAgentReplyCommand, replyCommandInput, replyCommandSource };
