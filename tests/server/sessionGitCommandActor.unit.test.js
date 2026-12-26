import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  createClaudeConversationMessagePolicy,
  createCodexMainMessagePreparation,
  createOpenCodeMainMessagePreparation
} from "../../packages/vibe64-terminals/src/server/mainConversationMessages.js";
import { createOpenCodeInteractiveTerminals } from "../../packages/vibe64-terminals/src/server/openCodeInteractiveTerminals.js";
import { createCodexInteractiveTerminals } from "../../packages/vibe64-terminals/src/server/codexInteractiveTerminals.js";
import { createClaudeConversationEnvironment } from "../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js";
import {
  recordSessionGitCommandActor
} from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";

function githubSession() {
  return {
    metadata: {
      source_remote_url: "https://github.com/example/project.git"
    },
    sessionId: "session-1"
  };
}

function actorRuntime(metadata) {
  return {
    store: {
      async mutateSession(_sessionId, operation) {
        return operation();
      },
      // The speaker record (sessionCommitIdentityRecord.js) reads what the session holds before it writes.
      async readMetadataValue(_sessionId, name) {
        return metadata[name] || "";
      },
      async writeMetadataValue(_sessionId, name, value) {
        metadata[name] = value;
      }
    }
  };
}

test("session Git actor changes only when a new turn explicitly replaces it", async () => {
  const metadata = githubSession().metadata;
  const runtime = actorRuntime(metadata);
  const environment = {
    VIBE64_GITHUB_ACCOUNT_MODE: "user"
  };
  const first = await recordSessionGitCommandActor({
    env: environment,
    runtime,
    session: githubSession(),
    sourceRoot: "/project",
    vibe64User: { username: "kim" }
  });
  assert.equal(first.session.metadata.session_git_command_actor_user_key, "kim");

  const currentSession = {
    ...githubSession(),
    metadata: { ...metadata }
  };
  const preserved = await recordSessionGitCommandActor({
    env: environment,
    runtime,
    session: currentSession,
    sourceRoot: "/project",
    vibe64User: { username: "geoff" }
  });
  assert.equal(preserved.session.metadata.session_git_command_actor_user_key, "kim");

  const replaced = await recordSessionGitCommandActor({
    env: environment,
    overwrite: true,
    runtime,
    session: currentSession,
    sourceRoot: "/project",
    vibe64User: { username: "geoff" }
  });
  assert.equal(replaced.session.metadata.session_git_command_actor_user_key, "geoff");
});

// A GitHub session whose Git commands run as `owner`, as each engine's message preparation receives it, with a store
// that writes into that session's metadata.
const OPENCODE_SELECTION = Object.freeze({
  agentId: "build",
  catalogRevision: `sha256:${"a".repeat(64)}`,
  engineId: "opencode",
  modelId: "big-pickle",
  modelProviderId: "opencode",
  variantId: ""
});

// A managed session's source folder, as sessionSourcePath accepts it.
const SOURCE = "/work/sessions/active/session-1/source";

function sessionActedForBy(owner) {
  const session = {
    metadata: {
      ...githubSession().metadata,
      agent_briefing_delivered: "yes",
      assistant_selection: JSON.stringify(OPENCODE_SELECTION),
      session_git_command_actor_scope: "user",
      session_git_command_actor_session_id: "session-1",
      session_git_command_actor_source_root: SOURCE,
      session_git_command_actor_user_key: owner,
      source_kind: "session_clone",
      source_path: SOURCE,
      source_path_authority: "managed_session_source"
    },
    sessionId: "session-1",
    sessionRoot: "/state/sessions/session-1"
  };
  const runtime = {
    stateRoot: "/state",
    store: {
      ...actorRuntime(session.metadata).store,
      async conversationMessageIdExists() {
        return false;
      },
      async readMetadataValue(_sessionId, name) {
        return session.metadata[name] || "";
      }
    }
  };
  return { runtime, session };
}

const GEOFF = Object.freeze({ username: "geoff" });
const USER_ACCOUNT_MODE = Object.freeze({ VIBE64_GITHUB_ACCOUNT_MODE: "user" });

