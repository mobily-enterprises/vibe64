// A pass is finished when Vibe64 archives its completed plan: after its final check, or as the person closes it. In the
// same step Vibe64 asks Genesis to declare finished the pass the plan's ledger ran (passLedgerDone.js; 24 Dec 2026: the
// plan's own `Deep run:` line no longer names one); Genesis alone decides whether it is a pass, records it and commits
// the record in the session's source. A plan that ends without completing asks nothing, a plan with no ledger asks
// nothing, and no plan asks twice. Genesis stands in here for its `passes done <pass> --commit`, writing and committing
// its record as Genesis's pass-record.js does (genesis-compiler after 1.10.50: an entry holds `{ "lastRun" }`, and the
// commit that carries it is the pass's mark).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import {
  manageWorkPlan, planDirectory, readPlanFinish, readPlanState, readWorkPlan, writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { appendPassTicks, createPassLedger, passLedgerFolder } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";
import { createServiceSessionWork } from "../../packages/vibe64-terminals/src/server/serviceSessionWork.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { withSessionWorkOperationsInProcess } from "./sessionWorkOperationsInProcess.js";

const SECURITY_REQUEST = "Security pass the whole app.";
const SECURITY = "security-pass";
// The Git identity the session work child's commands commit with, as the session's commands carry the person's.
const IDENTITY = {
  GIT_AUTHOR_EMAIL: "vibe64@example.test",
  GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test",
  GIT_COMMITTER_NAME: "Vibe64 Test"
};
const PERSON = { id: "person-1", username: "person" };

/**
 * Genesis's `passes done <pass> --commit`, for the one pass this project has, the Security pass: it records it in
 * genesis/passes.json and commits that file alone, "Pass finished: Security pass at <HEAD's short id>", as Genesis's
 * pass-record.js does; any other id is no pass of the project's and changes nothing.
 * @param {{ projectRoot: string, pass: string }[]} asked
 */
function genesisPassesDone(asked) {
  return async ({ projectRoot, pass }) => {
    asked.push({ projectRoot, pass });
    if (pass !== SECURITY) return { recorded: [], commit: null };
    const head = await git(projectRoot, ["rev-parse", "HEAD"]);
    await mkdir(path.join(projectRoot, "genesis"), { recursive: true });
    const entry = { "security-pass": { lastRun: "2026-12-13T09:30:00Z" } };
    await writeFile(path.join(projectRoot, "genesis/passes.json"), `${JSON.stringify(entry, null, 2)}\n`);
    await git(projectRoot, ["add", "genesis/passes.json"]);
    await git(projectRoot, ["commit", "-m", `Pass finished: Security pass at ${head.slice(0, 7)}`]);
    return { recorded: ["security-pass"], commit: await git(projectRoot, ["rev-parse", "HEAD"]) };
  };
}

/**
 * A session of a project on GitHub, with the pass's work committed in its source and a change not yet committed, the
 * session work service over it, Genesis standing in (`asked` lists each pass it was asked about), and the two ways
 * a completed plan is archived: Vibe64's after its final check (`archiveCompleted`) and the person's (`closeByPerson`).
 * @param {import("node:test").TestContext} t
 */
