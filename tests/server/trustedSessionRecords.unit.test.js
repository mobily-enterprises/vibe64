import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import fsPromises, { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-trusted-records.js";
import { moveTrustedRecords } from "../../packages/vibe64-core/src/server/privateStores.js";
import {
  inTrustedRecordsFormerPlace,
  LATER_RECORD_MOVES,
  TRUSTED_SESSION_RECORDS
} from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { resolveGithubHomeForStoredActor } from "../../packages/vibe64-execution/src/server/credentialHomes.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { readGithubToken } from "../../packages/vibe64-terminals/src/server/codexGitCommandOperations.js";
import {
  recordSessionGitCommandActor,
  sessionGitCommandActorFromMetadata
} from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";
import { heldFolderPath } from "./heldFolderPath.js";

// Every session's AI runs as the editor's own account, so it can write whatever the editor keeps in the session's own
// folder. The records the editor trusts to pick a person, a credential or a permission are kept in the editor's
// private state instead (trustedSessionRecords.js), which every unit has hidden; sessionEscapesHost.unit.test.js proves
// on a real host that a unit can neither read nor write them there.

const MiB = 1024 * 1024;
const modeOf = async (target) => (await lstat(target)).mode & 0o777;
const exists = (target) => lstat(target).then(() => true, () => false);
const USER_MODE = { VIBE64_GITHUB_ACCOUNT_MODE: "user" };

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-trusted-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  return {
    root,
    store,
    systemRoot,
    projectRuntimeRoot,
    own: (sessionId, ...parts) => path.join(projectRuntimeRoot, "sessions", "active", sessionId, ...parts),
    trusted: (sessionId, ...parts) => path.join(systemRoot, "editor-private", "projects", "example", "sessions", sessionId, ...parts)
  };
}

test("the store keeps a session's trusted records in the editor's private state, and never reads one the session leaves in its own folder", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await f.store.writeMetadataValue("session-a", "session_git_command_actor_user_key", "alice");
  await f.store.writeMetadataValue("session-a", "label", "Shop");
  const record = f.trusted("session-a", "session_git_command_actor_user_key");
  assert.equal(await readFile(record, "utf8"), "alice\n");
  assert.equal(await modeOf(record), 0o600);
  assert.equal(await modeOf(path.dirname(record)), 0o700);
  assert.equal(await exists(f.own("session-a", "metadata", "session_git_command_actor_user_key")), false);
  assert.equal(await readFile(f.own("session-a", "metadata", "label"), "utf8"), "Shop\n");

  // The session's AI writes the name into its own folder, as it could before: nothing reads it.
  await writeFile(f.own("session-a", "metadata", "session_git_command_actor_user_key"), "mallory\n");
  await writeFile(f.own("session-a", "metadata", "created_by"), "mallory\n");
  assert.equal(await f.store.readMetadataValue("session-a", "session_git_command_actor_user_key"), "alice");
  const metadata = await f.store.readMetadata("session-a");
  assert.equal(metadata.session_git_command_actor_user_key, "alice");
  assert.equal(metadata.created_by, undefined);
  assert.equal(metadata.label, "Shop");
  // Removed from the private state, it is gone, whatever the session's folder holds.
  await f.store.deleteMetadataValue("session-a", "session_git_command_actor_user_key");
  assert.equal(await exists(record), false);
  assert.equal(await f.store.readMetadataValue("session-a", "session_git_command_actor_user_key"), "");
  assert.equal((await f.store.readMetadata("session-a")).session_git_command_actor_user_key, undefined);
});

// The people a session's commits may name (Terminals' codexGitCommandIdentity.js), which its push with the session's
// GitHub token may publish: an AI that wrote itself a name there could publish commits under anyone's.
test("the people a session's commits may name are the editor's own record: a list the session plants is never read, and the upgrade moves an earlier one", async (t) => {
  const f = await fixture(t);
  const alice = JSON.stringify([{ email: "alice@example.test", name: "Alice" }]);
  const mallory = JSON.stringify([{ email: "mallory@example.test", name: "Mallory" }]);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await f.store.writeMetadataValue("session-a", "session_git_identities", alice);
  assert.equal(await readFile(f.trusted("session-a", "session_git_identities"), "utf8"), `${alice}\n`);
  await writeFile(f.own("session-a", "metadata", "session_git_identities"), `${mallory}\n`);
  assert.equal(await f.store.readMetadataValue("session-a", "session_git_identities"), alice);
  // (Left beside the record, it would stop the upgrade below, which refuses a taken place.)
  await rm(f.own("session-a", "metadata", "session_git_identities"));
  // A session that recorded people before the move: the upgrade takes its list in by rename.
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-b" });
  await writeFile(f.own("session-b", "metadata", "session_git_identities"), `${alice}\n`);
  assert.equal(await f.store.readMetadataValue("session-b", "session_git_identities"), "");
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report: () => {} });
  assert.equal(await readFile(f.trusted("session-b", "session_git_identities"), "utf8"), `${alice}\n`);
  assert.equal(await exists(f.own("session-b", "metadata", "session_git_identities")), false);
  assert.equal(await f.store.readMetadataValue("session-b", "session_git_identities"), alice);
});

