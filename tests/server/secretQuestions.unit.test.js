import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { flushSessionTimeline } from "@local/vibe64-core/server/sessionTimeline";
import { readSessionTimeline } from "@local/vibe64-core/server/sessionTimelineCli";
import { prepareSessionTempFolder, removeSessionTempFolder, sessionSecretsPath } from "@local/vibe64-runtime/server/sessionTempFolder";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import {
  SECRET_QUESTIONS_METADATA,
  SECRET_QUESTION_LIMITS,
  pendingSecretQuestions,
  readSecretQuestions
} from "@local/vibe64-terminals/shared/secretQuestions";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { createAgentSessionCommandService, prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { MAIN_CHAT_NOTE_METADATA_KEY, createMainChatNote } from "../../packages/vibe64-terminals/src/server/mainChatNote.js";
import { createProblemReportSessionReader } from "../../packages/vibe64-terminals/src/server/problemReport/problemReportSession.js";
import { createSecretQuestionsActions } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsActions.js";
import { createSecretQuestionsService } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsService.js";
import { registerSecretQuestionsRoutes } from "../../packages/vibe64-terminals/src/server/secretQuestions/registerSecretQuestionsRoutes.js";
import { linuxAclToolsPresent } from "./linuxAclTestHelpers.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";

// Secret questions end to end on real session records: the session's AI asks for a private value through the real
// vibe64-helper, the person gives it (or declines) on the session's routes as the signed-in person, the value goes to
// a 0600 file in the session's 0700 folder of the sessions' secrets folder and nowhere else, and the AI is told only its
// name and file. The owner asked for it back on 30 Nov 2026: the private workflow input it replaces was deleted by accident.

const execFileAsync = promisify(execFile);
const SESSION = "2026-11-30_10-00-00";
const OTHER = "2026-11-30_10-05-00";
const SLUG = "shop";
const ADA = Object.freeze({ uid: 7, username: "ada", role: "member" });
const ASKED_AT = "2026-11-30T10:00:00.000Z";
// A value no file, record or log holds by chance.
const SENTINEL = "s3ntinel-6c1f0e9b-never-anywhere-else";

// The editor's TMPDIR, which holds the sessions' temporary folders: a short folder of its own under /tmp, as every test
// holding a socket keeps it (agentSessionCommand.unit.test.js). One below the fixture's root would leave the sessions'
// sockets no room under a long TMPDIR, such as a Vibe64 session's own, and be refused
// (vibe64_session_temp_folder_too_long).
async function shortEditorTemp(t) {
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-sq-"));
  t.after(() => rm(editorTemp, { force: true, recursive: true }));
  return editorTemp;
}

async function fixture(t, { noteMainChat } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-secret-"));
  const runtimeRoot = path.join(root, "runtime");
  const sourceOf = (id) => path.join(root, "sessions", "active", id, "source");
  // What a test opens on these sessions (sessionHelper's command service) closes before their folders are removed
  // (node:test runs after hooks in the order they were added, this one first).
  const closers = [];
  t.after(async () => {
    try {
      for (const close of closers) await close();
    } finally {
      for (const id of [SESSION, OTHER]) await removeSessionTempFolder(sourceOf(id));
      await rm(root, { recursive: true, force: true });
      // The sessions' secrets folder beside the sessions' temporary folders, once this file's sessions' folders are gone.
      await rmdir(path.dirname(sessionSecretsPath(sourceOf(SESSION)))).catch((error) => {
        if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
      });
    }
  });
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: runtimeRoot });
  for (const id of [SESSION, OTHER]) {
    await mkdir(sourceOf(id), { recursive: true });
    await store.createSession({ sessionId: id, runtimeKind: "genesis", metadata: {
      source_kind: "session_clone", source_path: sourceOf(id), source_path_authority: "managed_session_source"
    } });
  }
  const events = [];
  const notes = [];
  const secretQuestions = createSecretQuestionsService({
    project: { createRuntimeWithoutSource: async () => ({ store }) },
    now: () => Date.parse(ASKED_AT),
    publishSessionChanged: async (...args) => { events.push(args); },
    // As the main chat's note answers when no turn runs: it waits for the next message.
    noteMainChat: noteMainChat ?? (async (...args) => { notes.push(args); return { delivered: false, waiting: true }; })
  });
  const inProject = (operation) => runWithProjectRequestContext({ slug: SLUG, projectRuntimeRoot: runtimeRoot }, operation);
  return {
    closers, root, runtimeRoot, store, sourceOf, events, notes, secretQuestions, inProject,
    questions: async (id = SESSION) => readSecretQuestions(await store.readMetadataValue(id, SECRET_QUESTIONS_METADATA)),
    fileOf: (name, id = SESSION) => path.join(sessionSecretsPath(sourceOf(id)), name)
  };
}

