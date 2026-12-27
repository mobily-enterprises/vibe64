import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runVibe64AgentWriteExclusive } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { MAIN_CHAT_NOTE_METADATA_KEY } from "../../packages/vibe64-terminals/src/server/mainChatNote.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";
import { git } from "./connectedCopiesTestHelpers.js";
import { fixture as routingFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { startPlan } from "../fixtures/assistantPlanFlow.js";
import { manageWorkPlan, readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PLAN_WAITING_WHY, planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { readSourceState } from "../../packages/vibe64-terminals/src/server/planSourceChanges.js";
import { PERSON, bounded, short, twoSessions } from "./agentSessionSaveFixture.js";

test("two sessions of a project with no GitHub coordinate through its main: each saves its finished stage itself, the other updates onto it", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const initial = await p.canonical("main");
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");

  // Alpha's AI finished and checked a stage of its plan, and saves it from inside its own turn. Routing dispatches
  // the turn under the agent-write lock and releases it once the AI accepts the message.
  await writeFile(path.join(alpha.sourcePath, "feature.txt"), "alpha's finished stage\n");
  assert.equal((await runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "accepted", { operation: "assistant-operation" })).acquired, true);
  // Outside a turn of its own the AI's Save refuses and saves nothing, so the Save below ran inside alpha's turn; that
  // turn runs until the test ends it, so its answer arrived while the turn ran (Save waits for no turn's end).
  const outsideTurn = await p.helpers.alpha(["save", "--json"]);
  assert.deepEqual([outsideTurn.code, outsideTurn.json.code], [1, "vibe64_agent_session_save_no_turn"]);
  assert.equal(await p.canonical("main"), initial);
  alpha.agentRuns = [{ active: true }];
  const saved = await p.helpers.alpha(["save", "--json"]);
  alpha.agentRuns = [];

  assert.equal(saved.code, 0, saved.stderr || saved.stdout);
  const alphaCommit = await p.canonical("main");
  assert.notEqual(alphaCommit, initial);
  assert.deepEqual(
    [saved.json.status, saved.json.repositories, saved.json.savedFiles, saved.json.onSavedVersion],
    ["saved", [{ name: "this session", commit: short(alphaCommit) }], ["feature.txt"], true]
  );
  assert.match(saved.json.next, /Tell the other sessions you are working with \(vibe64-helper session message-project\)/u);
  assert.equal(await p.canonicalFile("feature.txt"), "alpha's finished stage");
  // The command's answer told the AI: no steer interrupts the command waiting for it, and no note waits either.
  assert.deepEqual(p.steers, []);
  assert.equal(alpha.metadata[MAIN_CHAT_NOTE_METADATA_KEY], undefined);
  assert.equal((await runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "free", { operation: "assistant-operation" })).acquired, true,
    "Save released alpha's agent-write lock");
  // Saved work is not saved twice.
  alpha.agentRuns = [{ active: true }];
  const again = await p.helpers.alpha(["save", "--json"]);
  alpha.agentRuns = [];
  assert.deepEqual([again.code, again.json.status], [1, "nothing_to_save"]);

  // Beta's update check, which the project's update probe runs once main moves, finds it behind alpha's save.
  assert.equal(beta.metadata.canonical_commit, alphaCommit, "alpha's Save told beta where main is now");
  await p.repositoryUpdates.checkSessionUpdates("beta", { force: true });
  const status = await p.helpers.beta(["status", "--json"]);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(
    [status.json.repository.updateFirst.reason, status.json.repository.updateFirst.behind, status.json.repository.updateFirst.canonicalCommit],
    ["behind", 1, alphaCommit]
  );
  // Alpha's Save recorded itself as the saver, so beta's status names alpha's session by its name.
  assert.equal(status.json.repository.updateFirst.incomingVersions[0].savedBy, "Passes");
  assert.equal(status.json.tools.save, "vibe64-helper session save");

  // Beta's AI tries to save before updating: Save itself refuses, and the answer names the Update.
  beta.agentRuns = [{ active: true }];
  const early = await p.helpers.beta(["save", "--json"]);
  assert.deepEqual([early.code, early.json.status, early.json.code], [1, "update_first", "vibe64_session_save_update_required"]);
  // Through the real Save: how many newer versions, when, which session saved them and how many files, then the fix.
  assert.match(early.json.message, new RegExp("^Not saved: Main has 1 newer saved version \\((just now|1 minute ago), " +
    "from the Passes session, 1 file\\)\\. Update this session to take it in \\(your unsaved work stays\\), then Save\\.$", "u"));
  assert.match(early.json.next, /^Run vibe64-helper session update, which keeps this session's unsaved work,/u);
  assert.match(early.json.next, /never offer the person a merge/u);
  assert.equal(await p.canonical("main"), alphaCommit, "a refused Save publishes nothing");

  const updated = await p.helpers.beta(["update", "--json"]);
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);
  assert.deepEqual([updated.json.status, updated.json.changedFiles], ["updated", ["feature.txt"]]);
  assert.equal(await readFile(path.join(beta.sourcePath, "feature.txt"), "utf8"), "alpha's finished stage\n");
  assert.equal(await readFile(path.join(beta.sourcePath, "beta-notes.txt"), "utf8"), "beta's own work\n");

  const betaSaved = await p.helpers.beta(["save", "--json"]);
  beta.agentRuns = [];
  assert.equal(betaSaved.code, 0, betaSaved.stderr || betaSaved.stdout);
  const betaCommit = await p.canonical("main");
  assert.deepEqual([betaSaved.json.repositories[0].commit, betaSaved.json.savedFiles], [short(betaCommit), ["beta-notes.txt"]]);
  assert.equal(await git(beta.sourcePath, ["rev-parse", `${betaCommit}^`]), alphaCommit, "beta's save builds on alpha's");
  assert.equal(await p.canonicalFile("feature.txt"), "alpha's finished stage");
  assert.equal(await p.canonicalFile("beta-notes.txt"), "beta's own work");
  assert.equal(alpha.metadata.canonical_commit, betaCommit, "and alpha is told in turn");
});

