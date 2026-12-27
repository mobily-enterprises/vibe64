// A managed Git command never waits silently: a step of the editor's handling that waits on something another
// operation of the session's holds ends, at the command's budget, in a refusal that names the step, is logged once and
// starts nothing afterwards; the session's git wrapper reports it as not submitted, never as a lost answer.
//
// 25 Dec 2026: in a session whose other operations held it, every managed git add, commit and diff --cached ended in
// "Managed Git command response was lost (ETIMEDOUT)" while the editor logged nothing for them.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import { agentShellEnv, runProcessWithInput, serviceForSession, sessionSource } from "./codexGitCommandFixtures.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const BUDGET_MS = 400;

// A store call another operation of the session's holds (a record read behind a slow one, the session's mutation
// queue behind a long write), until the test releases it.
function heldStore(heldName) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const reached = [];
  return {
    beforeStoreCall: async (name) => {
      if (name !== heldName) return;
      reached.push(name);
      await held;
    },
    reached,
    release: () => release()
  };
}

function recordingLogger() {
  const events = [];
  return { events, logger: { level: "info", info: (fields) => events.push(fields), warn: (fields) => events.push(fields) } };
}

async function sourceWithCommit(root, session) {
  const source = session.metadata.source_path;
  await mkdir(source, { recursive: true });
  const env = { GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_AUTHOR_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid",
    GIT_COMMITTER_NAME: "F", GIT_CONFIG_NOSYSTEM: "1", HOME: root, PATH: process.env.PATH };
  await writeFile(path.join(source, "a.txt"), "a\n");
  for (const args of [["init", "--quiet", "-b", "main"], ["add", "a.txt"], ["commit", "--quiet", "-m", "start"]]) {
    const result = await runProcessWithInput("git", args, { cwd: source, env });
    assert.equal(result.exitCode, 0, result.stderr);
  }
  await writeFile(path.join(source, "a.txt"), "changed\n");
  return { env, source };
}

for (const { args, held, stage } of [
  { args: ["diff", "--cached"], held: "readSessionSourceDescriptor", stage: "session" },
  // A commit's identity is the session's speaker record, read with the session's record (F34), so a commit waits for
  // it only at that read; the identity step itself waits on nothing.
  { args: ["commit", "-m", "two files"], held: "readMetadataValues", stage: "session" }
]) {
  test(`git ${args[0]} held at the session's ${held} answers a refusal naming its ${stage} step at its budget, logged once, starting nothing later`, async () => {
    await withTemporaryRoot(async (root) => {
      const session = sessionSource(root, `held-${stage}`);
      await mkdir(session.metadata.source_path, { recursive: true });
      const hold = heldStore(held);
      const { events, logger } = recordingLogger();
      const gatewayRuns = [];
      const service = serviceForSession(session, {
        beforeStoreCall: hold.beforeStoreCall,
        commandBudgetMs: BUDGET_MS,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, VIBE64_GITHUB_ACCOUNT_MODE: "local" },
        logger,
        runGatewayCommand: async (request) => {
          gatewayRuns.push(request.args);
          return { ok: true, exitCode: 0, stdout: "" };
        }
      });
      try {
        const started = performance.now();
        const result = await service.run({ args, command: "git", runsLocally: true, sessionId: session.sessionId });
        const elapsedMs = performance.now() - started;
        assert.deepEqual(hold.reached, [held]);
        assert.equal(result.ok, false);
        assert.equal(result.code, "vibe64_codex_git_command_step_timed_out");
        assert.equal(result.exitCode, 1);
        assert.match(result.error, /^Managed Git waited 0 seconds at the .+ and ran nothing\. Another operation of this session's held it; run the command again\.$/u);
        assert.equal(result.diagnostic.stage, stage);
        assert.equal(result.diagnostic.commandSubmitted, false);
        assert.equal(result.local, undefined, "no Git runs in the session");
        assert.ok(elapsedMs >= BUDGET_MS && elapsedMs < BUDGET_MS + 3000, `answered after ${Math.round(elapsedMs)} ms`);
        assert.equal(events.length, 1);
        assert.equal(events[0].event, "vibe64.codex_git_command.finished");
        assert.equal(events[0].stage, stage);
        assert.equal(events[0].code, "vibe64_codex_git_command_step_timed_out");
      } finally {
        hold.release();
      }
      // Released, the late handling logs nothing more and starts nothing.
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(events.length, 1);
      assert.deepEqual(gatewayRuns, []);
    });
  });
}

test("the session's git wrapper reports a held step's refusal as not submitted, never as a lost answer", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "held-wrapper");
    const { env, source } = await sourceWithCommit(root, session);
    const hold = heldStore("readSessionSourceDescriptor");
    const service = serviceForSession(session, {
      beforeStoreCall: hold.beforeStoreCall,
      commandBudgetMs: BUDGET_MS,
      runGatewayCommand: async () => assert.fail("nothing runs in the editor")
    });
    try {
      const prepared = await prepareCodexGitCommand({
        commandService: service,
        env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
        sessionId: session.sessionId,
        stateRoot: root
      });
      await prepared.gitClient;
      const result = await runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), ["add", "a.txt"], {
        cwd: source,
        env: { ...agentShellEnv(), ...prepared.env, HOME: root }
      });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /^vibe64_codex_git_command_step_timed_out: Managed Git waited 0 seconds at the read of this session's record and ran nothing\./u);
      assert.match(result.stderr, /\nThe requested command was not submitted\.\n/u);
      assert.doesNotMatch(result.stderr, /transport_lost|outcome is unknown/u);
      const staged = await runProcessWithInput("git", ["diff", "--cached", "--name-only"], { cwd: source, env });
      assert.equal(staged.stdout, "", "nothing was staged");
    } finally {
      hold.release();
    }
  });
});
