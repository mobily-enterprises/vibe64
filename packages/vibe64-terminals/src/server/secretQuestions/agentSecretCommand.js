import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { PRODUCTION_FORM } from "./secretQuestionsService.js";

/** @typedef {import("../types.js").SecretQuestionsService} SecretQuestionsService */

// The request `vibe64-helper secret` sends: the wrapper's arguments and whether anything came on stdin (never what came,
// which may be the very value), beside the session's identity the socket checks.
const REQUEST_CONTRACT = Object.freeze({ operation: "secret", fields: ["args", "stdin"], required: ["args"] });
const LABEL_OPTION = "--label";
const JSON_OPTION = "--json";
// What each `vibe64-helper secret` operation reads: the arguments after its name and its options. Anything else (an
// option, an argument past its own, anything on stdin) is refused, never ignored, and so is a missing argument, each
// naming what the operation takes, through refuseUnreadFields, the one refusal every helper command uses.
const SECRET_OPERATIONS = Object.freeze({
  ask: { arguments: ["<NAME>"], options: [LABEL_OPTION], required: ["<NAME>", LABEL_OPTION] },
  forget: { arguments: ["<NAME>"], options: [], required: ["<NAME>"] },
  list: { arguments: [], options: [JSON_OPTION], required: [] }
});

// The usage `vibe64-helper secret --help` prints, and what each operation is for.
const SECRET_USAGE = [
  'Usage: vibe64-helper secret ask <NAME> --label "<what it is and what you need it for>" | forget <NAME> | list [--json]',
  "ask shows the person a card asking for a private value you need for your own work (a password, token or key that",
  "nobody should paste into the chat). NAME follows Env's name rule: letters, digits and _, not starting with a digit",
  "or VIBE64_. The person types it into a masked field and gives it, or declines; either way you are told in the chat,",
  "with the file that holds a given value, which only this session's own commands can read. Keep working meanwhile.",
  "Use it by path: $(cat <file>) inside a command, or a tool's file option. Never print, echo, log or commit it, and",
  "never copy it into the source. forget deletes the file and the request; ask again for a new value. list shows each",
  "name asked, given or declined, never a value. The files go when the session is archived or renewed.",
  "A value the app reads belongs in its Env instead (the Env panel, or vibe64-helper env set). Production values never",
  "come this way: the person types them into the Production Env form on the Production page."
].join("\n");

/**
 * The command line's operation, arguments, options and stdin as refuseUnreadFields names them: an option by its name
 * (without what follows its =), an argument past the operation's own by its count, never by its text, as it can be a
 * value.
 * @param {string[]} args @param {boolean} stdin
 */
