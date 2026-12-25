// What a person (or the agent) reads when the session runtime refuses or fails: an oversized shell command says to put
// it in a file, a Codex sign-in that is still settling says to try again, a damaged pull-request or chat record is
// named, a renewal that could not create its successor reports that failure rather than its cleanup's, a session in
// the middle of a renewal says when to come back, and a renewal step that finds the wrong source is a coded refusal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { markCodexAuthReconnecting } from "@local/vibe64-core/server/codexAuthState";
import { trustedConversationRecordPath } from "@local/vibe64-core/server/trustedSessionRecords";
import { codexAppServerRuntimeHost } from "@local/vibe64-runtime/server/codexAppServerAgent";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { VIBE64_SESSION_STATUS, assertNormalSessionIsMutable, assertNormalSessionIsReadable } from "@local/vibe64-runtime/server/sessionRecordRules";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import {
  commitRenewalSessionSourceStage,
  restoreRenewalSessionSourceStage,
  stagePreparedRenewalSessionSource
} from "@local/vibe64-runtime/server/sessionWorktreeArchive";
import { renewalSourceStagePath } from "@local/vibe64-runtime/server/sessionWorktreeGit";

import {
  managedSessionSourceRoot,
  projectRuntimeRoot,
  renderTestGenesisPrompt,
  sourceMetadata,
  sourcePath,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";

const hookPath = fileURLToPath(new URL("../../packages/vibe64-runtime/src/server/agentSessionCommandHook.js", import.meta.url));

test("a shell command over the hook's size limit is refused with what to do, not as a fault", () => {
  const result = spawnSync(process.execPath, [hookPath], {
    encoding: "utf8",
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: `cat > notes.txt <<'EOF'\n${"x".repeat(2 * 1024 * 1024)}\nEOF` }
    })
  });
  assert.equal(result.status, 0, result.stderr);
  const { hookSpecificOutput } = JSON.parse(result.stdout);
  assert.equal(hookSpecificOutput.permissionDecision, "deny");
  assert.match(hookSpecificOutput.permissionDecisionReason, /too large/u);
  assert.match(hookSpecificOutput.permissionDecisionReason, /Put the content in a file and run that\./u);
});

async function temporaryCodexRoot(t) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-refusal-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  return systemRoot;
}

test("a Codex sign-in that is still reconnecting is retryable and says to try again", async (t) => {
  const systemRoot = await temporaryCodexRoot(t);
  await markCodexAuthReconnecting(systemRoot);
  const { credentials } = codexAppServerRuntimeHost({ env: process.env, systemRoot });
  await assert.rejects(credentials.assertCurrent(""), (error) => {
    assert.equal(error.retryable, true);
    assert.match(error.message, /reconnecting/u);
    assert.match(error.message, /Try again when it finishes\./u);
    return true;
  });
});

test("a Codex sign-in that changed while the assistant was starting is retryable and says to send again", async (t) => {
  const systemRoot = await temporaryCodexRoot(t);
  const { credentials } = codexAppServerRuntimeHost({ env: process.env, systemRoot });
  await assert.rejects(credentials.assertCurrent("v0:a-sign-in-that-is-no-longer-current"), (error) => {
    assert.equal(error.code, "vibe64_codex_auth_generation_changed");
    assert.equal(error.retryable, true);
    assert.match(error.message, /Send your message again\./u);
    return true;
  });
});

function runtimeFor(targetRoot, options = {}) {
  return new Vibe64SessionRuntime({
    promptRenderer: renderTestGenesisPrompt,
    createSessionSource: async ({ session, store }) => {
      const metadata = sourceMetadata(targetRoot, session.sessionId);
      await mkdir(metadata.source_path, { recursive: true });
      for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValue(session.sessionId, name, value);
    },
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    projectSessionSourceRoot: managedSessionSourceRoot(targetRoot),
    ...options
  });
}

