import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { saveEnvUserValues } from "@local/vibe64-core/server/envUserValues";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { PROBLEM_REPORT_HIDDEN } from "@local/vibe64-core/shared/problemReport";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { createAgentSessionCommandService, prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { createReporter } from "../../packages/vibe64-terminals/src/server/problemReport/ProblemReportFeature.js";
import { NO_PROBLEM_REPORT_HOST } from "../../packages/vibe64-terminals/src/server/problemReport/problemReportHost.js";
import { createProblemConsentsService } from "../../packages/vibe64-terminals/src/server/problemReport/problemConsentsService.js";
import { PROBLEM_DETAILS_CHARACTERS, createProblemReportService } from "../../packages/vibe64-terminals/src/server/problemReport/problemReportService.js";

// A session's AI raises a problem with something it can't fix itself through the real vibe64-helper: a report of its
// session (never its chat's messages) goes to the host's delivery with its words as the note and its title, with no
// consents, for the person whose request it works on, and it is told the reference, where it went and the link, then
// to tell the person and carry on. Every raise is new. Without a delivery nothing is sent and it is told so.
// 2026-12-01: the AI raises problems a host may turn into tickets.

const SESSION = "2026-12-01_09-00-00";
const SLUG = "shop";
const ADA = Object.freeze({ uid: 7, username: "ada", role: "member" });
const TITLE = "The development database refuses every connection";
// A secret-shaped Env value, built at run time, that the AI pastes into its words.
const ENV_SECRET = `envsecret-${"k".repeat(24)}`;
const DETAILS = `MariaDB answers "Too many connections" since 08:40. I ended my own connections and waited 10 minutes; `
  + `DATABASE_PASSWORD is ${ENV_SECRET}. I need the server restarted or its connection limit raised.`;

function recordingHost(answer = { reference: "PR-RAISE001", link: "https://help.example.test/requests/PR-RAISE001", message: "Our team reads it within a day." }) {
  const deliveries = [];
  return {
    deliveries,
    async contribute() {
      return { sections: [{ id: "workspace", title: "Workspace", state: "ready" }] };
    },
    async delivery() {
      return { label: "Send to the workspace's team", description: "Sends this report.",
        consents: [{ id: "access", label: "Let us look", description: "14 days.", default: true }] };
    },
    async deliver(request) {
      deliveries.push(request);
      return typeof answer === "function" ? answer(request) : answer;
    }
  };
}

async function fixture(t, { host = recordingHost(), hosted = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-problem-raise-"));
  // The session's command service, which this fixture opens below, closes before the folder is removed (node:test
  // runs after hooks in the order they were added, this one first).
  const closers = [];
  t.after(async () => {
    try {
      for (const close of closers) await close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const projectRuntimeRoot = path.join(root, "state", "projects", SLUG);
  await mkdir(projectRuntimeRoot, { recursive: true });
  await saveEnvUserValues({ projectRuntimeRoot, environment: "dev", values: { DATABASE_PASSWORD: { value: ENV_SECRET, secret: true } } });
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot });
  await store.createSession({ sessionId: SESSION, runtimeKind: "genesis", metadata: {
    source_kind: "session_clone", source_path: path.join(root, "sessions", "active", SESSION, "source"), source_path_authority: "managed_session_source"
  } });
  // The AI works on Ada's request: the problem is raised for her.
  await store.writeMetadataValue(SESSION, "assistant_routing_request", JSON.stringify({ submittedBy: ADA, status: "working", turnId: "turn-1" }));
  const reads = [];
  const sessions = {
    async read(sessionId, window) {
      reads.push({ sessionId, includeChat: window.includeChat });
      return { sessionId, status: "active", turns: [], events: [], chat: window.includeChat ? { kind: "main", messages: [{ text: "CHAT-WORDS" }] } : null };
    }
  };
  const events = [];
  const reporter = createReporter(hosted);
  const consents = createProblemConsentsService({
    project: { createRuntimeWithoutSource: async () => ({ store }) },
    host,
    reporter,
    publishSessionChanged: async (...args) => { events.push(args); }
  });
  const problemReports = createProblemReportService({ sessions, host, reporter, consents, logger: silentLogger });
  const wrapperHostDir = path.join(root, "wrappers");
  const commands = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: SLUG, projectRoot: root }),
      createSessionStore: async () => store,
      runInProjectContext: async (slug, operation) => runWithProjectRequestContext({ slug, projectRuntimeRoot }, operation)
    },
    publishSessionChanged: async () => null,
    readProblemReports: () => problemReports,
    readSecretQuestions: () => null
  });
  closers.push(() => commands.closeAllForSession(SESSION));
  const prepared = await prepareAgentSessionCommand({ commandService: commands, sessionId: SESSION, wrapperHostDir });
  await prepareAgentHelperCommand({ env: process.env, wrapperHostDir });
  const env = { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL };
  return { commands, env, events, host, reads, root, store, wrapperHostDir,
    helper: (args, input = "") => helper(wrapperHostDir, env, args, input) };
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

