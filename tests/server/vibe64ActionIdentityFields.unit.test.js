import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { CONTEXT_IDENTITY_FIELDS, WORKSPACE_OPERATION, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { VIBE64_COMMAND } from "@local/vibe64-core/shared/actionFields";
import { createCurrentAppActions } from "../../packages/current-app/src/server/currentAppActions.js";
import { createStudioHealthActions } from "../../packages/studio-health/src/server/studioHealthActions.js";
import { createAccountsActions, createAiConnectionActions } from "../../packages/vibe64-accounts/src/server/accountsActions.js";
import { createAiTaskActions } from "../../packages/vibe64-ai-tasks/src/server/aiTaskActions.js";
import { createBrowserLoanActions } from "../../packages/vibe64-browser-loan/src/server/browserLoanActions.js";
import { NO_HOST_PANES } from "../../packages/vibe64-colleague/src/shared/navigationPanes.js";
import { createColleagueActions } from "../../packages/vibe64-colleague/src/server/colleagueActions.js";
import { createColleagueUsageKnowledge } from "../../packages/vibe64-colleague/src/server/usageKnowledge.js";
import { createMcpAccessActions } from "../../packages/vibe64-colleague/src/server/mcp/mcpAccessActions.js";
import { createDatabaseActions } from "../../packages/vibe64-database-tools/src/server/databaseActions.js";
import { createPagesActions } from "../../packages/vibe64-pages/src/server/pagesActions.js";
import { createProjectActions } from "../../packages/vibe64-project/src/server/projectActions.js";
import { createPublishingActions } from "../../packages/vibe64-publishing/src/server/publishingActions.js";
import { createProjectWatchActions, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createSourceEditorActions } from "../../packages/vibe64-source-editor/src/server/sourceEditorActions.js";
import { createSystemGraphActions } from "../../packages/vibe64-system-graph/src/server/systemGraphActions.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { createProblemReportActions } from "../../packages/vibe64-terminals/src/server/problemReport/problemReportActions.js";
import { createSecretQuestionsActions } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsActions.js";
import { createSecureRequestsActions } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsActions.js";
import { createTrainingLearnerNotesActions } from "../../packages/vibe64-training/src/server/learnerNotesActions.js";
import { createTrainingStepActions } from "../../packages/vibe64-training/src/server/stepActions.js";
import { createTrainingActions } from "../../packages/vibe64-training/src/server/trainingActions.js";
import { createTrainingVisualResourceActions } from "../../packages/vibe64-training/src/server/visualResourceActions.js";
import { createUsageRecordingActions } from "../../packages/vibe64-usage-recording/src/server/usageRecordingActions.js";
import { createVoiceActions } from "../../packages/vibe64-voice/src/server/voiceActions.js";

// One creator with the dependencies its feature passes; `creator` names it for the coverage check.
function walk(create, dependencies) {
  return Object.assign(() => create(dependencies), { creator: create.name });
}

// A stand-in for any feature's service: every property and call answers another
// one, it iterates as empty and prints as "", so a creator builds its
// definitions without a running feature. No action is executed here.
function anyService() {
  return new Proxy(() => {}, {
    get(_target, key) {
      if (key === "then") return undefined;
      if (key === Symbol.toPrimitive) return () => "";
      if (key === Symbol.iterator) return function* empty() {};
      return anyService();
    },
    apply: () => anyService()
  });
}

// Every action creator a Vibe64 feature registers in the application's catalogue,
// as each feature's actions hook (and the accounts setup) calls it. The first
// test below checks the packages define no other.
const ACTION_CREATORS = Object.freeze({
  currentApp: walk(createCurrentAppActions, { currentApp: anyService() }),
  studioHealth: walk(createStudioHealthActions, { studioHealth: anyService() }),
  accounts: walk(createAccountsActions, { accounts: anyService() }),
  aiConnections: walk(createAiConnectionActions, { managedAiConnections: anyService() }),
  aiTasks: walk(createAiTaskActions, { aiTasks: anyService() }),
  browserLoan: walk(createBrowserLoanActions, { browserExtensionDownload: anyService(), browserLoan: anyService(),
    browserLoanOperations: anyService(), browserSiteLists: anyService() }),
  colleague: walk(createColleagueActions, { colleague: anyService(), usage: createColleagueUsageKnowledge(), navigationPanes: NO_HOST_PANES }),
  mcpAccess: walk(createMcpAccessActions, { agents: anyService() }),
  database: walk(createDatabaseActions, { databaseTools: anyService() }),
  pages: walk(createPagesActions, { pages: anyService() }),
  project: walk(createProjectActions, { project: anyService() }),
  publishing: walk(createPublishingActions, { publishing: anyService() }),
  sessions: walk(createSessionActions, { sessions: anyService() }),
  projectWatch: walk(createProjectWatchActions, { repositoryUpdates: anyService() }),
  sourceEditor: walk(createSourceEditorActions, { sourceEditor: anyService() }),
  systemGraph: walk(createSystemGraphActions, { systemGraph: anyService() }),
  terminals: walk(createTerminalActions, { terminals: anyService() }),
  problemReports: walk(createProblemReportActions, { problemReports: anyService(), problemConsents: anyService() }),
  secretQuestions: walk(createSecretQuestionsActions, { secretQuestions: anyService() }),
  secureRequests: walk(createSecureRequestsActions, { secureRequestTools: anyService() }),
  training: walk(createTrainingActions, { operations: anyService() }),
  trainingSteps: walk(createTrainingStepActions, { stepOperations: anyService() }),
  trainingLearnerNotes: walk(createTrainingLearnerNotesActions, { learnerNotes: anyService() }),
  trainingVisuals: walk(createTrainingVisualResourceActions, { lessonVisuals: anyService() }),
  usageRecording: walk(createUsageRecordingActions, { usageRecording: anyService() }),
  voice: walk(createVoiceActions, { voice: anyService() })
});

// Creators the walk reaches through another creator, or that never register in the application's catalogue.
const NOT_WALKED_ON_THEIR_OWN = Object.freeze({
  createUsageActions: "createSystemGraphActions includes its actions",
  createDatabaseAssistantActions: "registers only in one database assistant turn's own in-process catalogue, never the application's"
});

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CREATOR_DEFINITION = /^(?:export\s+)?(?:async\s+)?function\s+(create\w+Actions)\s*\(/gmu;

async function serverSourceFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") files.push(...await serverSourceFiles(entryPath));
    if (entry.isFile() && entry.name.endsWith(".js") && entryPath.split(path.sep).includes("server")) files.push(entryPath);
  }
  return files;
}

