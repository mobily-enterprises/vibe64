import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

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
    vibe64User: { username: "merc" }
  });
  assert.equal(first.session.metadata.session_git_command_actor_user_key, "merc");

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
  assert.equal(preserved.session.metadata.session_git_command_actor_user_key, "merc");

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

test("new assistant turns explicitly replace the session Git actor", async () => {
  const [codexSource, openCodeSource, sharedTurnsSource] = await Promise.all([
    readFile(path.resolve("packages/vibe64-terminals/src/server/mainConversationMessages.js"), "utf8"),
    readFile(path.resolve("packages/vibe64-terminals/src/server/mainConversationMessages.js"), "utf8"),
    readFile(new URL("./openCodeSessionTurns.js", import.meta.resolve("@jskit-ai/assistant-core/server/conversation")), "utf8")
  ]);
  assert.match(
    codexSource,
    /recordSessionGitCommandActor\(\{\s*env,\s*overwrite: true,\s*reason: "codex-prompt"/u
  );
  // The shared owner supplies the original monitor-derived overwrite policy;
  // the application still owns Git identity and persistence.
  assert.match(
    sharedTurnsSource,
    /let currentMonitor = monitors\.get\(key\);[\s\S]*?application\.prepare\(\{\s*overwrite: !currentMonitor,\s*threadId: currentThreadId\s*\}\)/u
  );
  assert.match(
    openCodeSource,
    /async prepare\(\{\s*overwrite,\s*threadId\s*\}\)\s*\{\s*starting = overwrite === true;\s*const learningRoot = await learningSessionExecutionRoot\(context\.runtime, context\.sessionId\);\s*const actor = learningRoot \? null : await recordGitActor\(\{\s*env,\s*overwrite,\s*reason: "agent-message"/u
  );
});

test("native OpenCode terminal input preserves the actor from the latest UI turn", async () => {
  const source = await readFile(path.resolve("packages/vibe64-terminals/src/server/openCodeInteractiveTerminals.js"), "utf8");
  assert.match(
    source,
    /recordGitActor\(\{\s*env,\s*overwrite: false,\s*reason: "opencode-terminal-input"/u
  );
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
