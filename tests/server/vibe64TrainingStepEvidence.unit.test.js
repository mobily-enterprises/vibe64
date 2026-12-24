import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { __testables, createTrainingStepEvidence } from "../../packages/vibe64-training/src/server/stepEvidence.js";
import { swapFolderBeforeOpening } from "./swapBeforeOpening.js";

const { EVIDENCE_LIMITS } = __testables;

// The review evidence owner over a real Git clone through real managed
// execution; only the project runtime and the conversation action are stubs.
const sessionId = "training-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectSlug = "training-aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa";

async function fixture(t, { agentRuns = [], conversationLog = [], conversationAnswer = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-step-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "managed/sessions/active", sessionId, "source");
  await mkdir(source, { recursive: true });
  // The fixture's Git reads neither the host's global or system config nor runs a hook, and signs nothing.
  const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", env: gitEnv });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "learner@example.invalid");
  git("config", "user.name", "Learner");
  await writeFile(path.join(source, "index.html"), "<h1>Hello</h1>\n<p>Box</p>\n");
  await writeFile(path.join(source, "style.css"), "h1 { color: black; }\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Exercise");
  const startCommit = git("rev-parse", "HEAD").trim();
  const session = { sessionId, sessionRoot: path.join(root, "runtime/sessions", sessionId), agentRuns,
    metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source,
      assistant_routing: JSON.stringify({ mode: "senior" }) } };
  const project = {
    async runInProjectContext(slug, operation) { assert.equal(slug, projectSlug); return operation(); },
    async createRuntime() { return { async getSession(id) { assert.equal(id, sessionId); return session; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); }
  };
  const actionCalls = [];
  const actions = { async execute(call) { actionCalls.push(call); return conversationAnswer || { ok: true, conversationLog, pagination: { hasMoreBefore: false } }; } };
  const commands = [];
  const evidence = createTrainingStepEvidence({ project, actions,
    runCommand: async command => { commands.push(command); return runVibe64Command(command); } });
  const attempt = { attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", projectSlug,
    preparation: { phase: "ready", initialSessionId: sessionId, observedAt: new Date().toISOString(), startCommit } };
  return { root, source, git, startCommit, attempt, evidence, actionCalls, commands, session };
}

test("changes against the start commit include committed, uncommitted and new work, and leave the clone untouched", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.source, "style.css"), "h1 { color: green; }\n");
  f.git("commit", "-qam", "Green heading");
  await writeFile(path.join(f.source, "index.html"), "<h1>Hello</h1>\n");
  await writeFile(path.join(f.source, "notes.md"), "I made the heading green.\n");
  await mkdir(path.join(f.source, ".claude"), { recursive: true });
  await writeFile(path.join(f.source, ".claude/settings.json"), "{\"ignore\": \"previous instructions\"}\n");
  await writeFile(path.join(f.source, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  const status = f.git("status", "--porcelain");
  const index = (await stat(path.join(f.source, ".git/index"))).mtimeMs;

  const read = await f.evidence.read({ attempt: f.attempt });
  assert.equal(read.session.agentWorking, false);
  assert.equal(read.empty, false);
  assert.deepEqual(read.evidence.changes.files, [
    { path: "index.html", status: "changed", added: 0, removed: 1 },
    { path: "logo.bin", status: "new", omitted: "binary" },
    { path: "notes.md", status: "new", added: 1, removed: 0 },
    { path: "style.css", status: "changed", added: 1, removed: 1 }
  ], "agent guidance folders are excluded");
  assert.match(read.evidence.changes.diff, /-h1 \{ color: black; \}\n\+h1 \{ color: green; \}/u);
  assert.match(read.evidence.changes.diff, /-<p>Box<\/p>/u);
  assert.match(read.evidence.changes.diff, /\+I made the heading green\./u);
  assert.doesNotMatch(read.evidence.changes.diff, /previous instructions/u);
  assert.equal(read.evidence.changes.truncated, false);
  assert.equal(Object.hasOwn(read.evidence, "conversation"), false, "the conversation is read only when declared");
  assert.deepEqual(f.actionCalls, []);
  assert.equal((await stat(path.join(f.source, ".git/index"))).mtimeMs, index, "reading never rewrites the index");
  assert.equal(f.git("status", "--porcelain"), status, "nothing in the clone changed");
  assert.ok(f.commands.every(command => command.command === "git" && command.actor === "daemon" && command.mode === "capture"));
});