test("the person who last spoke is the session's GitHub actor, whose sign-in its GitHub commands read, and a speaker change switches it", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await f.store.writeMetadataValue("session-a", "github_repository", "example/shop");
  const runtime = { store: f.store };
  const speak = async (username) => {
    const recorded = await recordSessionGitCommandActor({
      env: USER_MODE,
      overwrite: true,
      reason: "codex-prompt",
      runtime,
      session: { sessionId: "session-a", metadata: await f.store.readMetadata("session-a") },
      sourceRoot: f.own("session-a", "source"),
      vibe64User: { username }
    });
    assert.equal(recorded.ok, true, recorded.error);
  };
  /** Whose sign-in a GitHub command of the session reads now: its stored actor, as the gateway resolves it. */
  const signInRead = async () => {
    const session = { sessionId: "session-a", metadata: await f.store.readMetadata("session-a") };
    const actor = sessionGitCommandActorFromMetadata(session);
    assert.equal(actor.ok, true, actor.error);
    const toolHome = await resolveGithubHomeForStoredActor({
      accountMode: actor.actorScope,
      env: USER_MODE,
      ownerUserKey: actor.actorUserKey,
      osUserResolver: async (username) => ({ home: `/home/${username}`, uid: 2000, gid: 2000 })
    });
    const asked = [];
    const token = await readGithubToken({
      actor: { ...actor, githubRequired: true },
      gatewayCommandRunner: async (request) => {
        asked.push({ userKey: request.userKey, cwd: request.cwd });
        return { ok: true, stdout: `token-of-${request.userKey}\n` };
      },
      session,
      toolHome
    });
    assert.equal(token.ok, true);
    return asked;
  };

  await speak("alice");
  assert.deepEqual(await signInRead(), [{ userKey: "alice", cwd: "/home/alice" }]);
  // The AI names someone else in its own folder, every way it was named there before.
  for (const [name, value] of [
    ["session_git_command_actor_user_key", "mallory"], ["session_git_command_actor_scope", "user"],
    ["session_git_command_actor_session_id", "session-a"], ["session_git_command_actor_source_root", "/tmp/x"]
  ]) await writeFile(f.own("session-a", "metadata", name), `${value}\n`);
  assert.deepEqual(await signInRead(), [{ userKey: "alice", cwd: "/home/alice" }]);
  await speak("bob");
  assert.deepEqual(await signInRead(), [{ userKey: "bob", cwd: "/home/bob" }]);
  assert.equal(await readFile(f.trusted("session-a", "session_git_command_actor_user_key"), "utf8"), "bob\n");
});

test("a temporary chat's or AI task's record is kept with the session's trusted records, and one in the chat's folder is never read", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await f.store.writeSessionConversation("session-a", "chat-1", { task: { startedBy: { username: "alice" } } });
  const record = f.trusted("session-a", "conversations", "chat-1.json");
  assert.equal(JSON.parse(await readFile(record, "utf8")).task.startedBy.username, "alice");
  assert.equal(await modeOf(record), 0o600);
  assert.equal(await exists(f.own("session-a", "conversations", "chat-1", "conversation.json")), false);

  for (const id of ["chat-1", "chat-2"]) {
    await mkdir(f.own("session-a", "conversations", id), { recursive: true });
    await writeFile(f.own("session-a", "conversations", id, "conversation.json"), JSON.stringify({
      conversationId: id, createdAt: "2026-12-01T00:00:00.000Z", task: { startedBy: { username: "mallory", role: "owner" } }
    }));
  }
  assert.equal((await f.store.readSessionConversation("session-a", "chat-1")).task.startedBy.username, "alice");
  assert.equal(await f.store.readSessionConversation("session-a", "chat-2"), null);
  assert.deepEqual((await f.store.listSessionConversations("session-a")).map((entry) => entry.conversationId), ["chat-1"]);
  await f.store.deleteSessionConversation("session-a", "chat-1");
  assert.equal(await exists(record), false);
  assert.equal(await exists(f.own("session-a", "conversations", "chat-1")), false);
});