test("while automatic save is off the command saves nothing, through the real Save", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  const initial = await p.canonical("main");
  alpha.metadata.assistant_routing = JSON.stringify({ mode: "auto", autoSave: false });
  await writeFile(path.join(alpha.sourcePath, "feature.txt"), "unsaved\n");
  alpha.agentRuns = [{ active: true }];

  const refused = await p.helpers.alpha(["save", "--json"]);

  assert.deepEqual([refused.code, refused.json.status, refused.json.code], [1, "not_allowed", "vibe64_agent_session_save_off"]);
  assert.equal(await p.canonical("main"), initial);
  assert.equal(await p.runtime.store.readBackgroundTask("alpha", "save-work"), null, "no Save started");
});

test("a person's Save while the session's turn runs, through the real Save, is not the turn's change: no plan check and no Senior's review follow its commit", async (t) => {
  const p = await twoSessions(t, { first: "session-1" });
  const session = p.sessions["session-1"];
  const { source_kind, source_path, source_path_authority } = session.metadata;
  // The session's Main chat routing, sharing the service's registry of the writes that run while the AI works.
  const f = await routingFixture(t, { mode: "senior" }, { readyPlan: false, writes: p.state.writesWhileAssistantWorks,
    sourceMetadata: { source_kind, source_path, source_path_authority } });
  await manageWorkPlan(f.context, { operation: "new", text: "# Contact threads\n\n- [ ] Store contact threads\n" }, "senior",
    { sourceState: () => readSourceState(f.context.session) });
  // An earlier turn's work, not saved yet; the turn implementing the plan starts.
  await writeFile(path.join(session.sourcePath, "feature.txt"), "an earlier turn's work\n");
  await f.service.send("session-1", { messageId: "request-1", message: "Build the contact threads", submissionKind: "send" }, f.context);
  // Asked to build it, the turn starts the plan first (plan start).
  await startPlan(f);
  // The person saves while the turn runs: the real Save commits that work and publishes it.
  session.agentRuns = [{ active: true }];
  const saved = await bounded(p.work.saveToCurrentDestination("session-1", { vibe64User: PERSON }), "the person's Save");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalFile("feature.txt"), "an earlier turn's work");
  // The turn changes nothing itself, asks the person a numbered question, reports its outcome on the plan and ends.
  await reportOutcome(f, "wait", { involved: true, explanation: "Which store should the threads use?", waitsFor: "your answer to question 1" });
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().messageId, text: "Build the contact threads" },
    messages: [{ role: "assistant", text: "[1] Which store should the threads use?\nPossible answers:\n- Redis\n- PostgreSQL" }] }];
  session.agentRuns = [];
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } },
    f.context);
  // The simple plan machine (7 Dec 2026): the turn that asked leaves the plan on in Building, waiting for the person's
  // answer (15 Dec 2026), and its request ends; nothing else runs, so the Save's commit started no plan check and no
  // Senior's review.
  assert.equal(f.sends.length, 1, "the Save's commit is not the turn's change");
  const record = await readPlanState(f.context);
  assert.deepEqual([planRunState(record), record.on, record.phase, record.waiting.kind, record.waiting.why],
    ["waiting", true, "building", "question", PLAN_WAITING_WHY.question]);
});