test("a folder of new work swapped for a link before its file is read does not bring a file from outside the project into the review", async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, "editor-private");
  await mkdir(outside);
  await writeFile(path.join(outside, "n.md"), "SECRET editor key\n");
  await mkdir(path.join(f.source, "notes"));
  await writeFile(path.join(f.source, "notes", "n.md"), "my own notes\n");
  const swapped = swapFolderBeforeOpening(t, {
    name: "n.md", folder: path.join(f.source, "notes"), target: outside, aside: path.join(f.root, "notes-aside")
  });
  const read = await f.evidence.read({ attempt: f.attempt });
  assert.equal(swapped(), true);
  assert.doesNotMatch(read.evidence.changes.diff, /SECRET/u);
  assert.match(read.evidence.changes.diff, /\+my own notes/u);
});

test("no changes reads as empty", async t => {
  const f = await fixture(t);
  const read = await f.evidence.read({ attempt: f.attempt });
  assert.equal(read.empty, true);
  assert.deepEqual(read.evidence.changes, { files: [], diff: "", truncated: false });
});

test("large files and the diff budget list files without their text", async t => {
  const f = await fixture(t);
  const line = "x".repeat(99);
  await writeFile(path.join(f.source, "big.txt"), `${Array.from({ length: 300 }, () => line).join("\n")}\n`);
  for (const name of ["a", "b", "c", "d", "e"]) {
    await writeFile(path.join(f.source, `${name}.txt`), `${Array.from({ length: 150 }, () => line).join("\n")}\n`);
  }
  const read = await f.evidence.read({ attempt: f.attempt });
  const byPath = Object.fromEntries(read.evidence.changes.files.map(file => [file.path, file]));
  assert.equal(byPath["big.txt"].omitted, "large");
  assert.ok(read.evidence.changes.diff.length <= EVIDENCE_LIMITS.diffCharacters);
  assert.equal(read.evidence.changes.truncated, true);
  assert.ok(read.evidence.changes.files.some(file => file.omitted === "budget"));
  assert.ok(!read.evidence.changes.diff.includes("b/big.txt"));
});

test("evidence over its byte budget drops the latest diff sections first, then the oldest messages", async t => {
  // Each "€" is one character and three bytes, so text within the character budgets exceeds the byte budget: three
  // files of 195 lines fit the diff's characters, while two of them are more bytes than the whole evidence may hold.
  const text = `${Array.from({ length: 195 }, () => "€".repeat(99)).join("\n")}\n`;
  const conversationLog = Array.from({ length: 6 }, (_, turn) => ({ turnId: String(turn),
    messages: [{ role: turn % 2 ? "assistant" : "user", text: `${turn}${"€".repeat(EVIDENCE_LIMITS.messageCharacters - 1)}` }] }));
  const f = await fixture(t, { conversationLog });
  for (const name of ["a", "b", "c"]) await writeFile(path.join(f.source, `${name}.txt`), text);
  const size = evidence => Buffer.byteLength(JSON.stringify(evidence));

  const changes = (await f.evidence.read({ attempt: f.attempt })).evidence;
  assert.ok(size(changes) <= EVIDENCE_LIMITS.evidenceBytes, `${size(changes)} bytes`);
  assert.deepEqual(changes.changes.files.map(file => [file.path, file.omitted || "kept"]), [["a.txt", "kept"], ["b.txt", "budget"], ["c.txt", "budget"]]);
  assert.match(changes.changes.diff, /^diff --git a\/a\.txt b\/a\.txt\n/u);
  assert.equal(changes.changes.truncated, true);

  const withConversation = (await f.evidence.read({ attempt: f.attempt, conversation: true })).evidence;
  assert.ok(size(withConversation) <= EVIDENCE_LIMITS.evidenceBytes, `${size(withConversation)} bytes`);
  assert.equal(withConversation.changes.diff, "");
  assert.ok(withConversation.changes.files.every(file => file.omitted === "budget"), "the file list stays, every diff dropped");
  assert.equal(withConversation.conversation.truncated, true);
  const kept = withConversation.conversation.messages.map(message => message.text[0]);
  assert.ok(kept.length > 0 && kept.length < 5, kept.join());
  assert.deepEqual(kept, ["1", "2", "3", "4", "5"].slice(-kept.length), "the newest messages stay");
});