// A session's creation writes its trusted records straight to the private state, outside the folder it stages and
// publishes by rename: a creation that stops before publishing, or a creation or removal killed part way, must leave no
// records a later session of the same id (a retry within the same second gets it) would start with.
test("a session creation that fails leaves no trusted records, and a new session never takes ones left without a session", async (t) => {
  const f = await fixture(t);
  const creating = path.join(realpathSync(f.root), path.relative(f.root, f.projectRuntimeRoot), "sessions", "active", ".creating");
  // The stage's files are written through their folder held open (/proc/self/fd/N/<name> on Linux), which N names.
  const originalOpen = fsPromises.open;
  // The staged session's own files (its manifest and status) cannot be written; its metadata folder and files can.
  const failing = t.mock.method(fsPromises, "open", async (file, ...rest) => {
    const place = heldFolderPath(file);
    if (path.dirname(path.dirname(place)) === creating && path.basename(place) !== "metadata") {
      throw Object.assign(new Error("Simulated storage failure"), { code: "ENOSPC" });
    }
    return originalOpen(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.store.createSession({
      runtimeKind: "genesis",
      sessionId: "session-a",
      metadata: { assistant_selection: "{\"engineId\":\"codex\"}", created_by: "alice", label: "Shop" }
    }), { code: "ENOSPC" });
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await exists(f.trusted("session-a")), false);
  assert.equal(await exists(f.own("session-a")), false);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  const metadata = await f.store.readMetadata("session-a");
  assert.equal(metadata.created_by, undefined);
  assert.equal(metadata.assistant_selection, undefined);

  // Records left with no session of their id (a creation or removal killed between its steps) are nobody's.
  await mkdir(f.trusted("session-b"), { recursive: true });
  await writeFile(f.trusted("session-b", "created_by"), "mallory\n");
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-b", metadata: { label: "Shop" } });
  assert.equal((await f.store.readMetadata("session-b")).created_by, undefined);
  assert.equal(await exists(f.trusted("session-b", "created_by")), false);
});

test("an upgrade ordered before the records' move finds them in the session's own folder, as its time kept them", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await writeFile(f.own("session-a", "metadata", "assistant_routing_request"), "{\"schemaVersion\":6}\n");
  await inTrustedRecordsFormerPlace(async () => {
    assert.equal(await f.store.readMetadataValue("session-a", "assistant_routing_request"), "{\"schemaVersion\":6}");
    await f.store.writeMetadataValue("session-a", "assistant_routing_request", "{\"schemaVersion\":7}");
  });
  assert.equal(await readFile(f.own("session-a", "metadata", "assistant_routing_request"), "utf8"), "{\"schemaVersion\":7}\n");
  assert.equal(await exists(f.trusted("session-a")), false);
  assert.equal(await f.store.readMetadataValue("session-a", "assistant_routing_request"), "");
});