function openCodeMessages() {
  const hostPreparation = {
    prepareProcess: async () => ({}),
    storedUpstreamSessionId: () => "opencode-thread",
    upstreamSessionOptions: () => ({})
  };
  const preparation = createOpenCodeMainMessagePreparation({
    env: USER_ACCOUNT_MODE,
    events: { messageMonitorProjection: () => ({}), writeRun() {} },
    hostPreparation,
    presentation: { publishConversationTurn: async () => {} },
    project: {},
    recordGitActor: recordSessionGitCommandActor,
    sharedRuntime: { current: null, turns: new Map() }
  });
  const terminals = createOpenCodeInteractiveTerminals({
    contextFor: preparation.contextFor,
    env: USER_ACCOUNT_MODE,
    hostPreparation,
    recordGitActor: recordSessionGitCommandActor,
    sharedRuntime: { processes: new Map() }
  });
  return { preparation, terminals };
}

// A steer from another person ran their instruction with the turn starter's GitHub sign-in.
test("a new Codex turn makes its sender the session's Git actor; a person steering the running turn becomes it, a steer with no person keeps it", async () => {
  const preparation = createCodexMainMessagePreparation("session-1", USER_ACCOUNT_MODE, {});
  const started = sessionActedForBy("kim");
  await preparation.prepareMessage({}, {
    actorContext: GEOFF,
    agentSettings: {},
    executionRoot: SOURCE,
    messageId: "message-1",
    preparedSession: started.session,
    runtime: started.runtime,
    thread: { threadId: "codex-thread" },
    userRequest: "Fix the bookings page",
    workdir: SOURCE
  }, { starting: true });
  assert.equal(started.session.metadata.session_git_command_actor_user_key, "geoff");

  for (const [actorContext, owner] of [[GEOFF, "geoff"], [null, "kim"]]) {
    const steered = sessionActedForBy("kim");
    const steer = await preparation.prepareMessage({}, {
      actorContext,
      executionRoot: SOURCE,
      messageId: "message-2",
      runtime: steered.runtime,
      workdir: SOURCE
    }, { starting: false, selected: { session: steered.session, threadId: "codex-thread", turnId: "turn-1" } });
    assert.equal(steer, null);
    assert.equal(steered.session.metadata.session_git_command_actor_user_key, owner, `steered by: ${actorContext?.username}`);
  }
});

test("a new Claude turn makes its sender the session's Git actor; a person steering the running turn becomes it, a steer with no person keeps it", async () => {
  const policy = createClaudeConversationMessagePolicy({
    env: USER_ACCOUNT_MODE,
    onTiming() {},
    publishSessionChanged: async () => {},
    recordGitActor: recordSessionGitCommandActor
  });
  for (const [steering, vibe64User, owner] of [[false, GEOFF, "geoff"], [true, GEOFF, "geoff"], [true, null, "kim"]]) {
    const { runtime, session } = sessionActedForBy("kim");
    await policy.prepareMessage({ id: "claude-conversation", main: true, sent: true }, {}, {
      context: { runtime, session, sessionId: "session-1", vibe64User, workdir: SOURCE },
      message: "Fix the bookings page",
      steering
    });
    assert.equal(session.metadata.session_git_command_actor_user_key, owner, `steering: ${steering}, by: ${vibe64User?.username}`);
  }
});

test("an OpenCode message makes its person the session's Git actor, whether it starts a turn or steers the running one; a steer with no person keeps it", async () => {
  const { preparation } = openCodeMessages();
  for (const [overwrite, vibe64User, owner] of [[true, GEOFF, "geoff"], [false, GEOFF, "geoff"], [false, null, "kim"]]) {
    const { runtime, session } = sessionActedForBy("kim");
    const delivered = await preparation.message("session-1", { message: "Fix the bookings page", messageId: "message-1" },
      { runtime, session, vibe64User });
    await delivered.application.prepare({ overwrite, threadId: "opencode-thread" });
    assert.equal(session.metadata.session_git_command_actor_user_key, owner, `overwrite: ${overwrite}, by: ${vibe64User?.username}`);
  }
});