test("a session's damaged pull-request record is a coded refusal, and one without its head names no repository", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = runtimeFor(targetRoot);
    await runtime.createSession({ sessionId: "pr-damaged", metadata: { github_pull_request: "{ not json" } });
    await assert.rejects(runtime.renderPrompt("pr-damaged", { task: "work", request: "Review." }), (error) => {
      assert.equal(error.code, "vibe64_pull_request_record_unreadable");
      assert.match(error.message, /pull request saved with this session cannot be read/u);
      assert.doesNotMatch(error.message, /JSON|Unexpected token/u);
      return true;
    });

    await runtime.createSession({ sessionId: "pr-headless", metadata: { github_pull_request: JSON.stringify({ number: 7, title: "Fix cart" }) } });
    const { prompt } = await runtime.renderPrompt("pr-headless", { task: "work", request: "Review." });
    assert.match(prompt, /pull request #7\./u);
    assert.doesNotMatch(prompt, /undefined/u);
    assert.doesNotMatch(prompt, /Save pushes to/u);
  });
});

test("a damaged temporary chat record is refused naming the chat, whether it is cut off or has no creation time", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-chat-record-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
  await store.createSession({ sessionId: "chats", runtimeKind: "genesis" });
  await store.writeSessionConversation("chats", "good", { title: "Good" });
  await store.writeSessionConversation("chats", "damaged", { title: "Damaged" });
  assert.equal((await store.listSessionConversations("chats")).length, 2);

  const paths = store.paths("chats");
  const file = paths.trustedRecordsRoot
    ? trustedConversationRecordPath(paths.trustedRecordsRoot, "damaged")
    : path.join(paths.conversationsRoot, "damaged", "conversation.json");
  for (const text of ["{ \"title\": \"Dam", "{}"]) {
    await writeFile(file, text);
    await assert.rejects(store.listSessionConversations("chats"), (error) => {
      assert.equal(error.code, "vibe64_invalid_conversation_record", text);
      assert.match(error.message, /damaged/u);
      return true;
    });
  }
});

test("a renewal successor that cannot be created reports why, even when its cleanup fails too", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const warnings = [];
    const logger = { debug() {}, error() {}, info() {}, warn: (fields, message) => warnings.push({ fields, message }) };
    let failing = false;
    const runtime = runtimeFor(targetRoot, {
      logger,
      createSessionSource: async ({ session, store }) => {
        if (failing) throw new Error("The clone failed: the disk is full.");
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValue(session.sessionId, name, value);
      }
    });
    await runtime.createSession({ sessionId: "renewal-source" });
    await runtime.quiesceSessionForRenewal({ renewalId: "renewal-1", sourceSessionId: "renewal-source" });
    failing = true;
    runtime.store = {
      ...runtime.store,
      removeRenewalPendingSession: async () => { throw new Error("EACCES: the pending record cannot be removed."); }
    };
    await assert.rejects(runtime.createRenewalSession({
      actorId: "alice", actorDisplayName: "Alice", confirmedAt: "2026-09-18T01:00:00.000Z",
      renewalId: "renewal-1", renewedFrom: "renewal-source", sessionId: "renewal-successor", startedAt: "2026-09-18T01:00:00.000Z"
    }), { message: "The clone failed: the disk is full." });
    assert.equal(warnings.length, 1, "the cleanup's failure is logged");
    assert.match(warnings[0].fields.error, /pending record cannot be removed/u);
  });
});

test("a session in the middle of a renewal says to try again when it has finished", () => {
  for (const [check, status] of [
    [assertNormalSessionIsMutable, VIBE64_SESSION_STATUS.RENEWAL_QUIESCED],
    [assertNormalSessionIsReadable, VIBE64_SESSION_STATUS.RENEWAL_PENDING]
  ]) {
    assert.throws(() => check({ sessionId: "renewing", status }), (error) => {
      assert.match(error.message, /renewing/u);
      assert.match(error.message, /Try again when the renewal has finished\./u);
      return true;
    });
    // A session read whole carries its label, which names it instead of its id.
    assert.throws(() => check({ sessionId: "renewing", sessionName: "Fix the cart", status }), (error) => {
      assert.match(error.message, /^Vibe64 session Fix the cart is (?:read-only while its renewal is in progress|reserved for an in-progress renewal)\. Try again when the renewal has finished\.$/u);
      assert.doesNotMatch(error.message, /renewing/u);
      return true;
    });
  }
});