// The owner, 13 Dec 2026: a pass is finished when its completed plan is archived, and its work stays a commit of its own
// on main whenever the person saves, its record after it (F83, 27 Dec 2026). Automatic save runs the ordinary Update first when main has newer saved work, and
// Update keeps the pass's record a commit of its own, so the Save after it still splits there.
test("automatic save behind main updates, then saves a finished pass's work as a commit of its own and the later work as the next", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const commit = async (source, file, text, message) => {
    await mkdir(path.dirname(path.join(source, file)), { recursive: true });
    await writeFile(path.join(source, file), text);
    await git(source, ["add", file]);
    await git(source, ["commit", "-m", message]);
  };
  // Alpha's pass: its work, the record Genesis committed when its plan was archived, then work after it.
  await commit(alpha.sourcePath, "guard.txt", "guarded\n", "Guard the app");
  await commit(alpha.sourcePath, "genesis/passes.json", "{\"security-pass\":{}}\n", "Guard the app\n\nPass finished: Security pass at 1a2b3c4");
  await writeFile(path.join(alpha.sourcePath, "later.txt"), "after the pass\n");
  // Beta saved meanwhile, so alpha is behind main.
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");
  assert.equal((await bounded(p.work.saveToCurrentDestination("beta", { vibe64User: PERSON }), "beta's Save")).ok, true);
  const betaCommit = await p.canonical("main");

  let saveAfterPlan;
  createSessionsService({
    project: { ...p.project, createRuntime: p.project.createRuntimeWithoutSource },
    terminals: { ...p.terminals, setPlanCompleted(handler) { saveAfterPlan = handler; } }
  });
  const note = await bounded(saveAfterPlan("alpha", { submittedBy: PERSON }), "alpha's automatic save");

  assert.equal(note, "Updated this session onto the newer saved work, then saved automatically.");
  const commits = (await p.canonicalGit(["rev-list", "--reverse", `${betaCommit}..main`])).split("\n");
  const saved = await Promise.all(commits.map(async (id) => ({
    message: await p.canonicalGit(["log", "-1", "--format=%B", id]),
    files: (await p.canonicalGit(["diff-tree", "--no-commit-id", "--name-only", "-r", id])).split("\n").sort()
  })));
  assert.deepEqual(saved.map(({ files }) => files), [["guard.txt"], ["genesis/passes.json"], ["later.txt"]]);
  // The pass's work, then its record, which names that work's saved commit.
  assert.equal(saved[0].message, "Guard the app");
  assert.equal(saved[1].message, `Pass finished: Security pass at ${await p.canonicalGit(["rev-parse", "--short", commits[0]])}`);
  assert.equal(await p.canonicalFile("beta-notes.txt"), "beta's own work");
});