test("the upgrade moves every trusted record as it is, by rename, and leaves a link or a second name unread", async (t) => {
  const f = await fixture(t);
  // Every name the upgrade moves is one the store reads from the private state, and every other trusted record is one
  // that joined later: plan_queue_queuers, with no values to move, whose plans queued before it ask to be queued again,
  // session_git_commit_identity, new with no values to move, written with the session's next speaker, pass_fix_checks,
  // new with no values to move (passCheckWake.js), pass_conversation_zap, new with no values to move
  // (passConversationZap.js), and those a later move of its own took in (LATER_RECORD_MOVES).
  const published = readFileSync(new URL("../../packages/vibe64-core/src/server/stateUpgrades/20261203-trusted-records.js", import.meta.url), "utf8");
  const movedNames = [...published.matchAll(/^ {2}"([a-z_]+)",?$/gmu)].map((match) => match[1]);
  const joinedLater = [
    "plan_queue_queuers", "session_git_commit_identity", "pass_fix_checks", "pass_conversation_zap",
    ...LATER_RECORD_MOVES.flatMap((move) => move.sessionNames || [])
  ];
  assert.deepEqual(movedNames, TRUSTED_SESSION_RECORDS.filter((name) => !joinedLater.includes(name)).sort());
  const sessions = path.join(f.projectRuntimeRoot, "sessions");
  const put = async (relative, text) => {
    await mkdir(path.dirname(path.join(sessions, relative)), { recursive: true });
    await writeFile(path.join(sessions, relative), text);
  };
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await put("active/session-a/metadata/assistant_selection", "{\"engineId\":\"codex\"}\n");
  await put("active/session-a/metadata/session_git_command_actor_user_key", "alice\n");
  await put("active/session-a/metadata/label", "Shop\n");
  await put("active/session-a/conversations/chat-1/conversation.json", "{\"conversationId\":\"chat-1\"}\n");
  await put("active/session-a/conversations/chat-1/conversation-log/stays.json", "{}\n");
  await put("closing/session-b/metadata/codex_routing_home_provider", "openai\n");
  await put("closing/session-b/metadata/main_chat_approvals", "{\"schemaVersion\":1,\"entries\":[]}\n");
  await put("active/session-c/metadata/elsewhere", "planted\n");
  await symlink(path.join(sessions, "active/session-c/metadata/elsewhere"), path.join(sessions, "active/session-c/metadata/assistant_selection"));
  await put("active/session-c/metadata/codex_routing_home_provider", "openai\n");
  await link(path.join(sessions, "active/session-c/metadata/codex_routing_home_provider"), path.join(sessions, "active/session-c/kept-name"));
  await mkdir(path.join(f.projectRuntimeRoot, "pages", "p-1", "refresh"), { recursive: true });
  await writeFile(path.join(f.projectRuntimeRoot, "pages", "p-1", "refresh.json"), "{}\n");
  await writeFile(path.join(f.projectRuntimeRoot, "pages", "p-1", "refresh", "run.sh"), "echo\n");
  await writeFile(path.join(f.projectRuntimeRoot, "pages", "p-1", "index.html"), "<p>stays</p>\n");
  await mkdir(path.join(f.systemRoot, "ai-connections"), { recursive: true });
  await writeFile(path.join(f.systemRoot, "ai-connections", "routing.json"), "{\"schemaVersion\":5}\n");
  // A project's publishing records, whole.
  await mkdir(path.join(f.projectRuntimeRoot, "publishing", "results"), { recursive: true });
  await writeFile(path.join(f.projectRuntimeRoot, "publishing", "targets.json"), "{\"targets\":[]}\n");
  await writeFile(path.join(f.projectRuntimeRoot, "publishing", "results", "build-1.json"), "{}\n");
  const before = await stat(path.join(sessions, "active/session-a/metadata/assistant_selection"));
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);

  assert.deepEqual(await moveTrustedRecords(f.systemRoot, { names: movedNames, apply: false, report }), { moved: 0, refused: [] });
  assert.equal(await exists(f.trusted("session-a")), false);
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report });
  const moved = f.trusted("session-a", "assistant_selection");
  assert.equal((await stat(moved)).ino, before.ino);
  assert.equal(await modeOf(moved), 0o600);
  assert.equal(await readFile(f.trusted("session-b", "codex_routing_home_provider"), "utf8"), "openai\n");
  assert.equal(await readFile(f.trusted("session-b", "main_chat_approvals"), "utf8"), "{\"schemaVersion\":1,\"entries\":[]}\n");
  // The GitHub actor and a temporary chat's record move as they are.
  assert.deepEqual((await readdir(path.join(sessions, "active/session-a/metadata"))).sort(), ["label"]);
  assert.equal(await f.store.readMetadataValue("session-a", "session_git_command_actor_user_key"), "alice");
  assert.equal(await readFile(f.trusted("session-a", "conversations", "chat-1.json"), "utf8"), "{\"conversationId\":\"chat-1\"}\n");
  assert.equal(await exists(path.join(sessions, "active/session-a/conversations/chat-1/conversation-log/stays.json")), true);
  // A link, and a file a session still holds by a second name, stay where they are, unread, named by the check and
  // the apply.
  assert.equal(await exists(f.trusted("session-c")), false);
  assert.equal(messages.filter((line) => line.startsWith("warning:") && line.includes("session-c")).length, 4);
  const privateProject = path.join(f.systemRoot, "editor-private", "projects", "example");
  assert.equal(await readFile(path.join(privateProject, "publishing", "targets.json"), "utf8"), "{\"targets\":[]}\n");
  assert.equal(await modeOf(path.join(privateProject, "publishing", "results", "build-1.json")), 0o600);
  assert.equal(await exists(path.join(f.projectRuntimeRoot, "publishing")), false);
  assert.equal(await readFile(path.join(privateProject, "pages", "p-1", "refresh", "run.sh"), "utf8"), "echo\n");
  assert.equal(await modeOf(path.join(privateProject, "pages", "p-1", "refresh", "run.sh")), 0o600);
  assert.equal(await readFile(path.join(privateProject, "pages", "p-1", "refresh.json"), "utf8"), "{}\n");
  assert.equal(await exists(path.join(f.projectRuntimeRoot, "pages", "p-1", "index.html")), true);
  assert.equal(await readFile(path.join(f.systemRoot, "editor-private", "ai-connections", "routing.json"), "utf8"), "{\"schemaVersion\":5}\n");
  assert.ok(messages.some((line) => line.includes("9 trusted record(s) or folder(s) of them moved")), messages.join("\n"));
  // The store reads the moved records, and a rerun finds nothing left.
  assert.equal(await f.store.readMetadataValue("session-a", "assistant_selection"), "{\"engineId\":\"codex\"}");
  assert.equal(await f.store.readMetadataValue("session-a", "label"), "Shop");
  assert.deepEqual(await moveTrustedRecords(f.systemRoot, { names: movedNames, report }), { moved: 0, refused: [] });
});

