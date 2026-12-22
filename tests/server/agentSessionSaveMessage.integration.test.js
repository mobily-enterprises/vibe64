// The Save integration tests of the commit message the AI records (vibe64-helper session save-message), and of one an
// in-process caller names, over the real Save of agentSessionSaveFixture.js; agentSessionSave.integration.test.js holds
// the rest. Two files, so each runs within its time budget beside the other (23 Dec 2026: one file of nine real
// Saves and Updates, each a dozen session work child processes, ran 47-58 s alone against its 60 s).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { sessionSaveInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import { PERSON, bounded, twoSessions } from "./agentSessionSaveFixture.js";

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
