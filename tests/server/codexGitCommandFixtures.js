import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
  sessionTempPath
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  createCodexGitCommandService,
  prepareCodexGitCommand
} from "@local/vibe64-terminals/server/codexGitCommand";
import { SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES } from "@local/vibe64-runtime/server/sessionRecordRules";
import { endChildInput } from "./childInputTestHelpers.js";

// The managed Git command's shared test fixtures: a session's source and service, the generated wrapper run as a
// process, and gateways that answer as the editor's would.

function runProcessWithInput(command, args = [], {
  cwd = "",
  env = process.env,
  input = ""
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stderrChunks = [];
    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      const stdoutBytes = Buffer.concat(stdoutChunks);
      const stderrBytes = Buffer.concat(stderrChunks);
      resolve({ exitCode, signal, stderr: stderrBytes.toString("utf8"), stdout: stdoutBytes.toString("utf8"), stderrBytes, stdoutBytes });
    });
    endChildInput(child, input);
  });
}

// The person who last spoke in a fixture's session, as its speaker record holds them (sessionCommitIdentityRecord.js):
// the same write that records the speaker stores their Account identity and adds them to the people a push may name.
const SPEAKER = Object.freeze({ email: "ana@example.test", name: "Ana Diaz" });
const speakerMetadata = (person = SPEAKER) => ({
  session_git_commit_identity: JSON.stringify({
    author: person, committer: person, personKey: "ana", schema: 1, source: "account", version: 1
  }),
  session_git_identities: JSON.stringify([person])
});

function sessionSource(root = "", sessionId = "session-1", metadata = {}) {
  const sourcePath = path.join(root, "managed", "sessions", "active", sessionId, "source");
  return {
    id: sessionId,
    metadata: {
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      ...speakerMetadata(),
      ...metadata
    },
    sessionId
  };
}

function githubSession(root = "", sessionId = "github-session") {
  const user = currentOsUser();
  const session = sessionSource(root, sessionId, {
    github_repository: "owner/repo",
    source_remote_url: "https://github.com/owner/repo.git"
  });
  Object.assign(session.metadata, {
    session_git_command_actor_reason: "unit-test",
    session_git_command_actor_scope: "user",
    session_git_command_actor_session_id: sessionId,
    session_git_command_actor_source_root: session.metadata.source_path,
    session_git_command_actor_thread_id: "thread-1",
    session_git_command_actor_user_key: user.username,
    session_git_command_actor_workdir: session.metadata.source_path
  });
  return session;
}

// The service over a session store that answers as the real one does: the source descriptor holds only the store's
// descriptor names (sessionRecordRules.js), so a value the service reads from neither that nor its own metadata read is
// missing here as it is in the editor. `beforeStoreCall(name)` runs before each store call answers, so a test can hold
// one as another operation of the session's would.
function serviceForSession(session = {}, {
  authorizeActorAccess = null,
  beforeStoreCall = async () => {},
  commandBudgetMs,
  env = process.env,
  logger = silentLogger,
  metadataReads = null,
  storeReads = null,
  now,
  osUserResolver,
  pushCheckHooksDir,
  currentProjectSlug = () => "",
  readCurrentProject,
  refreshGithub,
  runGatewayCommand
} = {}) {
  return createCodexGitCommandService({
    authorizeActorAccess,
    commandBudgetMs,
    env,
    logger,
    now,
    osUserResolver,
    pushCheckHooksDir,
    project: {
      currentProjectSlug,
      readCurrentProject,
      refreshGithub,
      async createSessionStore() {
        return {
          async mutateSession(sessionId, operation) {
            assert.equal(sessionId, session.sessionId);
            await beforeStoreCall("mutateSession");
            return operation();
          },
          async readMetadataValue(sessionId, name) {
            assert.equal(sessionId, session.sessionId);
            await beforeStoreCall("readMetadataValue");
            storeReads?.push("readMetadataValue");
            metadataReads?.push(name);
            return session.metadata?.[name] || "";
          },
          async readMetadataValues(sessionId, names) {
            assert.equal(sessionId, session.sessionId);
            await beforeStoreCall("readMetadataValues");
            storeReads?.push("readMetadataValues");
            metadataReads?.push(...names);
            return Object.fromEntries(names.map((name) => [name, session.metadata?.[name] || ""]));
          },
          async writeMetadataValue(sessionId, name, value) {
            assert.equal(sessionId, session.sessionId);
            await beforeStoreCall("writeMetadataValue");
            session.metadata[name] = value;
          },
          async readSessionSourceDescriptor(sessionId) {
            assert.equal(sessionId, session.sessionId);
            await beforeStoreCall("readSessionSourceDescriptor");
            storeReads?.push("readSessionSourceDescriptor");
            return {
              metadata: Object.fromEntries(
                SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES.map((name) => [
                  name,
                  session.metadata?.[name] || ""
                ])
              ),
              sessionId
            };
          }
        };
      }
    },
    runGatewayCommand
  });
}

// A child whose stdin is an open pipe nobody writes or closes, as Node's async execFile and spawn leave it.
function runWithOpenStdin(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let fallbackEndedInput = false;
    let stderr = "";
    let stdout = "";
    const fallback = setTimeout(() => {
      fallbackEndedInput = true;
      child.stdin.end("late input");
    }, 5000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      clearTimeout(fallback);
      child.stdin.destroy();
      resolve({ exitCode, fallbackEndedInput, signal, stderr, stdout });
    });
  });
}