function parseSecretArgs(args, stdin) {
  const [operation = "", ...rest] = args;
  const positionals = [];
  const options = [];
  let label;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === LABEL_OPTION) {
      label = rest[index + 1];
      index += 1;
      options.push(LABEL_OPTION);
    } else if (arg.startsWith(`${LABEL_OPTION}=`)) {
      label = arg.slice(LABEL_OPTION.length + 1);
      options.push(LABEL_OPTION);
    } else if (arg.startsWith("-") && arg !== "-") {
      options.push(arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=` : arg);
    } else {
      positionals.push(arg);
    }
  }
  return { operation, positionals, options, label, stdin };
}

/** Refuses what the operation does not read and an argument it needs that is missing, naming what it takes. */
function refuseUnreadSecretInput({ operation, positionals, options, label, stdin }) {
  const contract = SECRET_OPERATIONS[operation];
  const given = {};
  contract.arguments.forEach((name, index) => {
    if (positionals[index] !== undefined) given[name] = true;
  });
  const extra = positionals.length - contract.arguments.length;
  if (extra > 0) given[`${extra === 1 ? "an argument" : `${extra} arguments`} after ${contract.arguments.at(-1) || operation}`] = true;
  for (const option of options) given[option] = option === LABEL_OPTION ? (label ?? null) : true;
  if (stdin) given.stdin = true;
  refuseUnreadFields(given, {
    operation: `secret ${operation}`,
    fields: [...contract.arguments, ...contract.options],
    required: contract.required
  });
}

/**
 * The session's `vibe64-secret` command (`vibe64-helper secret`): it uses the session control socket and identity, the
 * control environment variable's, else the session control file's, as the plan command does. It sends whether stdin
 * held anything, read for a moment and thrown away, never what it held.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 */
function secretCommandSource(controlEnvironmentName, controlFilePath) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(SECRET_USAGE)};
if (!args.length || ["--help", "-h", "help"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
// No operation reads stdin, so something piped in (perhaps the value itself) is refused rather than lost: whether any
// came is sent, never what came. A terminal, or a pipe that stays open without writing, holds nothing.
function stdinGiven() {
  if (process.stdin.isTTY) return Promise.resolve(false);
  return new Promise((resolve) => {
    let timer;
    const done = (given) => {
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.destroy();
      resolve(given);
    };
    timer = setTimeout(() => done(false), 250);
    process.stdin.once("data", (chunk) => done(chunk.length > 0));
    process.stdin.once("end", () => done(false));
    process.stdin.once("error", () => done(false));
  });
}
try {
  const stdin = await stdinGiven().catch(() => false);
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, stdin, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/secret", timeout: 45000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error("The session control answered something unreadable. Try again in a minute.")); }
      });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("The secret command didn't answer in time. Run vibe64-helper secret list to see what changed.")));
    request.end(body);
  });
  if (result.ok !== true) {
    const usageError = ["vibe64_command_input_unread", "vibe64_command_input_missing", "vibe64_secret_operation_invalid"].includes(result.code);
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The secret command failed."));
    process.exit(usageError ? 2 : 1);
  }
  console.log(args[0] === "list" && args.includes("--json") ? JSON.stringify(result.questions) : result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper secret ask|forget|list` reaches: the AI asks the person for a private value, for
 * the person whose request it works on, forgets one and lists them, in the session's bound project. An operation's
 * unread or missing input is refused before secret questions are asked.
 * @param {object} dependencies
 * @param {() => SecretQuestionsService | null} dependencies.readSecretQuestions secret questions, or null while Vibe64
 *   starts or stops
 * @param {(sessionId: string, operation: (bound: { binding: object, store: object }) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(store: object, sessionId: string, binding: object) => Promise<object | null>} dependencies.requestActor
 */
function createAgentSecretCommand({ readSecretQuestions, runInSessionProject, requestActor }) {
  /**
   * @param {string} sessionId
   * @param {{ args?: string[], stdin?: boolean }} input
   */
  return function manageSecrets(sessionId, input = {}) {
    return runInSessionProject(sessionId, async ({ binding, store }) => {
      refuseUnreadFields(input, REQUEST_CONTRACT);
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const parsed = parseSecretArgs(args, input.stdin === true);
      if (!Object.hasOwn(SECRET_OPERATIONS, parsed.operation)) {
        throw vibe64Error("Use vibe64-helper secret ask, forget or list.", "vibe64_secret_operation_invalid", { status: 400 });
      }
      // `secret ask production <NAME>`, as env names a scope: a Production value is the person's to type, never this.
      if (parsed.operation === "ask" && parsed.positionals.length > 1 && parsed.positionals[0].toLowerCase() === "production") {
        throw vibe64Error(PRODUCTION_FORM, "vibe64_secret_question_production", { status: 400 });
      }
      refuseUnreadSecretInput(parsed);
      const secretQuestions = readSecretQuestions();
      if (!secretQuestions) {
        throw vibe64Error(
          "Secret questions are unavailable while Vibe64 starts or stops. Try again in a minute.",
          "vibe64_secret_questions_unavailable",
          { status: 503 }
        );
      }
      const [name] = parsed.positionals;
      if (parsed.operation === "list") return secretQuestions.list(sessionId);
      const actor = await requestActor(store, sessionId, binding);
      return parsed.operation === "ask"
        ? secretQuestions.ask(sessionId, { name, label: parsed.label, from: "agent", actor })
        : secretQuestions.forget(sessionId, { name, actor });
    });
  };
}

export { SECRET_USAGE, createAgentSecretCommand, secretCommandSource };
