import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runVibe64AgentWriteExclusive } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { sessionSaveInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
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
  alpha.agentRuns = [{ active: true }];
  const saved = await p.helpers.alpha(["save", "--json"]);
  const turnStillRunning = alpha.agentRuns.length > 0;
  alpha.agentRuns = [];

  assert.equal(saved.code, 0, saved.stderr || saved.stdout);
  assert.equal(turnStillRunning, true, "the answer arrived while alpha's turn was running");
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

// A caller in the server's own process (a check that saves the session it pinned) names its commit itself: the
// commit's message is exactly the one given, trimmed, and no AI is asked to name it. Without one, Save names it as
// before. A message that is not one or more lines of at most 2000 characters without NUL is refused before anything,
// and Save's action input, which its route and the assistant's tool go through, refuses the field.
test("a Save an in-process caller names is committed with exactly its message and no AI naming it, and an invalid one is refused", async (t) => {
  const destinationReview = { branch: "main", mode: "managed_git", repository: "project", sessionId: "alpha" };
  const actionInput = { destinationReview, sessionId: "alpha" };
  assert.deepEqual(sessionSaveInputValidator.schema.create(actionInput).errors, {});
  assert.deepEqual(Object.keys(sessionSaveInputValidator.schema.create({ ...actionInput, commitMessage: "Named" }).errors),
    ["commitMessage"]);
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const shared = path.join(p.sessions.alpha.sourcePath, "shared.txt");
  const before = await p.canonical("main");
  await writeFile(shared, "named by its caller\n");
  for (const commitMessage of ["", " \n ", "a\0b", "x".repeat(2001), 42, null]) {
    const refused = await bounded(p.work.saveToCurrentDestination("alpha", { commitMessage, vibe64User: PERSON }),
      "the Save of an invalid message");
    assert.equal(refused.code, "vibe64_session_save_commit_message_invalid", JSON.stringify(commitMessage));
    assert.match(refused.error, /commitMessage/u);
  }
  assert.equal(await p.canonical("main"), before, "an invalid message saved nothing");
  const message = "Release check: the lock pins public 6b7a1c878ff6\n\nstarted by owner at 2026-11-27T11:42:00.000Z: \"FINAL3\"";
  const named = await bounded(p.work.saveToCurrentDestination("alpha", { commitMessage: `  ${message}\n`, vibe64User: PERSON }),
    "the named Save");
  assert.equal(named.ok, true, named.error);
  assert.equal(await p.canonicalMessage("main"), message);
  assert.deepEqual(asked, [], "no AI was asked to name it");
  await writeFile(shared, "named by Save\n");
  const unnamed = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the unnamed Save");
  assert.equal(unnamed.ok, true, unnamed.error);
  assert.notEqual(asked.length, 0, "without a message Save asks its AI to name it");
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
});

// The session's AI, which found and fixed what it saves, records the commit's story with `vibe64-helper session
// save-message` once its work is final; whichever way Save then starts, it commits that message word for word and no
// Helper names it. A generic or malformed message is refused as the Helper's subject is, and records nothing. Once
// saved, the message is spent: the next Save, of work with no message (a person's own edit), falls back to the Helper.
test("a Save after the session's AI recorded its message commits it word for word; without one the Helper names it", async (t) => {
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const { alpha } = p.sessions;
  for (const [message, pattern] of [
    ["Save work", /subject is generic/u],
    ["Update files\n\nSymptom: none.", /subject is generic/u],
    ["Fix the helper's PATH\nSymptom: no blank line.", /one blank line/u],
    ["Fix the helper's PATH\n\nSymptom: \u0007 bell.", /without control characters/u],
    ["\"Fix the helper's PATH\"", /subject is wrapped in quotes/u],
    ["x".repeat(73), /subject is 73 characters; at most 72/u]
  ]) {
    const refused = await p.helpers.alpha(["save-message"], message);
    assert.equal(refused.code, 1, message);
    assert.match(refused.stderr, pattern, message);
  }
  assert.equal(alpha.metadata.session_save_message, undefined, "a refused message records nothing");
  assert.match((await p.helpers.alpha(["save-message", "--show"])).stdout, /^No commit message is recorded/u);

  const story = [
    "Give commands started through the session helper the session's tool PATH",
    "",
    "Symptom: tests fail with \"Command failed with ENOENT: git ... diff --name-only\".",
    "Cause: the test machine's PATH lacked the session's git, so spawning it failed.",
    "Class: every command started through the same helper; all now take the session",
    "PATH, and a search found no other place that builds its own.",
    "Guard: a test starts the helper with a stripped PATH and fails if git is missing."
  ].join("\n");
  const shared = path.join(alpha.sourcePath, "shared.txt");
  await writeFile(shared, "fixed by the session's AI\n");
  const recorded = await p.helpers.alpha(["save-message"], `\n${story}\n\n`);
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.equal((await p.helpers.alpha(["save-message", "--show"])).stdout, `${story}\n`);

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of the AI's message");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalMessage("main"), story);
  assert.deepEqual(asked, [], "no Helper was asked to name it");
  assert.equal(alpha.metadata.session_save_message, undefined, "the message is spent once saved");

  await writeFile(shared, "a person's own edit\n");
  const unnamed = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save without a message");
  assert.equal(unnamed.ok, true, unnamed.error);
  assert.notEqual(asked.length, 0, "without a message Save asks its Helper to name it");
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
});

// A recorded message describes only the work it was recorded on: Save compares the tree it commits with the one the
// message was recorded on. Work changed since (the AI went on, or the person edited a file) is not what the message
// says, so Save names the commit as it does without one, and its status line says the recorded message was older
// than the work. A message recorded before messages kept their work's tree is never used either.
test("a Save of work changed after the AI recorded its message does not use it, and says the message was older", async (t) => {
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const { alpha } = p.sessions;
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "the work the message describes\n");
  const recorded = await p.helpers.alpha(["save-message"], "Describe the first half of the work");
  assert.equal(recorded.code, 0, recorded.stderr);
  await writeFile(path.join(alpha.sourcePath, "later.txt"), "work done after the message was recorded\n");

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of later work");
  assert.equal(saved.ok, true, saved.error);
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
  assert.equal(await p.canonicalFile("later.txt"), "work done after the message was recorded");
  assert.notEqual(asked.length, 0, "Save asks its Helper to name it, as without a message");
  assert.equal(saved.recordedMessageOlder, true);
  assert.match(saved.operation.message, /^Session work was saved\.\nThe commit message recorded for this Save was older than the work, so it was not used\.$/u);
  assert.equal(alpha.metadata.session_save_message, undefined, "the record is cleared once Save saved");

  alpha.metadata.session_save_message = "Describe work in the record's earlier form";
  assert.match((await p.helpers.alpha(["save-message", "--show"])).stdout, /^No commit message is recorded/u);
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "a person's own edit\n");
  const unrecorded = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of an earlier record");
  assert.equal(unrecorded.ok, true, unrecorded.error);
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
  assert.equal(unrecorded.recordedMessageOlder, true);
});