// Who last spoke is the session's Git actor; their identity is their own Git name and email, read as one of their
// commands where each person has their own account (as Save reads it).
function identityGateway(calls, { unset = false } = {}) {
  return async (request) => {
    calls.push(request);
    if (request.actor === "owner-user") return unset ? { ok: false, exitCode: 1, stdout: "" } : { ok: true, exitCode: 0, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" };
    return { ok: true, exitCode: 0, stdout: "" };
  };
}

// An agent's shell has no Git or gh variables but Vibe64's own (commandBaseEnv): this process's environment without
// those a test host sets for its own Git.
function agentShellEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT|GH)_/u.test(name)));
}

// The editor's TMPDIR for one test, short as a host's is, which holds the
// session's own temporary folder; it is removed with all in it.
async function withEditorTemp(callback) {
  const editorTemp = await realpath(await mkdtemp(path.join(tmpdir(), "v64-et-")));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  try {
    return await callback(editorTemp);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(editorTemp, { force: true, recursive: true });
  }
}

// A session's source with one commit, a connected copy, its own temporary
// folder in the editor's TMPDIR, and another session beside it, with the
// generated wrapper running through the real gateway.
async function temporaryFolderFixture(root, editorTemp, { identity = {} } = {}) {
  const session = sessionSource(root, "temp-session");
  const source = session.metadata.source_path;
  const sessionRoot = path.dirname(source);
  const temp = sessionTempPath(source);
  assert.equal(path.dirname(temp), editorTemp);
  const copy = path.join(sessionRoot, "connected", "library");
  const otherSource = path.join(root, "managed", "sessions", "active", "other-session", "source");
  // The rest of the editor's TMPDIR, which every session's folder shares.
  const sharedTemp = editorTemp;
  const commit = "a".repeat(40);
  session.metadata.connected_copies = JSON.stringify({
    library: { repository: "acme/library", branch: "main", path: copy, baseCommit: commit, canonicalCommit: commit }
  });
  const plain = { GIT_CONFIG_NOSYSTEM: "1", HOME: root, PATH: process.env.PATH,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  for (const folder of [source, copy, otherSource]) {
    await mkdir(folder, { recursive: true });
    for (const args of [["init", "--quiet", "-b", "main"], ["commit", "--quiet", "--allow-empty", "-m", path.basename(folder)]]) {
      const result = await runProcessWithInput("git", args, { cwd: folder, env: plain });
      assert.equal(result.exitCode, 0, result.stderr);
    }
  }
  await mkdir(temp, { mode: 0o770 });
  const calls = [];
  const service = serviceForSession(session, {
    runGatewayCommand: (request) => {
      calls.push(request);
      return runVibe64Command(request);
    }
  });
  const prepared = await prepareCodexGitCommand({
    commandService: service,
    env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
    sessionId: session.sessionId,
    stateRoot: root
  });
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (args, { cwd = temp, env = {} } = {}) => runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), args, {
    cwd,
    env: { ...baseEnv, ...prepared.env, ...identity, ...env }
  });
  return { baseEnv, calls, copy, git, otherSource, plain, prepared, session, sharedTemp, source, temp };
}

// Runs `program` (an ES module) with Node, its `git` the session's wrapper, and kills it at `limitMs`.
function runNodeProgramBounded(program, args, { cwd, env, limitMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limitMs);
    child.once("error", reject);
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stderr, stdout, timedOut });
    });
  });
}

// Load review 2026-10-29: each GitHub session-work check ran `gh auth token`
// and `git config` as the person before its own job, three managed jobs where
// one does the work. The server's update probe runs every 30 seconds.
function credentialGateway({
  commandResult = { exitCode: 0, ok: true, stdout: "" },
  identityResult = () => ({ exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" })
} = {}) {
  const calls = { command: 0, identity: 0, repositoryConfig: 0, token: 0 };
  const executions = [];
  return {
    calls,
    executions,
    async runGatewayCommand(request) {
      executions.push({ args: request.args.slice(0, 2), execution: request.execution, sessionId: request.session?.sessionId });
      if (request.command === "gh" && request.args[0] === "auth") {
        calls.token += 1;
        return { exitCode: 0, ok: true, stdout: `token-${calls.token}\n` };
      }
      if (request.actor === "owner-user" && request.args[0] === "config") {
        calls.identity += 1;
        return identityResult(request);
      }
      // An agent's command with the token reads its repository's config first.
      if (request.args[0] === "config" && request.args.includes("--list")) {
        calls.repositoryConfig += 1;
        return { exitCode: 0, ok: true, stdout: "" };
      }
      calls.command += 1;
      return typeof commandResult === "function" ? commandResult(request) : commandResult;
    }
  };
}

export {
  agentShellEnv,
  credentialGateway,
  githubSession,
  identityGateway,
  runNodeProgramBounded,
  runProcessWithInput,
  runWithOpenStdin,
  serviceForSession,
  sessionSource,
  SPEAKER,
  speakerMetadata,
  temporaryFolderFixture,
  withEditorTemp
};
