import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { resolveDefaultLocalEditorSystemRoot } from "@local/vibe64-core/server/studioRoots";
import { localProjectKeyFromTargetRoot } from "@local/vibe64-core/server/studioProjectContext";
import { EXTERNAL_PROJECT_LOCAL_ROOTS_DIR } from "@local/vibe64-core/server/projectState";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { LOCAL_PROJECT_RESOURCES } from "@local/vibe64-project/server/resourceEnvironment";
import { NO_SAVED_ENV_VALUES } from "@local/vibe64-project/server/savedEnvValues";
import { upgradeChatHistoryRevisions, upgradeChatHistorySegments, upgradeChatTranscriptLogs } from "@local/vibe64-runtime/server/chatTranscriptLogUpgrade";
import { conversationFiles } from "@local/vibe64-runtime/server/sessionConversationFiles";
import { parseTranscriptLog, transcriptLogContents } from "@local/vibe64-runtime/server/sessionTranscriptLog";

// withTemporaryRoot's folder while its callback runs: the home whose state folder projectRuntimeRoot names.
let temporaryHome = "";

async function withTemporaryRoot(callback) {
  const previousRuntimeNamespace = process.env[VIBE64_RUNTIME_NAMESPACE_ENV];
  const previousHome = process.env.HOME;
  const previousTemporaryHome = temporaryHome;
  if (!String(previousRuntimeNamespace || "").trim()) {
    process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";
  }
  let tempRoot = "";
  let root = "";
  try {
    tempRoot = await mkdtemp(path.join(tmpdir(), "vibe64-test-"));
    const tempId = path.basename(tempRoot).replace(/[^A-Za-z0-9_.-]+/gu, "-");
    root = path.join(tempRoot, `target-${tempId}`);
    await mkdir(root, {
      recursive: true
    });
    process.env.HOME = tempRoot;
    temporaryHome = tempRoot;
    return await callback(root);
  } finally {
    temporaryHome = previousTemporaryHome;
    if (tempRoot) {
      await rm(tempRoot, {
        force: true,
        maxRetries: 10,
        recursive: true,
        retryDelay: 20
      });
    }
    if (previousRuntimeNamespace == null) {
      delete process.env[VIBE64_RUNTIME_NAMESPACE_ENV];
    } else {
      process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = previousRuntimeNamespace;
    }
    if (previousHome == null) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
}

/**
 * The folder of a project's sessions' sources, as the editor whose managed source root is `managed-source` beside the
 * project names it (Core's projectPaths.js, externalProjectSessionSourceRootForTarget): a session the store reads has
 * its source only below it (Core's sessionSourcePath.js).
 * @param {string} targetRoot
 */
function managedSessionSourceRoot(targetRoot) {
  return path.join(path.dirname(targetRoot), "managed-source", localProjectKeyFromTargetRoot(targetRoot));
}

function sourcePath(targetRoot, sessionId = "session") {
  return path.join(managedSessionSourceRoot(targetRoot), "sessions", "active", sessionId, "source");
}

function sourceMetadata(targetRoot, sessionId = "session") {
  return {
    source_kind: "session_clone",
    source_path: sourcePath(targetRoot, sessionId),
    source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
  };
}

/**
 * The project's state folder, as a local editor whose home is `home` keeps it: below withTemporaryRoot's folder, or the
 * temporary folder a test names. Never the account's, which XDG_STATE_HOME, VIBE64_SYSTEM_ROOT or HOME outside
 * withTemporaryRoot would name (7 and 8 Dec 2026: tests that named none wrote their projects' session records into a
 * workspace's real ~/.local/state/vibe64/projects).
 * @param {string} targetRoot
 * @param {string} [home]
 */
function projectRuntimeRoot(targetRoot, home = temporaryHome) {
  if (!home) {
    throw new Error("projectRuntimeRoot names a test's own state folder: call it inside withTemporaryRoot, or pass the test's temporary folder.");
  }
  return path.join(resolveDefaultLocalEditorSystemRoot({ env: {}, home }), EXTERNAL_PROJECT_LOCAL_ROOTS_DIR,
    localProjectKeyFromTargetRoot(targetRoot));
}

// Seed completed historical state without retaining an application Undo API.
async function markHistoricalConversationRewound(store, sessionId, turnIds) {
  const file = path.join(store.paths(sessionId).conversationLogRoot, "transcript.jsonl");
  const { record } = parseTranscriptLog(await readFile(file));
  record.rewound = [...new Set([...record.rewound, ...turnIds])];
  await writeFile(file, transcriptLogContents(record));
}

/**
 * Gives a session's main chat a whole record, saved as a chat that grew to it holds it, for fixtures too large to
 * build one message at a time.
 * @param {object} store
 * @param {string} sessionId
 * @param {{ turns: Map<string, object>, metadata: object, rewound: string[], summary?: object }} record
 */
async function seedConversationRecord(store, sessionId, record) {
  const root = store.paths(sessionId).conversationLogRoot;
  for (const [relative, contents] of conversationFiles(record)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), contents);
  }
}

