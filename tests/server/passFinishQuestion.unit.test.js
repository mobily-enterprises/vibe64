import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { latestAssistantQuestionsAwaitingUserReply } from "../../packages/vibe64-runtime/src/shared/conversationQuestions.js";
import { decisionsTaken, openLaterItems } from "../../packages/vibe64-terminals/src/server/passLater.js";

// The chat's answer controls read the question the person can still answer: the AI's own, or a finished pass's, which
// Vibe64 asks in its finish notice (passLater.js), and no other notice of Vibe64's.
const FINISH = "Security pass finished.\n\nLeft for later:\n- Rotate the key\n\n[1] Make a plan for these later items?\n" +
  "Possible answers:\n- Make a plan for these\n- Not now";
import { recordChildProcessStarts } from "./childProcessStarts.js";

const finish = { turnId: "t-1", system: { messageId: "assistant-pass-finished:pass-1", text: FINISH } };
const AI_QUESTION = "One thing first.\n\n[1] Which density?\nPossible answers:\n- Compact\n- Comfortable";

test("a finished pass's notice asks its question until the person answers or the AI says more", () => {
  assert.equal(latestAssistantQuestionsAwaitingUserReply([finish]), FINISH);
  assert.equal(latestAssistantQuestionsAwaitingUserReply([finish, { turnId: "t-2", user: { text: "[1] Not now" } }]), "",
    "an answer closes it");
  assert.equal(latestAssistantQuestionsAwaitingUserReply([finish, { turnId: "t-2", assistant: { text: "Noted." } }]), "",
    "later words of the AI's close it");
});

test("the AI's own open question wins over a finish's, and any other notice asking is ignored", () => {
  assert.equal(latestAssistantQuestionsAwaitingUserReply([finish, { turnId: "t-2", assistant: { text: AI_QUESTION } }]), AI_QUESTION);
  const other = { turnId: "t-1", system: { messageId: "assistant-plan-check:pass-1", text: "[1] Shall I go on?\nPossible answers:\n- Yes\n- No" } };
  assert.equal(latestAssistantQuestionsAwaitingUserReply([other]), "", "only a finished pass's notice asks");
});

test("Decisions taken are read only under their own heading, its - items up to the next heading, Later or a paragraph", () => {
  const report = (body) => `Done.\n\n${body}`;
  assert.deepEqual(decisionsTaken(report("## Decisions taken\n- Kept the old export\n- Left the README\n\n## Later\n- Rotate the key")),
    ["Kept the old export", "Left the README"]);
  assert.deepEqual(decisionsTaken(report("Decisions taken:\n- Kept the old export\n\n- Left the README\nLater:\n- x")),
    ["Kept the old export", "Left the README"], "a blank line between items keeps reading");
  assert.deepEqual(decisionsTaken(report("**Decisions taken**\n- Kept the old export\n\nThat is all.\n- Not a decision")),
    ["Kept the old export"], "a paragraph after a blank line ends them");
  assert.deepEqual(decisionsTaken(report("Decisions taken: none\n\n- Not a decision")), []);
  assert.deepEqual(decisionsTaken(report("I made no decisions taken lightly.\n- Not a decision")), [],
    "only a line that starts with Decisions taken names them");
});

// The Passes panel counts genesis/later.md's items in Git's own directory (Genesis 1.12.2): of a clone's plain `.git`
// folder, or of the worktree a `.git` file's `gitdir:` line names, read without starting Git (every Passes read asks it).
test("the Passes count is later.md's items, in a clone's .git folder or a worktree's git dir, read with no Git process", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-later-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const later = "# Later\n\n- Rotate the key — deferred because only the person holds it — src/pay.js:12 (security pass, 2026-12-28)\n" +
    "- Confirm the sender — deferred because it needs DNS — src/mail.js:40 (security pass, 2026-12-28)\nNot an item\n";
  const clone = path.join(root, "clone");
  await mkdir(path.join(clone, ".git", "genesis"), { recursive: true });
  await writeFile(path.join(clone, ".git", "genesis", "later.md"), later);
  const worktree = path.join(root, "worktree");
  const gitDir = path.join(root, "main", ".git", "worktrees", "w1");
  await mkdir(path.join(gitDir, "genesis"), { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  await writeFile(path.join(gitDir, "genesis", "later.md"), later);
  const relative = path.join(root, "relative");
  await mkdir(relative, { recursive: true });
  await writeFile(path.join(relative, ".git"), `gitdir: ${path.relative(relative, gitDir)}\n`);
  const recorder = recordChildProcessStarts();
  t.after(() => recorder.stop());
  assert.equal(await openLaterItems(clone), 2);
  assert.equal(await openLaterItems(worktree), 2, "a worktree's own git dir");
  assert.equal(await openLaterItems(relative), 2, "a relative gitdir: line, from the worktree");
  assert.equal(await openLaterItems(path.join(root, "none")), 0);
  assert.deepEqual(recorder.starts, [], "no Git process");
});