async function sessionWithPlans(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-finished-archive-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "remote.git");
  const source = path.join(root, "session");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, source]);
  await writeFile(path.join(source, "app.txt"), "app\n");
  await git(source, ["add", "app.txt"]);
  await git(source, ["commit", "-m", "initial"]);
  await git(source, ["push", "origin", "main"]);
  const base = await git(source, ["rev-parse", "HEAD"]);
  await git(source, ["checkout", "-b", "vibe64/session-1"]);
  await writeFile(path.join(source, "app.txt"), "app, guarded\n");
  await git(source, ["commit", "-am", "Guard the app"]);
  await writeFile(path.join(source, "draft.txt"), "not committed\n");
  const session = {
    metadata: { base_branch: "main", base_commit: base, source_path: source },
    sessionId: "session-1",
    sourcePath: source
  };
  const stateRoot = path.join(root, "state");
  const metadata = new Map();
  const runtime = {
    store: {
      deleteMetadataValue: async (_sessionId, name) => { metadata.delete(name); },
      paths: () => ({ conversationsRoot: path.join(stateRoot, "conversations"), sessionRoot: stateRoot }),
      readMetadataValue: async (_sessionId, name) => metadata.get(name) || "",
      writeMetadataValue: async (_sessionId, name, value) => { metadata.set(name, value); }
    }
  };
  const context = { runtime, session };
  const project = {
    readCurrentProject: async () => ({
      githubRepository: { cloneUrl: remote, fullName: "example/shop" },
      repository: { defaultBranch: "main", mode: "github" },
      repositoryMode: "github",
      slug: "shop"
    }),
    runProjectSourceExclusive: (operation) => operation()
  };
  const asked = [];
  const runCommand = withSessionWorkOperationsInProcess(commandRunner, IDENTITY, { recordPassFinished: genesisPassesDone(asked) });
  const work = createServiceSessionWork({
    agentConversations: {},
    codexGitCommand: { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand }) },
    env: {},
    logger: silentLogger,
    project,
    sessionAccess: { sessionContext: async (_sessionId, input) => ({ runtime: input.runtime || runtime, session: input.session || session }) },
    sessionAgent: {},
    state: createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) }),
    workspacePreparation: {},
    workspaceSetup: {}
  });
  const notices = [];
  const finish = createAssistantRoutingPlanFinish({
    onPlanCompleted: () => "",
    publish: async () => {},
    records: { save: async () => {}, writeNotice: async (_context, _state, notice) => { notices.push(notice.text); } },
    finishPlanPass: work.finishArchivedPlan
  });
  const conversations = createServiceAgentConversations({
    finishPlanPass: work.finishArchivedPlan,
    planEnded: async () => {},
    project,
    publishAgentSessionChanged: async () => {},
    sessionAccess: { runMainAgentWrite: (_sessionId, _options, operation) => operation(context) }
  });

  /**
   * A plan made and, with `completed`, every item proven, covered and completed by its Review and Deslop. With `pass`,
   * the pass's ledger starts first, its one file read, as the pass's start and ticks make it; a ledger an earlier plan
   * of the pass ended goes first.
   */
  async function plan(text, { completed = true, pass = null } = {}) {
    if (pass) {
      const folder = planDirectory(context);
      await rm(passLedgerFolder(folder, pass), { recursive: true, force: true });
      await createPassLedger(folder, { pass, request: SECURITY_REQUEST, run: "first", base, start: "2026-12-24T09:00:00.000Z" },
        [{ path: "app.txt" }]);
      await appendPassTicks(folder, pass, [{ path: "app.txt", at: "2026-12-24T09:05:00.000Z", agent: "helper", transcript: "t1" }]);
    }
    const made = await manageWorkPlan(context, { operation: "new", text, expectedRevision: "", expectedProgressRevision: "" }, "senior");
    if (!completed) return made;
    await coverItems(context);
    const covered = await readWorkPlan(context);
    return manageWorkPlan(context, {
      operation: "complete", expectedRevision: covered.revision, expectedProgressRevision: covered.progressRevision
    }, "review");
  }
  return {
    asked,
    base,
    context,
    finish,
    metadata,
    notices,
    plan,
    source,
    work,
    archiveCompleted: (made) => finish.archiveCompletedPlan(context, { messageId: "m1", submittedBy: PERSON }, made),
    closeByPerson: (made) => conversations.archiveSessionWorkPlan("session-1", {
      expectedProgressRevision: made.progressRevision, expectedRevision: made.revision, vibe64User: PERSON
    }),
    head: () => git(source, ["log", "-1", "--format=%H %s"]),
    headFiles: () => git(source, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])
  };
}

const PASS_PLAN = `# Security pass

- [x] 1. Guard the app
`;

test("Vibe64 archiving a completed pass plan has Genesis record the pass in a commit of its own, once", async (t) => {
  const f = await sessionWithPlans(t);
  const guarded = await git(f.source, ["rev-parse", "HEAD"]);
  const made = await f.plan(PASS_PLAN, { pass: SECURITY });

  assert.equal(await f.archiveCompleted(made), true);

  assert.deepEqual(f.asked, [{ projectRoot: f.source, pass: SECURITY }]);
  assert.equal(await git(f.source, ["log", "-1", "--format=%s"]), `Pass finished: Security pass at ${guarded.slice(0, 7)}`);
  assert.equal(await git(f.source, ["rev-parse", "HEAD^"]), guarded);
  assert.equal(await f.headFiles(), "genesis/passes.json", "the record commit holds the record alone");
  assert.deepEqual(JSON.parse(await readFile(path.join(f.source, "genesis/passes.json"), "utf8")), {
    "security-pass": { lastRun: "2026-12-13T09:30:00Z" }
  });
  assert.equal(await readFile(path.join(f.source, "draft.txt"), "utf8"), "not committed\n", "work not committed stays as it was");
  assert.match(f.notices.at(-1), /^Completed plan archived: .*Pass finished: Genesis recorded it in a commit of its own/su);
  const [archived] = (await manageWorkPlan(f.context, { operation: "history" }, "user")).history;
  assert.deepEqual((await readPlanFinish(f.context, archived.id)).recorded, ["security-pass"]);

  // The plan is handled: asking again changes nothing.
  assert.equal(await f.work.finishArchivedPlan(f.context, { id: archived.id, completed: true, pass: SECURITY }), null);
  assert.equal(f.asked.length, 1);
});