/** Runs the session's own vibe64-helper, as its AI does, with `input` on stdin. */
function helper(wrapperHostDir, env, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(wrapperHostDir, "vibe64-helper"), args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** The session's AI's vibe64-helper, bound to SESSION, working on Ada's request. */
async function sessionHelper(f) {
  await f.store.writeMetadataValue(SESSION, "assistant_routing_request", JSON.stringify({ submittedBy: ADA, status: "working", turnId: "turn-1" }));
  const wrapperHostDir = path.join(f.root, "wrappers");
  const commands = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: SLUG, projectRoot: f.root }),
      createSessionStore: async () => f.store,
      runInProjectContext: async (slug, operation) => runWithProjectRequestContext({ slug, projectRuntimeRoot: f.runtimeRoot }, operation)
    },
    publishSessionChanged: async () => null,
    readProblemReports: () => null,
    readSecretQuestions: () => f.secretQuestions
  });
  f.closers.push(() => commands.closeAllForSession(SESSION));
  const prepared = await f.inProject(() => prepareAgentSessionCommand({ commandService: commands, sessionId: SESSION, wrapperHostDir }));
  await prepareAgentHelperCommand({ env: process.env, wrapperHostDir });
  const env = { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL };
  return { commands, env, run: (args, input) => helper(wrapperHostDir, env, args, input) };
}

/** The session's routes, as the signed-in Ada, over the real action catalogue; `logs` collects every log line. */
async function sessionRoutes(t, f, logs = []) {
  const projectsRoot = path.join(f.root, "projects");
  await mkdir(path.join(projectsRoot, SLUG), { recursive: true });
  const projectContext = {
    projectsRoot,
    currentPracticeProjectScope: () => null,
    readWorkspaceProject: async ({ slug }) => ({ project: { path: path.join(projectsRoot, slug), projectRuntimeRoot: f.runtimeRoot }, projectsRoot })
  };
  const record = (level) => (...args) => { logs.push(`${level} ${JSON.stringify(args)}`); };
  const logger = { trace: record("trace"), debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"),
    fatal: record("fatal"), child() { return logger; } };
  const actions = createActionCatalogue({ logger, policy: createVibe64ActionPolicy({ localhostCheckBypassed: true }) });
  const definitions = createSecretQuestionsActions({ secretQuestions: f.secretQuestions });
  actions.register({ contributorId: "secret-questions", domain: "vibe64-secret-questions", actions: definitions });
  registerVibe64ActionContext(actions, { projectContext, resolveUser: async ({ request }) => request?.vibe64User || null, authorizeProject: async () => {} });
  const app = testRouteApp();
  registerSecretQuestionsRoutes(app.http, { localhostCheckBypassed: true, projectContext });
  const server = Fastify({ logger: { level: "trace", stream: { write: (line) => { logs.push(line); } } } });
  t.after(() => server.close());
  server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
    return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
  });
  server.addHook("preHandler", async (request) => { request.vibe64User = ADA; });
  server.setErrorHandler((error, _request, reply) => reply.code(error.statusCode || error.status || 500).send({ code: error.code, message: error.message }));
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler });
  const url = (name, id = SESSION) => `/api/app/${SLUG}/vibe64/sessions/${id}/secrets/${name}`;
  return {
    actions,
    definitions,
    give: (name, value, { id, payload } = {}) => server.inject({ method: "POST", url: url(name, id), payload: payload ?? { value } }),
    decline: (name, id) => server.inject({ method: "POST", url: `${url(name, id)}/decline` })
  };
}

const ask = (f, name, label = `The ${name} the tests need.`, id = SESSION) => f.inProject(() => f.secretQuestions.ask(id, { name, label, from: "agent", actor: ADA }));