// The shared owner (JSKIT's OpenCode turns) decides the overwrite: a message that finds no turn running starts one.
// Driving JSKIT's turn machinery here would test JSKIT; this pins the one line Vibe64 relies on.
test("JSKIT's OpenCode turns ask for the Git actor to be replaced only when no turn is running", async () => {
  const sharedTurnsSource = await readFile(new URL("./openCodeSessionTurns.js",
    import.meta.resolve("@jskit-ai/assistant-core/server/conversation")), "utf8");
  assert.match(
    sharedTurnsSource,
    /let currentMonitor = monitors\.get\(key\);[\s\S]*?application\.prepare\(\{\s*overwrite: !currentMonitor,\s*threadId: currentThreadId\s*\}\)/u
  );
});

// 127-1: a member's `git push` typed into a session the owner last spoke to ran with the owner's GitHub sign-in.
test("native OpenCode terminal input makes its typing person the session's Git actor; input with no person keeps it", async () => {
  const { terminals } = openCodeMessages();
  for (const [vibe64User, owner] of [[GEOFF, "geoff"], [null, "kim"]]) {
    const { runtime, session } = sessionActedForBy("kim");
    await terminals.writeTerminal("session-1", "terminal-1", "git push\r", { trackGitActor: true },
      { runtime, session, vibe64User });
    assert.equal(session.metadata.session_git_command_actor_user_key, owner, `typed by: ${vibe64User?.username}`);
    assert.equal(session.metadata.session_git_command_actor_reason, "opencode-terminal-input");
  }
});

test("native Codex terminal input makes its typing person the session's Git actor; input with no person keeps it", async () => {
  for (const [vibe64User, owner] of [[GEOFF, "geoff"], [null, "kim"]]) {
    const { runtime, session } = sessionActedForBy("kim");
    const terminals = createCodexInteractiveTerminals({
      env: USER_ACCOUNT_MODE,
      runtimeHost: {},
      sessionRuntimeHost: { createRuntimeForSession: async () => ({ ...runtime, getSession: async () => session }) },
      accountPreparation: {},
      sessionEnvironment: {}
    });
    await terminals.writeTerminal("session-1", "terminal-1", "git push\r", { trackGitActor: true, vibe64User });
    assert.equal(session.metadata.session_git_command_actor_user_key, owner, `typed by: ${vibe64User?.username}`);
    assert.equal(session.metadata.session_git_command_actor_reason, "codex-terminal-input");
  }
});

test("native Claude terminal input makes its typing person the session's Git actor; input with no person keeps it", async () => {
  for (const [vibe64User, owner] of [[GEOFF, "geoff"], [null, "kim"]]) {
    const { runtime, session } = sessionActedForBy("kim");
    const environment = createClaudeConversationEnvironment({ env: USER_ACCOUNT_MODE });
    // The Claude owner's entry for the session, as it reads its context (the terminal's person among it).
    const conversations = {
      acquire: async (context) => ({ id: "claude-conversation", context: { ...context, runtime, session, workdir: SOURCE } })
    };
    const terminal = environment.createTerminalAccess(conversations, recordSessionGitCommandActor);
    await terminal.writeTerminal({ sessionId: "session-1", session: null, vibe64User },
      { terminalSessionId: "terminal-1", data: "git push\r", input: { trackGitActor: true } });
    assert.equal(session.metadata.session_git_command_actor_user_key, owner, `typed by: ${vibe64User?.username}`);
    assert.equal(session.metadata.session_git_command_actor_reason, "claude-terminal-input");
  }
});

test("recording a session's GitHub owner says no person started it when none did, and keeps the OS username refusal for a person without one", async () => {
  const environment = { VIBE64_GITHUB_ACCOUNT_MODE: "user" };
  const metadata = githubSession().metadata;
  const unattended = await recordSessionGitCommandActor({
    env: environment,
    runtime: actorRuntime(metadata),
    session: githubSession(),
    sourceRoot: "/project",
    vibe64User: null
  });
  assert.equal(unattended.ok, false);
  assert.equal(unattended.code, "vibe64_session_person_required");
  assert.equal(unattended.error, "No signed-in person started this, so the session has no GitHub owner to record yet.");

  const nameless = await recordSessionGitCommandActor({
    env: environment,
    runtime: actorRuntime(metadata),
    session: githubSession(),
    sourceRoot: "/project",
    vibe64User: { name: "Ada" }
  });
  assert.equal(nameless.ok, false);
  assert.equal(nameless.code, "vibe64_os_user_required");
  assert.equal(metadata.session_git_command_actor_user_key, undefined, "neither records an owner");
});