/**
 * Converts the previous releases' transcript.json chats as deployment's ordered
 * upgrades do after 20261002-session-conversations: 20261124-chat-transcript-log,
 * 20261129-chat-history-segments, then 20261130-chat-history-revisions.
 * @param {string} systemRoot
 */
async function upgradeChatTranscripts(systemRoot) {
  await upgradeChatTranscriptLogs({ systemRoot, apply: true, report: () => {},
    backupRoot: path.join(systemRoot, "upgrades/backups/20261124-chat-transcript-log") });
  await upgradeChatHistorySegments({ systemRoot, apply: true, report: () => {},
    backupRoot: path.join(systemRoot, "upgrades/backups/20261129-chat-history-segments") });
  await upgradeChatHistoryRevisions({ systemRoot, apply: true, report: () => {},
    backupRoot: path.join(systemRoot, "upgrades/backups/20261130-chat-history-revisions") });
}

/**
 * A declared action as the action catalogue runs it under the Vibe64 action
 * policy: with its registered input, and an execute that applies the policy
 * to already validated input. Tests that call one action directly use it.
 * @param {object} definition
 */
function underActionPolicy(definition) {
  const policy = createVibe64ActionPolicy({ localhostCheckBypassed: false });
  return {
    ...definition,
    input: policy.input(definition),
    execute: (input, context = {}) => policy.execute({
      definition, input, context, run: (policyInput, policyContext) => definition.execute(policyInput, policyContext)
    })
  };
}

function renderTestGenesisPrompt({ action = {} } = {}) {
  const promptId = String(action.promptId || action.id || "test");
  return {
    context: {
      genesis: true,
      task: String(action.genesisTask || "work")
    },
    prompt: `Test Genesis prompt for ${promptId}.`,
    promptId
  };
}

/**
 * The project service's collaborators as a standalone server's project feature supplies them: this process's env
 * (or the `env` a test names, to keep the shell's own settings out),
 * no project-change announcements, local resources and no saved values. Tests spread it first and override what
 * they exercise.
 */
function projectServiceCollaborators({ env = process.env } = {}) {
  return {
    env,
    publishProjectChanged: async () => null,
    resourceEnvironmentProvider: LOCAL_PROJECT_RESOURCES,
    savedEnvValues: NO_SAVED_ENV_VALUES
  };
}

/**
 * Runs callback while Git reads a system config that points every repository's hooks at a folder of none, as a host
 * may set in its /etc/gitconfig to keep repositories' own hooks from running: a repository that needs its hooks has
 * to name them in its own config. Git started from this process meanwhile reads it instead of the machine's own.
 */
async function withSystemGitConfigWithoutHooks(root, callback) {
  const folder = path.join(root, "system-git-config");
  await mkdir(path.join(folder, "no-hooks"), { recursive: true });
  const config = path.join(folder, "gitconfig");
  await writeFile(config, `[core]\n\thooksPath = ${JSON.stringify(path.join(folder, "no-hooks"))}\n`, "utf8");
  const previous = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_SYSTEM = config;
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = previous;
  }
}

export {
  markHistoricalConversationRewound,
  seedConversationRecord,
  upgradeChatTranscripts,
  managedSessionSourceRoot,
  projectRuntimeRoot,
  projectServiceCollaborators,
  renderTestGenesisPrompt,
  sourcePath,
  sourceMetadata,
  underActionPolicy,
  withSystemGitConfigWithoutHooks,
  withTemporaryRoot
};