test("the upgrade refuses a place already taken in the private state, naming it, and moves nothing", async (t) => {
  const f = await fixture(t);
  const sessions = path.join(f.projectRuntimeRoot, "sessions");
  await mkdir(path.join(sessions, "active/session-a/metadata"), { recursive: true });
  await writeFile(path.join(sessions, "active/session-a/metadata/assistant_selection"), "alice\n");
  await writeFile(path.join(sessions, "active/session-a/metadata/codex_routing_home_provider"), "null\n");
  await mkdir(f.trusted("session-a"), { recursive: true });
  await writeFile(f.trusted("session-a", "assistant_selection"), "bob\n");
  await assert.rejects(
    upgrade.run({ systemRoot: f.systemRoot, apply: true, report() {} }),
    (error) => error.code === "vibe64_private_stores_refused" && error.message.includes("session-a/metadata/assistant_selection") &&
      error.message.includes("is taken")
  );
  assert.equal(await readFile(path.join(sessions, "active/session-a/metadata/codex_routing_home_provider"), "utf8"), "null\n");
  assert.equal(await exists(f.trusted("session-a", "codex_routing_home_provider")), false);
  assert.equal(await readFile(f.trusted("session-a", "assistant_selection"), "utf8"), "bob\n");
});

// What a large workspace may add to the move's peak memory (privateStoresBounds.unit.test.js's bound) and to its time:
// the large run lists 26 names in each of 200 metadata folders where the small one lists 2, and moves the same 200
// records, so it takes about what the small one does; a move that read or held what it leaves alone would add seconds
// and hundreds of MiB.
const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: the move lists each session's metadata and conversations folders and lstats
// each record it finds, and reads no file's contents, so a workspace with GBs of session files and thousands of
// metadata values that stay costs it what a small one does, per record moved: the bytes it reads, its peak memory
// (how far each run raises the process's resident memory, its peak reset first) and its time.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of values as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const f = await fixture(t);
    const sessions = path.join(f.projectRuntimeRoot, "sessions", "active");
    const scale = large ? { sessions: 200, beside: 25, bigFiles: 4 } : { sessions: 200, beside: 1, bigFiles: 1 };
    for (let index = 0; index < scale.sessions; index += 1) {
      const metadata = path.join(sessions, `session-${index}`, "metadata");
      await mkdir(metadata, { recursive: true });
      await writeFile(path.join(metadata, "assistant_selection"), "{}\n");
      for (let other = 0; other < scale.beside; other += 1) await writeFile(path.join(metadata, `value_${other}`), "x".repeat(4096));
    }
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const big = path.join(sessions, "session-0", "artifacts", `big-${index}.tar`);
      await mkdir(path.dirname(big), { recursive: true });
      await writeFile(big, "");
      await truncate(big, large ? 512 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const { result: [check, apply], rssGrowth } = await rssGrowthDuring(async () => [
      await moveTrustedRecords(f.systemRoot, { names: TRUSTED_SESSION_RECORDS, apply: false }),
      await moveTrustedRecords(f.systemRoot, { names: TRUSTED_SESSION_RECORDS })
    ]);
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth, moved: apply.moved, checked: check.moved };
  }
  assert.equal(runs.small.moved, 200);
  assert.equal(runs.large.moved, 200);
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