test("the session's AI raises a problem with vibe64-helper raise-problem: its session's report goes to the host with its words, for the person it works for, and it is told where", async (t) => {
  const f = await fixture(t);
  const raised = await f.helper(["raise-problem", TITLE, DETAILS]);
  assert.equal(raised.code, 0, raised.stderr);
  assert.equal(raised.stdout, [
    "Problem raised (Send to the workspace's team): reference PR-RAISE001.",
    "The person follows it at https://help.example.test/requests/PR-RAISE001",
    "Our team reads it within a day.",
    "Tell the person in your reply, then carry on.",
    ""
  ].join("\n"));

  assert.equal(f.host.deliveries.length, 1);
  const [delivered] = f.host.deliveries;
  assert.equal(delivered.raisedBy, "agent");
  assert.equal(delivered.title, TITLE);
  assert.deepEqual(delivered.consents, {}, "the AI gives no consent: only the person does");
  assert.deepEqual(delivered.actor, ADA, "the person whose request the AI works on");
  assert.equal(delivered.bundle.note, `Raised by the session's AI in session ${SESSION} of project ${SLUG} for ada.\n\n`
    + DETAILS.replace(ENV_SECRET, PROBLEM_REPORT_HIDDEN));
  assert.ok(!JSON.stringify(delivered).includes(ENV_SECRET), "the project's secrets are hidden from the report, its note and its title");
  assert.deepEqual(delivered.bundle.reporter, { username: "ada", role: "member" });
  assert.deepEqual([delivered.bundle.place.projectSlug, delivered.bundle.place.sessionId], [SLUG, SESSION]);
  assert.equal(delivered.bundle.chat, null, "never the chat's messages");
  assert.deepEqual(f.reads, [{ sessionId: SESSION, includeChat: false }]);
  assert.equal(delivered.bundle.host[0].id, "workspace", "the host's own part, as a report carries it");

  // The details may come on stdin. Every raise is a new problem, sent again.
  const again = await f.helper(["raise-problem", `${TITLE}, still`, "-"], "It still refuses.\n");
  assert.equal(again.code, 0, again.stderr);
  assert.equal(f.host.deliveries.length, 2);
  assert.match(f.host.deliveries[1].bundle.note, /\n\nIt still refuses\.$/u);
  assert.equal(f.host.deliveries[1].title, `${TITLE}, still`);
  assert.equal(await f.store.readMetadataValue(SESSION, "problem_consents"), "", "no card without the host's question");
});

test("the command takes a title and the details, each bounded, and refuses anything else before the host is asked", async (t) => {
  const f = await fixture(t);
  for (const args of [["raise-problem"], ["raise-problem", TITLE], ["raise-problem", TITLE, DETAILS, "more"],
    ["raise-problem", "   ", DETAILS], ["raise-problem", TITLE, "  "]]) {
    const refused = await f.helper(args);
    assert.equal(refused.code, 2, args.join(" "));
    assert.match(refused.stderr, /^Usage: vibe64-helper raise-problem "<title>" "<what is wrong, what you tried, what you need>"/u, args.join(" "));
  }
  const help = await f.helper(["raise-problem", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /You are not told of replies/u);
  for (const [args, message] of [
    [["raise-problem", "x".repeat(301), DETAILS], /^Keep the title to 300 characters: it has 301\.\n$/u],
    [["raise-problem", TITLE, "x".repeat(PROBLEM_DETAILS_CHARACTERS + 1)],
      new RegExp(`^Keep the details to ${PROBLEM_DETAILS_CHARACTERS} characters: they have ${PROBLEM_DETAILS_CHARACTERS + 1}\\.\\n$`, "u")]
  ]) {
    const refused = await f.helper(args);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, message);
  }
  // A title on several lines is one line.
  assert.equal((await f.helper(["raise-problem", "Database\n  refuses   connections", DETAILS])).code, 0);
  assert.deepEqual(f.host.deliveries.map((delivery) => delivery.title), ["Database refuses connections"]);
});

test("with nowhere to send problems, nothing is sent and the AI is told to tell the person", async (t) => {
  // This computer: no host.
  const local = await fixture(t, { host: NO_PROBLEM_REPORT_HOST, hosted: false });
  const nowhere = await local.helper(["raise-problem", TITLE, DETAILS]);
  assert.deepEqual([nowhere.code, nowhere.stdout, nowhere.stderr],
    [0, "This computer has nowhere to send problems: tell the person what is wrong and what you need.\n", ""]);
  // A host that delivers nothing for this person.
  const host = { ...recordingHost(), delivery: async () => null };
  const hosted = await fixture(t, { host });
  assert.equal((await hosted.helper(["raise-problem", TITLE, DETAILS])).stdout,
    "This computer has nowhere to send problems: tell the person what is wrong and what you need.\n");
  assert.equal(host.deliveries.length, 0);
});

test("a host's refusal reaches the AI as its words; without the problem reports owner the command says it is starting or stopping", async (t) => {
  const f = await fixture(t, { host: recordingHost(() => {
    throw new AppError(409, "This workspace sends no problems while it moves.", { code: "host_problems_paused" });
  }) });
  const refused = await f.helper(["raise-problem", TITLE, DETAILS]);
  assert.deepEqual([refused.code, refused.stderr], [1, "This workspace sends no problems while it moves.\n"]);

  const commands = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: SLUG, projectRoot: f.root }),
      createSessionStore: async () => f.store,
      runInProjectContext: async (_slug, operation) => operation()
    },
    publishSessionChanged: async () => null,
    readProblemReports: () => null,
    readSecretQuestions: () => null
  });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    await commands.bindSession(SESSION, { wrapperHostDir: path.join(f.root, "other-wrappers") });
    await assert.rejects(commands.raiseProblem(SESSION, { title: TITLE, details: DETAILS }), { code: "vibe64_problem_raise_unavailable" });
  } finally {
    await commands.closeAllForSession(SESSION);
  }
});
