import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createServiceCommandServices } from "../../packages/vibe64-terminals/src/server/serviceCommandServices.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";

// What a project message is refused with before it is accepted (serviceCommandServices.js's prepareProjectMessage), run
// through the session command the AI uses (`vibe64-helper session message-project`): the destination's assistant must be
// usable, and the destination must still be the open, selected (or, when addressed, active) session.

const SESSION = "2026-12-05_10-00-00";

// A short TMPDIR of its own holds the session's temporary folder, as the other session command tests keep it.
let editorTemp = "";
let previousTmpdir;
before(async () => {
  editorTemp = await realpath(await mkdtemp("/tmp/v64-pm-"));
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
});
after(async () => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  await rm(editorTemp, { force: true, recursive: true });
});

async function messageFixture(t, { access, runtimeOpen = () => true, current, readSession, closing = () => false }) {
  const root = await realpath(await mkdtemp(path.join(editorTemp, "r-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sourceRoot = path.join(root, "sessions", "active", SESSION, "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = {
    metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" },
    sessionId: SESSION
  };
  const senderStore = {
    async readSessionSourceDescriptor() { return descriptor; },
    async readMetadataValue() { return ""; }
  };
  const destination = {
    store: { readCurrentSession: async () => current(), readSession: async id => readSession(id) },
    listSessionSummaries: async () => [{ sessionId: "dest-1", sessionName: "Destination", status: "active" }]
  };
  const sent = [];
  const services = createServiceCommandServices({
    env: {},
    inspectAssistantAccess: async (sessionId, options) => access(sessionId, options),
    logger: silentLogger,
    stagingEnvironmentProvider: {},
    project: {
      createSessionStore: async () => senderStore,
      async readCurrentProject() { return { slug: "shop", projectRoot: path.join(root, "project"), runtime: { open: true } }; },
      createRuntimeWithoutSource: async () => destination,
      runInProjectContext: (_slug, operation) => operation()
    },
    projectServices: {
      assertOpen() { if (closing()) throw new Error("Project is closing"); },
      ensure: async () => ({})
    },
    publishAgentSessionChanged: async () => {},
    publishSessionChanged: { outputTarget: async () => {} },
    recordWorkflowOutcome: async () => ({}),
    runCodexGitGatewayCommand: async () => ({}),
    savedEnvValueLinks: {},
    sendAgentMessage: async (...args) => { sent.push(args); return {}; },
    noteMainChat: async () => ({ delivered: true }),
    sessionAccess: {
      sessionContext: async () => ({ session: { metadata: {} } }),
      projectRuntimeContext: () => ({ projectSlug: "shop" }),
      currentProjectRuntimeOpenState: async () => ({ runtime: { open: runtimeOpen() } })
    },
    state: createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) }),
    workspacePreparation: {}
  });
  t.after(() => services.agentSessionCommand.closeAllForSession(SESSION));
  await services.agentSessionCommand.bindSession(SESSION, { wrapperHostDir: path.join(root, "wrappers") });
  return {
    sent,
    message: (extra = {}) => services.agentSessionCommand.messageProject(SESSION, {
      projectSlug: "jskit-ai",
      message: "Review and ping me.",
      messageId: "receipt",
      ...extra
    })
  };
}

const usable = async () => ({ available: true, canUse: true });
const selected = async () => ({ sessionId: "dest-1", status: "active" });

test("a project message is refused while the destination's assistant cannot be used, with the reason it gives", async t => {
  let access = { available: false, canUse: false, disabledReason: "Connect the Codex account first." };
  const f = await messageFixture(t, { access: async () => access, current: selected, readSession: selected });
  await assert.rejects(f.message(), error => error.code === "vibe64_project_message_assistant_unavailable"
    && error.message === "Connect the Codex account first.");
  access = { available: true, canUse: false };
  await assert.rejects(f.message(), error => error.code === "vibe64_project_message_assistant_unavailable"
    && error.message === "The selected session has no available assistant.");
  access = { available: false, canUse: true };
  await assert.rejects(f.message(), { code: "vibe64_project_message_assistant_unavailable" });
  assert.deepEqual(f.sent, []);
});

test("a project message is refused when the project closed or the selected session changed since it was read", async t => {
  let open = true;
  const f = await messageFixture(t, { access: usable, runtimeOpen: () => open, current: selected, readSession: selected });
  open = false;
  await assert.rejects(f.message(), error => error.code === "vibe64_project_message_destination_changed"
    && /selected session changed/u.test(error.message));
  // The destination read first is "dest-1"; the selected session is another one by the time the message is prepared.
  let reads = 0;
  const changing = await messageFixture(t, {
    access: usable,
    current: async () => (++reads === 1 ? { sessionId: "dest-1", status: "active" } : { sessionId: "other", status: "active" }),
    readSession: selected
  });
  await assert.rejects(changing.message(), { code: "vibe64_project_message_destination_changed" });
  assert.deepEqual(f.sent, []);
  assert.deepEqual(changing.sent, []);
});

test("a message addressed to a session is refused when that session was archived or closed meanwhile", async t => {
  let status = "active";
  let closed = false;
  const f = await messageFixture(t, {
    access: usable,
    current: selected,
    readSession: async () => (closed ? null : { sessionId: "dest-1", status })
  });
  status = "archived";
  await assert.rejects(f.message({ destinationSessionId: "dest-1" }), { code: "vibe64_project_message_destination_changed" });
  status = "active";
  closed = true;
  await assert.rejects(f.message({ destinationSessionId: "dest-1" }), { code: "vibe64_project_message_destination_changed" });
  assert.deepEqual(f.sent, []);
});

test("a project message is refused while the project is closing", async t => {
  let closing = false;
  const f = await messageFixture(t, { access: usable, current: selected, readSession: selected, closing: () => closing });
  closing = true;
  await assert.rejects(f.message(), /Project is closing/u);
  assert.deepEqual(f.sent, []);
});
