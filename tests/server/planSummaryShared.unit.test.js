import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsPromises, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { manageWorkPlan, planDirectory, queueAdd, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readSourceState } from "../../packages/vibe64-terminals/src/server/planSourceChanges.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";

configureStudioProjectContext({ env: { APP_ENV: "test" } });
const run = promisify(execFile);

// Every open page of a session reads the plan's summary again at each plan change (25 Dec 2026: 100 open pages made
// 100 reads of the plans folder, its history and queue, for one tick). One summary per plan state serves them all.

// The folders listed under this test's plans folder, through every reader's own fs/promises calls.
const listed = { root: null, folders: [] };
const { readdir: realReaddir } = fsPromises;
fsPromises.readdir = (folder, ...rest) => {
  if (listed.root && String(folder).startsWith(listed.root)) listed.folders.push(path.relative(listed.root, String(folder)));
  return realReaddir(folder, ...rest);
};
syncBuiltinESMExports();

const PLAN = (title) => `# ${title}\n\n- [ ] 1. Record each entry\n  Tests: \`tests/server/ledger.test.js\`\n`;
const ADA = { id: "user-7", name: "Ada", username: "ada", role: "owner", email: "ada@example.com" };

/** A session whose source is a Git repository, with an archived plan, a queued plan and a current plan with its mark. */
async function sessionWithPlan(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-summary-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "plan-summary-shared";
  const source = path.join(root, "work", "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const git = (...args) => run("git", args, { cwd: source });
  await git("init", "--quiet", "--initial-branch=main");
  await git("config", "user.name", "Vibe64 Test");
  await git("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(source, "README.md"), "Start\n");
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "Start");
  const store = createVibe64SessionStore({ projectContextRoot: path.join(root, "project"), projectRuntimeRoot: path.join(root, "runtime") });
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  for (const [key, value] of [["source_path", source], ["source_path_authority", "managed_session_source"], ["source_kind", "session_clone"]]) {
    await store.writeMetadataValue(sessionId, key, value);
  }
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(id) { return this.getSession(id); } };
  const unused = () => assert.fail("Reading a plan must not inspect or change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: { createRuntime: async () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); }, createSessionStore: async () => store,
    readCurrentProject: unused, readEnv: unused, runInProjectContext: unused, saveEnvUserValues: unused },
  codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Reading a plan must not start AI."); } } }));
  const context = { runtime, session: await store.readSession(sessionId) };
  const sourceState = () => readSourceState(context.session);
  const change = async (input) => {
    const current = await readWorkPlan(context);
    return manageWorkPlan(context, { expectedRevision: current?.revision || "", expectedProgressRevision: current?.progressRevision || "", ...input },
      "senior", { sourceState });
  };
  await change({ operation: "new", text: PLAN("Archived ledger") });
  await change({ operation: "archive" });
  await change({ operation: "new", text: PLAN("Keep the ledger") });
  await queueAdd(context, { text: PLAN("Next ledger"), queuedBy: ADA });
  return { root, source, sessionId, service, change, folder: planDirectory(context) };
}

/** What 50 pages reading the summary at once list under the plans folder, and the Git status reads they start. */
async function fiftyPages(f) {
  listed.root = f.folder;
  listed.folders = [];
  const recorded = recordChildProcessStarts();
  try {
    const answers = await Promise.all(Array.from({ length: 50 }, () => f.service.readSessionWorkPlan(f.sessionId, { summary: true })));
    return { answers, folders: [...listed.folders].sort(), statusReads: recorded.starts.filter(({ args }) => args.includes("status")).length };
  } finally {
    recorded.stop();
    listed.root = null;
  }
}

test("50 pages reading the plan's summary after one change share one read of the plans folder and one read of the source", async (t) => {
  const f = await sessionWithPlan(t);
  const ticked = await f.change({ operation: "progress-write", progressText: "# Progress\n\nEntry 1 is recorded.\n" });
  // Work since the plan's mark: one file the summary counts.
  await writeFile(path.join(f.source, "ledger.js"), "export const entries = [];\n");
  const { answers, folders, statusReads } = await fiftyPages(f);
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  const [answer] = answers;
  assert.equal(answer.ok, true, answer.error);
  assert.deepEqual([answer.current.title, answer.current.progressRevision, answer.current.changedSince],
    ["Keep the ledger", ticked.progressRevision, { files: 1, more: false }]);
  assert.deepEqual([answer.history.map((entry) => entry.title), answer.queue.entries.map((entry) => entry.title)],
    [["Archived ledger"], ["Next ledger"]]);
  assert.deepEqual(folders, ["archive", "queue"], "one listing of plan history and one of the queue");
  assert.equal(statusReads, 1, "one read of the session's source");

  // A change gives every page the new summary.
  const again = await f.change({ operation: "progress-write", progressText: "# Progress\n\nEntry 2 is recorded.\n" });
  const next = await fiftyPages(f);
  for (const answer of next.answers) assert.equal(answer.current.progressRevision, again.progressRevision);
  assert.deepEqual(next.folders, ["archive", "queue"]);
  assert.equal(next.statusReads, 1);
});