test("a renewal step that finds a source that is not the session's Git worktree refuses with a code", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-renewal-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = { sessionId: "plain", metadata: sourceMetadata(root, "plain") };
  const source = sourcePath(root, "plain");
  await mkdir(source, { recursive: true });
  await assert.rejects(stagePreparedRenewalSessionSource({ renewalId: "r1", session }), { code: "vibe64_session_renewal_source_not_worktree" });

  // The same folder, staged: it is no longer the exact clean worktree, and removing it is refused.
  const stage = renewalSourceStagePath(session, "r1");
  await mkdir(stage, { recursive: true });
  await rm(source, { recursive: true });
  await assert.rejects(restoreRenewalSessionSourceStage({ renewalId: "r1", session }), { code: "vibe64_session_renewal_stage_not_clean_worktree" });
  const archived = { ...session, archived: true, archiveStatus: "archived", archivePath: path.join(root, "archive"), artifactsRoot: path.join(root, "artifacts") };
  await assert.rejects(commitRenewalSessionSourceStage({ renewalId: "r1", session: archived }), { code: "vibe64_session_renewal_stage_invalid" });
});

const RENEWAL_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** Runs git in `folder` with no person's or host's Git config, and returns what it printed. */
function renewalGit(folder, ...args) {
  const result = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", env: RENEWAL_GIT_ENV });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A repository in `folder` with one clean commit, and its commit. */
async function committedRepository(folder) {
  await mkdir(folder, { recursive: true });
  renewalGit(folder, "init", "-q", "-b", "main");
  await writeFile(path.join(folder, "README.md"), "# Shop\n");
  renewalGit(folder, "add", "README.md");
  renewalGit(folder, "-c", "user.name=Renewal", "-c", "user.email=renewal@example.invalid", "commit", "-q", "-m", "Start");
  return renewalGit(folder, "rev-parse", "HEAD");
}

/** The session whose renewal stage holds a clean worktree at `head`, its recovery saved for `source`. */
function stagedSession(bare, source, head) {
  return {
    ...bare,
    metadata: { ...bare.metadata, source_recovery_head: head, source_recovery_saved: "yes", source_recovery_source_path: source }
  };
}

// The staged source is a clean work tree at its recovered commit, but one its repository registered for the stage's
// folder, so once it is moved back it is no longer a worktree of its own: the restore says so with a code.
test("a renewal source that is no Git worktree once it is restored refuses with a code", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-renewal-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = sourcePath(root, "restored");
  const bare = { sessionId: "restored", metadata: sourceMetadata(root, "restored") };
  const stage = renewalSourceStagePath(bare, "r1");
  const head = await committedRepository(path.join(root, "repository"));
  renewalGit(path.join(root, "repository"), "worktree", "add", "-q", "--detach", stage, head);
  await assert.rejects(restoreRenewalSessionSourceStage({ renewalId: "r1", session: stagedSession(bare, source, head) }), {
    code: "vibe64_session_renewal_restored_source_invalid",
    message: `Restored renewal source is not the exact session Git worktree: ${source}`
  });
});

// A stage whose Git config names its work tree (core.worktree) could lead the editor's Git to another folder's files,
// so it is refused before anything moves back, even where it names the stage itself.
test("a renewal stage whose Git config names its work tree is refused with a code, and nothing is restored", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-renewal-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = sourcePath(root, "restored");
  const bare = { sessionId: "restored", metadata: sourceMetadata(root, "restored") };
  const stage = renewalSourceStagePath(bare, "r1");
  const head = await committedRepository(stage);
  renewalGit(stage, "config", "core.worktree", stage);
  await assert.rejects(restoreRenewalSessionSourceStage({ renewalId: "r1", session: stagedSession(bare, source, head) }), {
    code: "vibe64_session_renewal_stage_not_clean_worktree",
    message: `Renewal source stage is no longer the exact clean session Git worktree: ${stage}`
  });
  assert.ok((await stat(stage)).isDirectory(), "the stage stays where it was");
  await assert.rejects(stat(source), { code: "ENOENT" }, "nothing was moved back to the source");
});