function declaredFields(input) {
  return input?.schema?.getFieldDefinitions?.() || {};
}

test("the identity walk covers every action creator the packages define", async () => {
  const defined = new Map();
  for (const file of await serverSourceFiles(path.join(REPO_ROOT, "packages"))) {
    for (const match of (await readFile(file, "utf8")).matchAll(CREATOR_DEFINITION)) {
      defined.set(match[1], path.relative(REPO_ROOT, file).split(path.sep).join("/"));
    }
  }
  assert.ok(defined.has("createAccountsActions"), "the scan finds the creators");
  const walked = new Set(Object.values(ACTION_CREATORS).map((create) => create.creator));
  const missing = [...defined].filter(([name]) => !walked.has(name) && !NOT_WALKED_ON_THEIR_OWN[name])
    .map(([name, file]) => `${name} (${file})`);
  assert.deepEqual(missing, [], "add each creator to ACTION_CREATORS, so the walk reads its definitions");
  for (const name of Object.keys(NOT_WALKED_ON_THEIR_OWN)) assert.ok(defined.has(name), `${name} is still defined`);
});

test("every registered action that declares an identity the context sets carries the Vibe64 scope that strips and sets it", () => {
  const policy = createVibe64ActionPolicy({ localhostCheckBypassed: false });
  let declaring = 0;
  for (const [creator, create] of Object.entries(ACTION_CREATORS)) {
    const definitions = create();
    assert.ok(definitions.length > 0, creator);
    for (const definition of definitions) {
      const fields = declaredFields(definition.input);
      for (const field of CONTEXT_IDENTITY_FIELDS.filter((name) => Object.hasOwn(fields, name))) {
        declaring += 1;
        assert.ok(definition.extensions?.vibe64,
          `${definition.id} (${creator}) declares ${field} without extensions.vibe64, so a caller could supply it.`);
      }
      const registered = definition.input?.schema ? policy.input(definition) : definition.input;
      for (const field of CONTEXT_IDENTITY_FIELDS) {
        assert.equal(Object.hasOwn(declaredFields(registered), field), false,
          `${definition.id} (${creator}) is registered with an input that accepts ${field}.`);
      }
    }
  }
  // The walk reaches the actions that do take the signed-in person from the context.
  assert.ok(declaring > 0);
});

test("the action policy refuses to register an action that declares vibe64User without the Vibe64 scope", () => {
  const policy = createVibe64ActionPolicy({ localhostCheckBypassed: false });
  const input = Object.freeze({
    schema: createSchema({
      vibe64User: { type: "object", additionalProperties: true, required: false },
      note: { type: "string", required: false }
    }),
    mode: "create"
  });
  const unscoped = Object.freeze({
    ...VIBE64_COMMAND,
    id: "example.unscoped.identity",
    input,
    extensions: {},
    execute: (value) => value
  });
  assert.throws(() => policy.input(unscoped), { name: "TypeError", message: /example\.unscoped\.identity declares vibe64User/ });
  const actions = createActionCatalogue({ policy });
  assert.throws(() => actions.register({ contributorId: "example", domain: "example", actions: [unscoped] }), /vibe64User/);

  const scoped = { ...unscoped, id: "example.scoped.identity", extensions: { vibe64: WORKSPACE_OPERATION } };
  const registered = declaredFields(policy.input(scoped));
  assert.equal(Object.hasOwn(registered, "vibe64User"), false);
  assert.equal(Object.hasOwn(registered, "note"), true);

  const plain = { ...unscoped, id: "example.plain", input: { schema: createSchema({ note: { type: "string", required: false } }), mode: "create" } };
  assert.equal(policy.input(plain), plain.input);
});