// 21 Dec 2026, Genesis 2268fc4: the AI's save-message was refused and its Save, run straight after, committed a
// generated subject without a word. A refused message is never lost silently: Save says it named the commit itself, why
// the AI's message was refused, in its answer and in the chat's Save line.
test("a Save after the AI's message was refused names the commit itself and says why the message was refused", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "the work\n");
  const refused = await p.helpers.alpha(["save-message"], "x".repeat(81));
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr + refused.stdout, /subject is 81 characters; at most 72/u);
  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save after a refused message");
  assert.equal(saved.ok, true, saved.error);
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
  assert.match(saved.recordedMessageRefused, /subject is 81 characters; at most 72/u);
  assert.match(saved.operation.message, /Saved with a generated name: the commit message recorded for this Save was refused: its subject is 81 characters; at most 72\./u);
  // Once Save said so, the refusal is spent; a message recorded after it is used, with nothing to say.
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "more work\n");
  assert.equal((await p.helpers.alpha(["save-message"], "Describe more work")).code, 0);
  const next = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the next Save");
  assert.equal(await p.canonicalMessage("main"), "Describe more work");
  assert.equal(next.recordedMessageRefused, undefined);
});

// Issue #322, 16 Dec 2026: a Save behind main updates first, and Update brings other sessions' work into the session's
// tree. The session's own work is what it was, so the message recorded on it is still its commit's message.
test("a recorded message survives an Update that brings in other sessions' work, and describes the Save after it", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const story = "Explain how the editor starts";
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "the work the message describes\n");
  const recorded = await p.helpers.alpha(["save-message"], story);
  assert.equal(recorded.code, 0, recorded.stderr);
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");
  assert.equal((await bounded(p.work.saveToCurrentDestination("beta", { vibe64User: PERSON }), "beta's Save")).ok, true);
  const updated = await p.helpers.alpha(["update", "--json"]);
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "alpha's Save after its Update");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalMessage("main"), story);
  assert.notEqual(saved.recordedMessageOlder, true);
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
// on main whenever the person saves. Automatic save runs the ordinary Update first when main has newer saved work, and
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
  assert.deepEqual(saved.map(({ files }) => files), [["genesis/passes.json", "guard.txt"], ["later.txt"]]);
  assert.equal(saved[0].message, "Guard the app\n\nPass finished: Security pass at 1a2b3c4");
  assert.equal(await p.canonicalFile("beta-notes.txt"), "beta's own work");
});