test("the person closing a completed pass plan finishes the pass too", async (t) => {
  const f = await sessionWithPlans(t);
  const made = await f.plan(PASS_PLAN, { pass: SECURITY });

  const closed = await f.closeByPerson(made);

  assert.equal(closed.ok, true, closed.error);
  assert.match(closed.notice, /^Archived “Security pass”\. .* Pass finished: Genesis recorded it/su);
  assert.match(await f.head(), / Pass finished: Security pass at /u);
  assert.equal(closed.archivedPlan, undefined, "the archive's own identity stays on the server");
});

test("a completed plan that ran no pass makes no record commit", async (t) => {
  const f = await sessionWithPlans(t);
  const head = await f.head();

  // A plan with no pass ledger ran no pass to ask Genesis about, a `Deep run:` line or not.
  await f.archiveCompleted(await f.plan("# Tidy the inbox\n\n- [x] Sort messages by date\n"));
  await f.archiveCompleted(await f.plan("# Bookings\n\nDeep run: Review the bookings pages deeply.\n\n- [x] Part 1\n  Files: `app.txt`\n"));
  // Genesis says a ledger's id is no pass of the project's: nothing changes.
  await f.archiveCompleted(await f.plan("# Bookings\n\n- [x] 1. Review the bookings pages\n", { pass: "bookings" }));

  assert.deepEqual(f.asked.map(({ pass }) => pass), ["bookings"]);
  assert.equal(await f.head(), head);
  const { history } = await manageWorkPlan(f.context, { operation: "history" }, "user");
  for (const archived of history) {
    const { recorded, commit } = await readPlanFinish(f.context, archived.id);
    assert.deepEqual({ recorded, commit }, { recorded: [], commit: null });
  }
});

// Inside a running Master pass, Genesis records the Master pass's passes itself at its end (its run log's seen-through
// commits), so archiving one of its pass plans declares nothing finished; outside one, the pass is recorded once.
test("archiving a completed pass plan inside a running Master pass asks Genesis nothing", async (t) => {
  const f = await sessionWithPlans(t);
  const head = await f.head();
  const masterPass = { messageId: "m1", task: "master-pass", status: "working", submittedBy: PERSON };

  assert.equal(await f.finish.archiveCompletedPlan(f.context, masterPass, await f.plan(PASS_PLAN, { pass: SECURITY })), true);

  assert.deepEqual(f.asked, []);
  assert.equal(await f.head(), head, "no record commit");
  assert.doesNotMatch(f.notices.at(-1), /Pass finished/u);
  assert.equal(await readWorkPlan(f.context), null, "the plan is archived all the same");

  await f.archiveCompleted(await f.plan(PASS_PLAN, { pass: SECURITY }));
  assert.deepEqual(f.asked.map(({ pass }) => pass), [SECURITY], "outside a Master pass, recorded once");
});

test("a pass plan waiting for the person that they close before it completes asks Genesis nothing", async (t) => {
  const f = await sessionWithPlans(t);
  const head = await f.head();
  const made = await f.plan(PASS_PLAN.replace("- [x]", "- [ ]"), { completed: false, pass: SECURITY });
  await writePlanState(f.context, {
    on: true, phase: "building", at: new Date().toISOString(),
    waiting: planWaiting({ kind: "ended", why: "you stopped the AI's turn", message: "You pressed Stop." })
  });
  assert.equal((await readPlanState(f.context)).waiting.kind, "ended");

  const closed = await f.closeByPerson(made);

  assert.equal(closed.ok, true, closed.error);
  assert.deepEqual(f.asked, []);
  assert.equal(await f.head(), head);
  assert.doesNotMatch(closed.notice, /Pass finished/u);
});

test("the record commit says what the pass's work was: the commit message the session's AI recorded for it, Genesis's line last", async (t) => {
  const f = await sessionWithPlans(t);
  const guarded = await git(f.source, ["rev-parse", "HEAD"]);
  const story = "Guard the app\n\nEvery page checks the person's role before it answers.";
  await f.work.recordSessionSaveMessage("session-1", { message: story, vibe64User: PERSON });
  assert.ok(f.metadata.get("session_save_message"), "the AI's message is recorded for the work as it is");

  await f.archiveCompleted(await f.plan(PASS_PLAN, { pass: SECURITY }));

  assert.equal(await git(f.source, ["log", "-1", "--format=%B"]), `${story}\n\nPass finished: Security pass at ${guarded.slice(0, 7)}`);
  assert.equal(await git(f.source, ["rev-parse", "HEAD^"]), guarded);
  assert.equal(await f.headFiles(), "genesis/passes.json");
  assert.equal(f.metadata.has("session_save_message"), false, "the message is spent: the next Save names the work after it");
});