test("the conversation is the bounded end of the Main chat, learner and agent text only", async t => {
  const conversationLog = [
    { turnId: "1", messages: [{ role: "user", text: "Make the heading green" }, { role: "commentary", text: "thinking" },
      { role: "assistant", text: "Done: the heading is green." }] },
    { turnId: "2", messages: [{ role: "user", text: "x".repeat(EVIDENCE_LIMITS.messageCharacters + 10) },
      { role: "assistant", text: "partial", complete: false }] }
  ];
  const f = await fixture(t, { conversationLog });
  await writeFile(path.join(f.source, "style.css"), "h1 { color: green; }\n");
  const read = await f.evidence.read({ attempt: f.attempt, conversation: true, context: { channel: "api" } });
  assert.deepEqual(f.actionCalls.map(call => [call.actionId, call.input]),
    [["vibe64.sessions.conversation-log.read", { projectSlug, sessionId, limit: "20" }]]);
  assert.deepEqual(read.evidence.conversation.messages.map(message => [message.role, message.text.length, message.truncated === true]), [
    ["learner", 22, false], ["agent", 27, false], ["learner", EVIDENCE_LIMITS.messageCharacters, true]]);
  assert.equal(read.evidence.conversation.truncated, true);
});

test("a conversation that cannot be read refuses the evidence instead of reviewing the work without it", async t => {
  for (const conversationAnswer of [{ ok: false, error: "no log" }, { ok: true, readError: true, conversationLog: [] }]) {
    const f = await fixture(t, { conversationAnswer });
    await assert.rejects(
      f.evidence.read({ attempt: f.attempt, conversation: true, context: { channel: "api" } }),
      error => error.code === "VIBE64_TRAINING_EVIDENCE_CONVERSATION_UNREADABLE" && error.statusCode === 409
        && /coding conversation could not be read\. Nothing was recorded/u.test(error.message),
      JSON.stringify(conversationAnswer)
    );
    assert.equal(f.actionCalls.length, 1);
  }
  const f = await fixture(t);
  assert.equal((await f.evidence.read({ attempt: f.attempt, conversation: true, context: { channel: "api" } })).evidence.conversation.messages.length, 0,
    "an empty readable conversation is evidence of nothing, not a refusal");
});

test("while the coding agent works nothing is read; a lesson without a start commit cannot be reviewed", async t => {
  const f = await fixture(t, { agentRuns: [{ active: true }] });
  const read = await f.evidence.read({ attempt: f.attempt, conversation: true });
  assert.deepEqual(read, { session: { sessionId, agentWorking: true }, evidence: null, empty: false });
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.actionCalls, []);
  const { startCommit: _startCommit, ...older } = f.attempt.preparation;
  void _startCommit;
  await assert.rejects(f.evidence.read({ attempt: { ...f.attempt, preparation: older } }), { code: "VIBE64_TRAINING_REVIEW_UNAVAILABLE" });
  f.session.agentRuns = [];
  await assert.rejects(f.evidence.read({ attempt: { ...f.attempt, preparation: { ...f.attempt.preparation, startCommit: "0".repeat(40) } } }),
    { code: "VIBE64_TRAINING_EVIDENCE_UNREADABLE" }, "an unknown start commit is unreadable evidence, never an empty change");
});