test("the session's AI asks with vibe64-helper secret ask, lists names and states but never a value, and forgets a value", async (t) => {
  const f = await fixture(t);
  const ai = await sessionHelper(f);

  const asked = await ai.run(["secret", "ask", "STRIPE_TEST_KEY", "--label", "Stripe's test secret key, to run the payment tests"]);
  assert.equal(asked.code, 0, asked.stderr);
  assert.match(asked.stdout, /^The person now sees a card asking for STRIPE_TEST_KEY\. When they give it you are told the file that holds it/u);
  assert.match(asked.stdout, /Production values never come through a session/u);
  assert.deepEqual(await f.questions(), [{ name: "STRIPE_TEST_KEY", label: "Stripe's test secret key, to run the payment tests",
    state: "asked", askedAt: ASKED_AT, askedBy: "agent", answeredAt: "", answeredBy: "" }]);
  // The session list carries it, and each change refreshes the list.
  const summary = (await f.store.listSessionSummaries()).find((entry) => entry.sessionId === SESSION);
  assert.deepEqual(pendingSecretQuestions(readSecretQuestions(summary.metadata)).map(({ name }) => name), ["STRIPE_TEST_KEY"]);
  assert.deepEqual(f.events.map(([id, change]) => [id, change.reason, change.payload.clientRefresh.includeList]),
    [[SESSION, "secret-questions-changed", true]]);
  assert.deepEqual(await f.questions(OTHER), [], "another session asked for nothing");

  // Asking again for a name still waiting changes its label; it is never asked twice.
  assert.equal((await ai.run(["secret", "ask", "STRIPE_TEST_KEY", "--label=Stripe's test key (sk_test_...)"])).code, 0);
  assert.deepEqual((await f.questions()).map(({ name, label }) => [name, label]), [["STRIPE_TEST_KEY", "Stripe's test key (sk_test_...)"]]);

  await f.inProject(() => f.secretQuestions.give(SESSION, { name: "STRIPE_TEST_KEY", value: SENTINEL, actor: ADA }));
  const file = f.fileOf("STRIPE_TEST_KEY");
  const listed = await ai.run(["secret", "list"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout.trim(), `STRIPE_TEST_KEY: given, in ${file}`);
  const json = await ai.run(["secret", "list", "--json"]);
  assert.deepEqual(JSON.parse(json.stdout), await f.questions());
  for (const output of [asked, listed, json]) assert.equal(`${output.stdout}${output.stderr}`.includes(SENTINEL), false);

  // A given value is forgotten before it's asked again.
  const again = await ai.run(["secret", "ask", "STRIPE_TEST_KEY", "--label", "Again"]);
  assert.equal(again.code, 1);
  assert.equal(again.stderr.trim(), `STRIPE_TEST_KEY is already given, in ${file}. For a new value, run vibe64-helper secret forget STRIPE_TEST_KEY first, then ask again.`);

  const forgotten = await ai.run(["secret", "forget", "STRIPE_TEST_KEY"]);
  assert.equal(forgotten.code, 0, forgotten.stderr);
  assert.equal(forgotten.stdout.trim(), "STRIPE_TEST_KEY is forgotten: its file and its request are gone.");
  await assert.rejects(lstat(file), { code: "ENOENT" });
  assert.equal(await f.store.readMetadataValue(SESSION, SECRET_QUESTIONS_METADATA), "");
  assert.equal((await ai.run(["secret", "list"])).stdout.trim(), "This session has asked for no private values.");
  const unknown = await ai.run(["secret", "forget", "STRIPE_TEST_KEY"]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stderr.trim(), "This session never asked for STRIPE_TEST_KEY: vibe64-helper secret list shows the names it asked.");
});

test("vibe64-helper secret refuses each option, argument and stdin an operation doesn't read, a missing one, and a Production value, and changes nothing", async (t) => {
  const f = await fixture(t);
  const ai = await sessionHelper(f);
  const usage = /\n\nUsage: vibe64-helper secret ask <NAME> --label/u;
  const refusals = [
    [["secret", "ask", "API_TOKEN"], "secret ask needs --label: nothing changed. It takes <NAME>, --label."],
    [["secret", "ask", "API_TOKEN", "--label"], "secret ask needs --label: nothing changed. It takes <NAME>, --label."],
    [["secret", "ask", "--label", "A token"], "secret ask needs <NAME>: nothing changed. It takes <NAME>, --label."],
    [["secret", "ask", "API_TOKEN", "--label", "A token", "hunter2"],
      "secret ask does not read an argument after <NAME>: nothing changed. It takes <NAME>, --label."],
    // An option's value is never repeated: it may be the value itself.
    [["secret", "ask", "API_TOKEN", "--label", "A token", "--value=hunter2"],
      "secret ask does not read --value=: nothing changed. It takes <NAME>, --label."],
    [["secret", "ask", "API_TOKEN", "--label", "A token"], "secret ask does not read stdin: nothing changed. It takes <NAME>, --label.", "hunter2\n"],
    [["secret", "forget", "API_TOKEN", "--force"], "secret forget does not read --force: nothing changed. It takes <NAME>."],
    [["secret", "forget"], "secret forget needs <NAME>: nothing changed. It takes <NAME>."],
    [["secret", "list", "hunter2", "hunter3"], "secret list does not read 2 arguments after list: nothing changed. It takes --json."],
    [["secret", "list"], "secret list does not read stdin: nothing changed. It takes --json.", "hunter2"],
    [["secret", "shout", "API_TOKEN"], "Use vibe64-helper secret ask, forget or list."]
  ];
  for (const [args, message, input] of refusals) {
    const refused = await ai.run(args, input);
    assert.equal(refused.code, 2, `${args.join(" ")}: ${refused.stderr}`);
    assert.equal(refused.stderr.split("\n\n")[0], message, args.join(" "));
    assert.match(refused.stderr, usage);
    assert.equal(refused.stderr.includes("hunter"), false, "a refused value is never repeated");
  }
  const failures = [
    [["secret", "ask", "production", "STRIPE_LIVE_KEY", "--label", "The live key"],
      "Production values never come through a session: name the value, and the person types it into the Production Env form on the Production page."],
    [["secret", "ask", "VIBE64_TOKEN", "--label", "A token"], "VIBE64_TOKEN starts with VIBE64_, which Vibe64 keeps for its own values: name it another way."],
    [["secret", "ask", "1PASSWORD", "--label", "A token"], /^A secret's name is named as Env names a value/u],
    [["secret", "ask", "../../etc/passwd", "--label", "A token"], /^A secret's name is named as Env names a value/u],
    [["secret", "ask", "API_TOKEN", "--label", "   "], "Give a label saying what the value is and what you need it for: the person reads it on the card."],
    [["secret", "ask", "API_TOKEN", "--label", "x".repeat(SECRET_QUESTION_LIMITS.labelCharacters + 1)], "Keep the label to 200 characters: it has 201."]
  ];
  for (const [args, message] of failures) {
    const refused = await ai.run(args);
    assert.equal(refused.code, 1, `${args.join(" ")}: ${refused.stderr}`);
    if (typeof message === "string") assert.equal(refused.stderr.trim(), message);
    else assert.match(refused.stderr, message);
  }
  assert.deepEqual(await f.questions(), [], "nothing was asked");
  // Help needs no session state.
  const help = await ai.run(["secret", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: vibe64-helper secret ask <NAME>/u);
  assert.match(help.stdout, /never print,\necho, log or commit it|Never print, echo, log or commit it/u);

  // Session A's command speaks for session A alone: its identity naming session B is refused at the socket.
  const control = JSON.parse(ai.env.VIBE64_SESSION_RENAME_CONTROL);
  const forged = await helper(path.join(f.root, "wrappers"), { ...ai.env, VIBE64_SESSION_RENAME_CONTROL: JSON.stringify({ ...control, sessionId: OTHER }) },
    ["secret", "ask", "API_TOKEN", "--label", "A token"]);
  assert.equal(forged.code, 1);
  assert.deepEqual(await f.questions(OTHER), []);
  assert.deepEqual(await f.questions(), []);
});

test("the person gives and declines on the session's routes as the signed-in person; the AI is told only the name and the file", async (t) => {
  const f = await fixture(t);
  const routes = await sessionRoutes(t, f);
  await ask(f, "STRIPE_TEST_KEY");
  await ask(f, "GITHUB_TOKEN");

  // The answer is the signed-in person's, whoever the body names.
  const given = await routes.give("STRIPE_TEST_KEY", undefined, { payload: { value: SENTINEL, vibe64User: { username: "mallory" } } });
  assert.equal(given.statusCode, 200, given.body);
  assert.equal(given.body.includes(SENTINEL), false);
  const file = f.fileOf("STRIPE_TEST_KEY");
  assert.equal(await readFile(file, "utf8"), SENTINEL);
  assert.equal(pathInsideOrEqual(f.sourceOf(SESSION), file), false, "the value is outside the source, which Save commits");
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal((await lstat(path.dirname(file))).mode & 0o7777, 0o700);
  assert.deepEqual(await readdir(path.dirname(file)), ["STRIPE_TEST_KEY"], "no temporary file is left beside it");
  const stripe = (await f.questions()).find(({ name }) => name === "STRIPE_TEST_KEY");
  assert.deepEqual(stripe, { name: "STRIPE_TEST_KEY", label: "The STRIPE_TEST_KEY the tests need.", state: "given",
    askedAt: ASKED_AT, askedBy: "agent", answeredAt: ASKED_AT, answeredBy: "ada" });
  assert.equal(f.notes.length, 1);
  const [noteSession, note, noteOptions] = f.notes[0];
  assert.equal(noteSession, SESSION);
  assert.deepEqual(note, { nextTurn: true, message: `The person gave the private value STRIPE_TEST_KEY. It is in the file ${file}. `
    + `Use it by path (for example \`$(cat ${file})\` inside a command, or a tool's file option); never print, echo, log or commit it.` });
  assert.deepEqual(noteOptions, { vibe64User: ADA });

  const declined = await routes.decline("GITHUB_TOKEN");
  assert.equal(declined.statusCode, 200, declined.body);
  assert.equal((await f.questions()).find(({ name }) => name === "GITHUB_TOKEN").state, "declined");
  assert.equal(f.notes[1][1].message, "The person declined to give the private value GITHUB_TOKEN. Don't ask for it again unless they say so: "
    + "carry on without it, or tell them what it blocks.");
  await assert.rejects(lstat(f.fileOf("GITHUB_TOKEN")), { code: "ENOENT" });
  // A declined value may be asked again.
  await ask(f, "GITHUB_TOKEN", "A token with repo scope, to open the pull request");
  assert.equal((await f.questions()).find(({ name }) => name === "GITHUB_TOKEN").state, "asked");

  // Refused, changing nothing: a name this session isn't waiting for (given, or never asked), another session's
  // question, an empty or oversize value, a name outside Env's rule, a session that doesn't exist or is closed.
  const before = await f.questions();
  const refusals = [
    [() => routes.give("STRIPE_TEST_KEY", "another"), 404, "vibe64_secret_question_not_asked"],
    [() => routes.give("NEVER_ASKED", "x"), 404, "vibe64_secret_question_not_asked"],
    [() => routes.decline("NEVER_ASKED"), 404, "vibe64_secret_question_not_asked"],
    [() => routes.give("GITHUB_TOKEN", "x", { id: OTHER }), 404, "vibe64_secret_question_not_asked"],
    [() => routes.give("GITHUB_TOKEN", ""), 400, "vibe64_secret_question_value_required"],
    [() => routes.give("GITHUB_TOKEN", " \t "), 400, "vibe64_secret_question_value_required"],
    [() => routes.give("GITHUB_TOKEN", "x".repeat(SECRET_QUESTION_LIMITS.valueBytes + 1)), 400, "vibe64_secret_question_value_too_long"],
    // Counted in bytes, not characters.
    [() => routes.give("GITHUB_TOKEN", "é".repeat(SECRET_QUESTION_LIMITS.valueBytes / 2 + 1)), 400, "vibe64_secret_question_value_too_long"],
    [() => routes.give("1BAD", "x"), 400, "vibe64_secret_question_name_invalid"],
    [() => routes.give("GITHUB_TOKEN", "x", { id: "2026-01-01_00-00-00" }), 404, "vibe64_session_not_found"]
  ];
  for (const [send, status, code] of refusals) {
    const refused = await send();
    assert.equal(JSON.parse(refused.body).code, code, refused.body);
    assert.equal(refused.statusCode, status, refused.body);
    assert.equal(refused.body.includes("xxxx") || refused.body.includes("éé"), false, "a refusal never repeats the value");
  }
  assert.deepEqual(await f.questions(), before);
  assert.deepEqual(await f.questions(OTHER), []);
  await assert.rejects(lstat(f.fileOf("GITHUB_TOKEN")), { code: "ENOENT" });
  await assert.rejects(lstat(f.fileOf("GITHUB_TOKEN", OTHER)), { code: "ENOENT" });
  assert.equal(await readFile(file, "utf8"), SENTINEL, "a refused give leaves the given value as it was");

  await ask(f, "CLOSED_TOKEN", "A token", OTHER);
  await f.store.writeStatus(OTHER, "archived");
  const closed = await routes.give("CLOSED_TOKEN", "x", { id: OTHER });
  assert.equal(closed.statusCode, 409);
  assert.equal(JSON.parse(closed.body).code, "vibe64_secret_question_session_closed");
  await assert.rejects(lstat(f.fileOf("CLOSED_TOKEN", OTHER)), { code: "ENOENT" });
  assert.equal(f.notes.length, 2, "only the give and the decline told the AI");
});

// noteMainChat never throws: it steers a running turn ({ delivered: true }), waits for the next message
// ({ waiting: true }), or could not leave the note, or steered a turn that may not have had it ({ waiting: false }).
test("the answer says the AI is told only when the note steered its turn or waits for its next message, else to tell the AI", async (t) => {
  const outcomes = [{ delivered: true }, { delivered: false, waiting: true }, { delivered: false, waiting: false }, { delivered: false, waiting: false }];
  const f = await fixture(t, { noteMainChat: async () => outcomes.shift() });
  for (const name of ["STEERED_KEY", "WAITING_KEY", "UNTOLD_KEY", "UNTOLD_DECLINE"]) await ask(f, name);
  const give = async (name) => (await f.inProject(() => f.secretQuestions.give(SESSION, { name, value: SENTINEL, actor: ADA }))).text;
  assert.equal(await give("STEERED_KEY"), "STEERED_KEY is given to this session's AI as a private file; the AI is told where.");
  assert.equal(await give("WAITING_KEY"),
    "WAITING_KEY is given to this session's AI as a private file; the AI is told where with the next message sent to it.");
  assert.equal(await give("UNTOLD_KEY"), "UNTOLD_KEY is given to this session's AI as a private file, but the AI may not have "
    + "been told: tell it in its chat to run vibe64-helper secret list.");
  const declined = await f.inProject(() => f.secretQuestions.decline(SESSION, { name: "UNTOLD_DECLINE", actor: ADA }));
  assert.equal(declined.text, "UNTOLD_DECLINE is declined, but the AI may not have been told: tell it in its chat.");
});

test("a given value reaches only its file: never the metadata, the chat, the timeline, a log, a problem report, an answer or Git", async (t) => {
  const logs = [];
  const steered = [];
  let turnActive = false;
  const mainChat = {};
  const f = await fixture(t, { noteMainChat: (...args) => mainChat.note(...args) });
  mainChat.note = createMainChatNote({
    assistantContext: { assistantSessionOptions: async () => ({ runtime: { store: f.store } }) },
    logger: { warn: (...args) => logs.push(`warn ${JSON.stringify(args)}`), info: (...args) => logs.push(`info ${JSON.stringify(args)}`) },
    sendAgentMessage: async (...args) => { steered.push(args); return { delivered: true }; },
    sessionAgent: { sessionState: async () => ({ turn: { active: turnActive } }) }
  });
  // The session's source is a Git repository, as Save commits it.
  const source = f.sourceOf(SESSION);
  const git = (...args) => execFileAsync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
  await git("init", "-q");
  await writeFile(path.join(source, "README.md"), "# Shop\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "Start");
  const routes = await sessionRoutes(t, f, logs);
  await ask(f, "DATABASE_PASSWORD");
  await ask(f, "API_TOKEN");

  // One given while no turn runs (the note waits for the next message), one while a turn runs (the note steers it).
  const answers = [await routes.give("DATABASE_PASSWORD", `${SENTINEL}-1`)];
  turnActive = true;
  answers.push(await routes.give("API_TOKEN", `${SENTINEL}-2`));
  for (const answer of answers) assert.equal(answer.statusCode, 200, answer.body);
  await flushSessionTimeline();

  // The search finds the value where it is.
  assert.equal(await readFile(f.fileOf("DATABASE_PASSWORD"), "utf8"), `${SENTINEL}-1`);
  assert.equal(await readFile(f.fileOf("API_TOKEN"), "utf8"), `${SENTINEL}-2`);
  const session = await f.store.readSession(SESSION);
  const note = session.metadata[MAIN_CHAT_NOTE_METADATA_KEY];
  assert.match(note, /^The person gave the private value DATABASE_PASSWORD\. It is in the file /u);
  assert.equal(steered.length, 1);
  assert.match(steered[0][1].message, /^The person gave the private value API_TOKEN\. It is in the file .*never print, echo, log or commit it\.$/u);
  const timeline = await readSessionTimeline(f.runtimeRoot, SESSION);
  assert.deepEqual(timeline.filter(({ event }) => event.startsWith("secret-")).map(({ kind, event, name, actor }) => [kind, event, name, actor]), [
    ["conversation", "secret-asked", "DATABASE_PASSWORD", "ada"],
    ["conversation", "secret-asked", "API_TOKEN", "ada"],
    ["conversation", "secret-given", "DATABASE_PASSWORD", "ada"],
    ["conversation", "secret-given", "API_TOKEN", "ada"]
  ]);
  const report = await createProblemReportSessionReader({
    sessionAccess: { sessionContext: async () => ({ runtime: { store: f.store, stateRoot: f.runtimeRoot, paths: f.store.paths }, session }) },
    projectRuntime: { outputTargetStatus: async () => ({ outputTargets: [] }) }
  }).read(SESSION, { since: 0, until: Date.now() + 60_000, includeChat: true });
  assert.ok(report.events.some(({ event }) => event === "secret-given"), "the report holds the timeline it searched");
  const tail = await f.store.readConversationTail(SESSION, { userLimit: 50 });
  assert.ok(logs.some((line) => line.includes("/secrets/")), "the logs searched hold the requests");

  const places = {
    answers: answers.map(({ body }) => body).join("\n"),
    metadata: JSON.stringify(session.metadata),
    "main chat note": note,
    "steered message": JSON.stringify(steered),
    chat: JSON.stringify(tail),
    timeline: JSON.stringify(timeline),
    logs: logs.join("\n"),
    "problem report": JSON.stringify(report)
  };
  for (const [place, text] of Object.entries(places)) assert.equal(text.includes(SENTINEL), false, `the value reached ${place}`);

  // Git: nothing to commit, and no commit, tree or working file holds it.
  assert.equal((await git("status", "--porcelain", "--untracked-files=all")).stdout, "");
  await assert.rejects(git("grep", "-I", "--untracked", "-e", SENTINEL), { code: 1 });
  assert.equal((await git("log", "--all", "-p")).stdout.includes(SENTINEL), false);
  // Every file the fixture holds (the session records, the runtime state, the source and its Git objects as stored),
  // and every file in the session's temporary folder; the values are in the session's folder of them alone.
  const filesBelow = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  const files = [...await filesBelow(f.root), ...await filesBelow(sessionTempPath(source))];
  assert.ok(files.length > 10, `searched ${files.length} files`);
  for (const file of files) assert.equal((await readFile(file)).includes(SENTINEL), false, `the value reached ${file}`);
  assert.deepEqual((await readdir(sessionSecretsPath(source))).sort(), ["API_TOKEN", "DATABASE_PASSWORD"]);
});

test("under the managed creation rules the secrets folder stays 0700 and each file 0600, which preparing the folder again leaves alone, and a link or folder in their place is refused", async (t) => {
  const f = await fixture(t);
  // The workspace's temporary folder, the editor's TMPDIR: setgid 2770 with the group's default ACL on Linux, where a
  // host without getfacl or setfacl fails here, naming the tool, instead of passing without the ACL case.
  const editorTemp = await shortEditorTemp(t);
  await chmod(editorTemp, 0o2770);
  const gid = process.getgid();
  const acl = await linuxAclToolsPresent();
  if (acl) await execFileAsync("setfacl", ["-m", `g:${gid}:rwx,d:g:${gid}:rwx,d:m::rwx`, editorTemp]);
  const previousTemp = process.env.TMPDIR;
  const previousUmask = process.umask(0o007);
  process.env.TMPDIR = editorTemp;
  t.after(async () => {
    for (const id of [SESSION, OTHER]) await removeSessionTempFolder(f.sourceOf(id));
    process.umask(previousUmask);
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
  });
  const source = f.sourceOf(SESSION);
  assert.equal(path.dirname(sessionTempPath(source)), editorTemp);
  await ask(f, "DEPLOY_KEY");
  await f.inProject(() => f.secretQuestions.give(SESSION, { name: "DEPLOY_KEY", value: SENTINEL, actor: ADA }));
  const file = f.fileOf("DEPLOY_KEY");
  const folder = path.dirname(file);
  const modes = async () => [(await lstat(folder)).mode & 0o7777, (await lstat(file)).mode & 0o7777];
  assert.deepEqual(await modes(), [0o700, 0o600]);
  if (acl) {
    // The inherited group entry is masked to nothing: the group reaches neither the folder nor the file.
    for (const target of [folder, file]) assert.match((await execFileAsync("getfacl", ["-p", target])).stdout, /^mask::---$/mu, target);
  } else {
    t.diagnostic("This system has no Linux ACLs: the default ACL case is not exercised");
  }
  // The AI's next command prepares the session's temporary folder again; nothing repairs what is inside it.
  assert.equal(await prepareSessionTempFolder(source), sessionTempPath(source));
  assert.deepEqual(await modes(), [0o700, 0o600]);

  // A link in a value's place is refused, never followed, and so is a folder.
  const outside = path.join(f.root, "outside.txt");
  await writeFile(outside, "untouched\n");
  await ask(f, "LINKED");
  await symlink(outside, f.fileOf("LINKED"));
  await ask(f, "FOLDERED");
  await mkdir(f.fileOf("FOLDERED"));
  for (const name of ["LINKED", "FOLDERED"]) {
    await assert.rejects(f.inProject(() => f.secretQuestions.give(SESSION, { name, value: SENTINEL, actor: ADA })),
      { code: "vibe64_secret_question_file_invalid" }, name);
    assert.equal((await f.questions()).find((question) => question.name === name).state, "asked", name);
  }
  assert.equal(await readFile(outside, "utf8"), "untouched\n");
  // Forget removes a link in its place, not what it points to; a folder is left alone.
  await f.inProject(() => f.secretQuestions.forget(SESSION, { name: "LINKED", actor: ADA }));
  await assert.rejects(lstat(f.fileOf("LINKED")), { code: "ENOENT" });
  assert.equal(await readFile(outside, "utf8"), "untouched\n");
  await assert.rejects(f.inProject(() => f.secretQuestions.forget(SESSION, { name: "FOLDERED", actor: ADA })),
    { code: "vibe64_secret_question_file_invalid" });

  // A session's folder of values that is a link, or that others may enter, is refused before anything is written.
  const otherValues = sessionSecretsPath(f.sourceOf(OTHER));
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, otherValues);
  await ask(f, "OTHER_KEY", "A key", OTHER);
  await assert.rejects(f.inProject(() => f.secretQuestions.give(OTHER, { name: "OTHER_KEY", value: SENTINEL, actor: ADA })),
    { code: "vibe64_secret_question_file_invalid" });
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(otherValues);
  await mkdir(otherValues, { mode: 0o750 });
  await chmod(otherValues, 0o750);
  await assert.rejects(f.inProject(() => f.secretQuestions.give(OTHER, { name: "OTHER_KEY", value: SENTINEL, actor: ADA })),
    { code: "vibe64_secret_question_file_invalid" });
  assert.deepEqual(await readdir(otherValues), []);

  // The session's temporary folder goes, with its values, when the session is archived, renewed or closed.
  assert.equal(await removeSessionTempFolder(source), true);
  await assert.rejects(lstat(sessionTempPath(source)), { code: "ENOENT" });
  await assert.rejects(lstat(sessionSecretsPath(source)), { code: "ENOENT" });
});

// On a managed host every session runs as the workspace's daemon, so a file of the daemon's is every session's to read:
// a value kept in a session's temporary folder was read by every other session of every project. So each session's
// values are kept in the sessions' secrets folder beside the sessions' temporary folders, in a folder named as the
// session's temporary folder is, which the exec helper binds into that session's own units alone; they still go when the
// session's temporary folder goes. tests/server/sessionEscapesHost.unit.test.js reads them from units on a
// real systemd.
test("a given value is kept in the sessions' secrets folder, never in the session's temporary folder, and goes with that folder", async (t) => {
  const f = await fixture(t);
  const editorTemp = await shortEditorTemp(t);
  await chmod(editorTemp, 0o2770);
  const previousTemp = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  t.after(async () => {
    for (const id of [SESSION, OTHER]) await removeSessionTempFolder(f.sourceOf(id));
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
  });
  const source = f.sourceOf(SESSION);
  const temp = sessionTempPath(source);
  assert.equal(path.dirname(temp), editorTemp);
  await ask(f, "DEPLOY_KEY");
  await f.inProject(() => f.secretQuestions.give(SESSION, { name: "DEPLOY_KEY", value: SENTINEL, actor: ADA }));
  const kept = path.join(editorTemp, "v64-session-secrets", path.basename(temp));
  const file = path.join(kept, "DEPLOY_KEY");
  assert.equal(await readFile(file, "utf8"), SENTINEL);
  const modes = async () => Promise.all([path.dirname(kept), kept, file].map(async (entry) => (await lstat(entry)).mode & 0o7777));
  assert.deepEqual(await modes(), [0o700, 0o700, 0o600]);
  await assert.rejects(lstat(path.join(temp, "secrets")), { code: "ENOENT" });
  // The AI is told that file, list names it, and the session's commands preparing its temporary folder again change
  // nothing there.
  assert.ok(JSON.stringify(f.notes).includes(file), "the AI is told the file");
  assert.equal((await f.inProject(() => f.secretQuestions.list(SESSION))).text, `DEPLOY_KEY: given, in ${file}`);
  assert.equal(await prepareSessionTempFolder(source), temp);
  assert.deepEqual(await modes(), [0o700, 0o700, 0o600]);
  // Forget removes the file; another session's folder is its own.
  await f.inProject(() => f.secretQuestions.forget(SESSION, { name: "DEPLOY_KEY", actor: ADA }));
  await assert.rejects(lstat(file), { code: "ENOENT" });
  await ask(f, "OTHER_KEY", "A key", OTHER);
  await f.inProject(() => f.secretQuestions.give(OTHER, { name: "OTHER_KEY", value: SENTINEL, actor: ADA }));
  const otherKept = path.join(editorTemp, "v64-session-secrets", path.basename(sessionTempPath(f.sourceOf(OTHER))));
  assert.notEqual(otherKept, kept);
  assert.deepEqual(await readdir(otherKept), ["OTHER_KEY"]);
  // A session secrets folder that is a link, or that others may enter, is refused before anything is written.
  const elsewhere = path.join(f.root, "elsewhere");
  await mkdir(elsewhere);
  await rm(kept, { recursive: true, force: true });
  await symlink(elsewhere, kept);
  await ask(f, "LINKED");
  await assert.rejects(f.inProject(() => f.secretQuestions.give(SESSION, { name: "LINKED", value: SENTINEL, actor: ADA })),
    { code: "vibe64_secret_question_file_invalid" });
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(kept);
  // The session's values go with its temporary folder, when it is archived, renewed or closed.
  await ask(f, "DEPLOY_KEY");
  await f.inProject(() => f.secretQuestions.give(SESSION, { name: "DEPLOY_KEY", value: SENTINEL, actor: ADA }));
  assert.equal(await removeSessionTempFolder(source), true);
  await assert.rejects(lstat(kept), { code: "ENOENT" });
  await assert.rejects(lstat(temp), { code: "ENOENT" });
  assert.deepEqual(await readdir(otherKept), ["OTHER_KEY"]);
});

test("a session keeps at most 20 private values, and Colleague may ask for one but never gives or declines one", async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < SECRET_QUESTION_LIMITS.questions; index += 1) await ask(f, `KEY_${index}`);
  await assert.rejects(ask(f, "ONE_MORE"), { code: "vibe64_secret_question_limit" });
  // Asking again for one it has is not one more.
  await ask(f, "KEY_0", "A new label");
  await f.inProject(() => f.secretQuestions.forget(SESSION, { name: "KEY_1", actor: ADA }));
  await ask(f, "ONE_MORE");
  assert.equal((await f.questions()).length, SECRET_QUESTION_LIMITS.questions);

  const routes = await sessionRoutes(t, f);
  const tools = Object.fromEntries(routes.definitions.map((action) => [action.id, action.extensions.assistant]));
  assert.match(tools["vibe64.sessions.secret.ask"].description, /^Ask the person, on the exact session's card, for a private value/u);
  assert.equal(tools["vibe64.sessions.secret.give"].exclude, true, "no assistant ever handles a value");
  assert.equal(tools["vibe64.sessions.secret.decline"].exclude, true);
  const asked = await routes.actions.execute({ actionId: "vibe64.sessions.secret.ask",
    input: { projectSlug: SLUG, sessionId: OTHER, name: "SMTP_PASSWORD", label: "The mail relay's password, to send the test email" },
    // Colleague runs its tools as automation.
    context: { channel: "automation", surface: "app", requestMeta: { request: { vibe64User: ADA } } } });
  assert.equal(asked.ok, true);
  assert.deepEqual(await f.questions(OTHER), [{ name: "SMTP_PASSWORD", label: "The mail relay's password, to send the test email",
    state: "asked", askedAt: ASKED_AT, askedBy: "colleague", answeredAt: "", answeredBy: "" }]);
});
