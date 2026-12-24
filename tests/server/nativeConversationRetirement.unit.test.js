import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { nativeConversationBindings } from "@local/vibe64-terminals/server/nativeConversationBindings";
import { retireNativeConversation } from "@jskit-ai/assistant-core/server/native-history";
import { createCodexAppServerAgentProvider } from "../fixtures/codexAppServerAgentProvider.js";
import { closeControllerHarness, controllerHarness } from "../fixtures/opencodeController.js";
import { createCodexTerminalController } from "../fixtures/codexMainConversation.js";

const binding = { engineId: "codex", conversationId: "parent", workdir: "/saved/source" };
const proof = async () => ({ preserved: true, exclusive: true });

function codexExportClient() {
  const calls = [];
  const thread = { id: "parent", historyMode: "paginated", status: { type: "notLoaded" }, updatedAt: 1 };
  const goal = { objective: "Finish the project", status: "paused" };
  return { calls, thread, goal, request: async (method, params) => {
    calls.push([method, params]);
    assert.equal(params.threadId, "parent");
    if (method === "thread/read") return { thread: structuredClone(thread) };
    if (method === "thread/goal/get") return { goal: structuredClone(goal) };
    if (method === "thread/turns/list") {
      assert.equal(params.itemsView, "notLoaded");
      return { data: [{ id: "turn", status: "completed", itemsView: "notLoaded", items: [] }] };
    }
    assert.equal(method, "thread/items/list");
    return params.cursor ? { data: [{ turnId: "turn", item: { id: "answer", type: "agentMessage", text: "Saved answer" } }] }
      : { data: [{ turnId: "turn", item: { id: "prompt", type: "userMessage", content: [
        { type: "text", text: "Saved question" }, { type: "image", url: "data:image/png;base64,payload" }
      ] } }], nextCursor: "next" };
  } };
}

function codexExportProvider(native = codexExportClient()) {
  const sockets = [];
  class ExportSocket extends EventEmitter {
    constructor(_endpoint, options) {
      super();
      this.options = options;
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.emit("open"));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      if (method === "initialized") return;
      void Promise.resolve(method === "initialize" ? {} : native.request(method, params))
        .then((result) => this.emit("message", JSON.stringify({ id, result })));
    }
    close() { this.readyState = 3; this.emit("close"); }
  }
  const provider = createCodexAppServerAgentProvider({ WebSocketImpl: ExportSocket });
  provider.activeClient = async () => ({ endpoint: "ws://native", request: () => assert.fail("shared observer used for export") });
  return { provider, sockets, native };
}

test("Codex native export uses a separate bounded JSKIT connection and closes it on sink failure", async () => {
  const { provider, sockets } = codexExportProvider();
  assert.equal((await provider.exportThreadHistory("parent", async () => {})).itemCount, 2);
  await assert.rejects(provider.exportThreadHistory("parent", async () => { throw new Error("disk full"); }), /disk full/);
  assert.equal(sockets.length, 2);
  for (const socket of sockets) {
    assert.equal(socket.options.maxPayload, 64 * 1024 ** 2);
    assert.equal(socket.readyState, 3);
  }
});

test("cancelled retirement waits for its admitted preservation callback before exiting", async () => {
  const { provider, sockets, native } = codexExportProvider();
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let callbackFinished = false;
  let settled = false;
  let deleted = false;
  let records = 0;
  const retiring = retireNativeConversation({
    binding,
    inspect: async () => [{ conversationId: "parent" }],
    exportConversation: (id, onRecord) => provider.exportThreadHistory(id, onRecord, { signal: controller.signal }),
    beforeDelete: async ({ exportConversation }) => {
      await exportConversation("parent", async () => {
        records++;
        entered.resolve();
        await release.promise;
        callbackFinished = true;
      });
      return proof();
    },
    remove: async () => { deleted = true; }
  });
  void retiring.then(() => { settled = true; }, () => { settled = true; });
  await entered.promise;
  controller.abort(new Error("cancelled preservation"));
  try {
    // The abort has been handled once the provider's connection is closed: wait for that, not for a number of ticks.
    const deadline = Date.now() + 5_000;
    while (sockets[0].readyState !== 3) {
      assert.ok(Date.now() < deadline, "cancellation never closed the provider connection");
      await new Promise(setImmediate);
    }
    assert.equal(settled, false, "retirement still owns the admitted callback");
    assert.equal(callbackFinished, false);
    assert.equal(deleted, false);
    assert.equal(records, 1);
    assert.deepEqual(native.calls.map(([method]) => method), ["thread/read", "thread/goal/get"]);
  } finally { release.resolve(); }
  await assert.rejects(retiring, /cancelled preservation/);
  assert.equal(callbackFinished, true);
  assert.equal(deleted, false);
  assert.equal(records, 1);
});

test("saved inventory separates main bindings from acknowledged predecessors and preserves physical Codex homes", () => {
  const session = { metadata: { codex_conversation_id: "routed", codex_conversation_workdir: "/one",
    codex_routing_home_provider: "openai", "codex_zai-coding-plan_conversation_id": "older",
    "codex_zai-coding-plan_conversation_workdir": "/two", assistant_changeover: JSON.stringify({
      retiredConversations: [{ conversationId: "retired", assistantSelection: { engineId: "codex", modelProviderId: "deepseek" },
        modelProviderId: "openai", workdir: "/three" }] }) } };
  const retired = nativeConversationBindings(session, { retiredOnly: true });
  assert.equal(retired.length, 1);
  assert.equal(retired[0].modelProviderId, "openai");
  assert.deepEqual(nativeConversationBindings(session).map((row) => [row.conversationId, row.modelProviderId]),
    [["retired", "openai"], ["routed", "openai"], ["older", "zai-coding-plan"]]);
});

// 18 Dec 2026, a project on pass: a conversation zapped while its session had failed stayed on disk (25 GB) with nothing to
// retire it: until the next message reached the successor it was in no binding list, as its binding was released.
test("a replaced conversation is retired from the moment its replacement is ready, left at its preparation", () => {
  const claude = { engineId: "claude", modelProviderId: "" };
  const previous = { conversationId: "zapped", assistantSelection: claude, modelProviderId: "", workdir: "/source" };
  const ready = { metadata: { assistant_changeover: JSON.stringify({ replacement: { operationId: "zap-2", engineId: "claude",
    status: "ready", previous, preparedAt: "2026-12-18T03:28:00.000Z" }, retiredConversations: [{ ...previous,
    conversationId: "accepted", operationId: "zap-1", acceptedAt: "2026-12-17T10:30:05.000Z" }] }) } };
  assert.deepEqual(nativeConversationBindings(ready, { retiredOnly: true }).map((row) => [row.conversationId, row.leftAt, row.retired]),
    [["accepted", "2026-12-17T10:30:05.000Z", true], ["zapped", "2026-12-18T03:28:00.000Z", true]]);
  // An archive retires it too, though its binding was released.
  assert.deepEqual(nativeConversationBindings({ ...ready, archived: true }).map((row) => row.conversationId), ["accepted", "zapped"]);
  // A replacement still preparing leaves its conversation current; an accepted one lists it once.
  const preparing = JSON.parse(ready.metadata.assistant_changeover);
  preparing.replacement.status = "preparing";
  assert.deepEqual(nativeConversationBindings({ metadata: { assistant_changeover: JSON.stringify(preparing) } }, { retiredOnly: true })
    .map((row) => row.conversationId), ["accepted"]);
});

test("an archived session's temporary chats and AI tasks join its bindings in the main chat's directory and Codex home", () => {
  const codex = { engineId: "codex", modelId: "gpt" };
  const claudeId = "0b5b8c55-0000-4000-8000-000000000001";
  const metadata = { source_path: "/source", codex_routing_home_provider: "openai", opencode_conversation_id: "ses_main",
    opencode_conversation_workdir: "/opencode-source", [`claude_conversation_${claudeId}`]: JSON.stringify({ nativeWorkdir: "/claude" }) };
  const conversations = [
    { conversationId: "chat", providerConversationId: "ses_chat", assistantSelection: { engineId: "opencode" },
      nativeBindings: { codex: { conversationId: "thread-retained", assistantSelection: codex } } },
    { conversationId: "task", task: { kind: "update" }, providerConversationId: claudeId, assistantSelection: { engineId: "claude" } },
    // The main chat's own conversation, an unknown engine and an empty binding name nothing new.
    { conversationId: "repeat", providerConversationId: "ses_main", assistantSelection: { engineId: "opencode" },
      nativeBindings: { other: { conversationId: "x", assistantSelection: { engineId: "other" } }, codex: { conversationId: "" } } }
  ];
  const archived = nativeConversationBindings({ archived: true, metadata, conversations });
  assert.deepEqual(archived.map(({ engineId, conversationId, workdir, modelProviderId }) => [engineId, conversationId, workdir, modelProviderId]), [
    ["opencode", "ses_main", "/opencode-source", ""],
    ["codex", "thread-retained", "/source", "openai"],
    ["opencode", "ses_chat", "/opencode-source", ""],
    ["claude", claudeId, "/claude", ""]
  ]);
  assert.deepEqual(archived.find(binding => binding.conversationId === "thread-retained").assistantSelection, codex);
  // An open session's chats keep their own Close, and retired-only reads never include them.
  assert.deepEqual(nativeConversationBindings({ metadata, conversations }).map(binding => binding.conversationId), ["ses_main"]);
  assert.deepEqual(nativeConversationBindings({ archived: true, metadata, conversations }, { retiredOnly: true }), []);
});

test("Codex descendant discovery includes archived, CLI and spawned conversations with bounded pagination", async () => {
  const provider = createCodexAppServerAgentProvider();
  const calls = [];
  provider.activeClient = async () => ({ request: async (method, params) => {
    calls.push(params);
    assert.equal(method, "thread/list");
    assert.equal(params.ancestorThreadId, "parent");
    assert.equal(Object.hasOwn(params, "cwd"), false);
    assert.ok(params.sourceKinds.includes("cli") && params.sourceKinds.includes("subAgentThreadSpawn"));
    if (params.archived) return { data: [{ id: "archived-child" }], nextCursor: null };
    return params.cursor ? { data: [{ id: "second-child" }] } : { data: [{ id: "first-child" }], nextCursor: "next" };
  } });
  assert.deepEqual(await provider.listThreadDescendants("parent"), ["archived-child", "first-child", "second-child"]);
  assert.equal(calls.length, 3);
  provider.activeClient = async () => ({ request: async () => ({ data: [{ id: "child" }], nextCursor: "repeat" }) });
  await assert.rejects(provider.listThreadDescendants("parent"), /cursor/);
});

test("Codex native storage inventory discovers independent CLI roots as well as archived forks", async () => {
  const provider = createCodexAppServerAgentProvider();
  provider.activeClient = async () => ({ request: async (method, params) => {
    assert.equal(method, "thread/list");
    assert.equal(params.cwd, "/saved/source");
    assert.equal(Object.hasOwn(params, "ancestorThreadId"), false);
    assert.ok(params.sourceKinds.includes("cli"));
    return { data: [{ id: params.archived ? "fork" : "new", cwd: "/saved/source" }] };
  } });
  assert.deepEqual(await provider.listNativeThreadsForCwd("/saved/source"), ["fork", "new"]);
  provider.activeClient = async () => ({ request: async () => ({ data: [{ id: "foreign", cwd: "/elsewhere" }] }) });
  await assert.rejects(provider.listNativeThreadsForCwd("/saved/source"), /listed thread foreign outside the requested directory/u);
});

test("Codex native absence requires complete inventory across directories, providers and archived threads", async () => {
  const provider = createCodexAppServerAgentProvider();
  let present = true;
  const calls = [];
  provider.activeClient = async () => ({ request: async (_method, params) => {
    calls.push(params);
    assert.equal(Object.hasOwn(params, "cwd"), false);
    assert.equal(Object.hasOwn(params, "ancestorThreadId"), false);
    assert.deepEqual(params.modelProviders, []);
    assert.ok(params.sourceKinds.includes("cli") && params.sourceKinds.includes("unknown"));
    if (!params.archived) return { data: [] };
    return params.cursor ? { data: present ? [{ id: "moved", cwd: "/elsewhere" }] : [] }
      : { data: [{ id: "unrelated" }], nextCursor: "last" };
  } });
  assert.equal(await provider.nativeThreadExists("moved"), true);
  present = false;
  assert.equal(await provider.nativeThreadExists("moved"), false);
  assert.equal(calls.length, 6);
  provider.activeClient = async () => ({ request: async () => ({ data: [], nextCursor: "repeat" }) });
  await assert.rejects(provider.nativeThreadExists("moved"), /cursor/u);
});

test("Codex retirement uses native deletion only after preserving idle descendants and verifying their rollout files", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-retirement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const rows = new Map();
  for (const id of ["parent", "child"]) {
    const file = path.join(home, ".codex/sessions", `${id}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "native history\n");
    rows.set(id, { id, historyMode: "paginated", cwd: "/saved/source", path: file, updatedAt: 1, status: { type: "idle" } });
  }
  const session = { sessionId: "archived", status: "archived", metadata: {} };
  const runtime = { projectContextRoot: root, stateRoot: path.join(root, "state"), getSession: async () => session, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  let deleted = 0;
  const controller = createCodexTerminalController({
    env: { VIBE64_SYSTEM_ROOT: path.join(root, "system"), VIBE64_RUNTIME_NAMESPACE: "test" },
    codexToolHomeSource: home, codexToolHomeRequired: false,
    project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); }, currentTargetRoot: () => root, currentServiceDataRoot: () => path.join(root, "service") },
    codexAppServerProviderFactory: () => ({
      ensureAvailable: async () => ({ ok: true }),
      listThreadDescendants: async () => rows.has("child") ? ["child"] : [],
      nativeThreadExists: async (id) => rows.has(id),
      readThreadStatus: async (id) => {
        if (!rows.has(id)) throw Object.assign(new Error(`thread not loaded: ${id}`), { code: -32600, method: "thread/read" });
        return { raw: rows.get(id) };
      },
      exportThreadHistory: async (id, emit) => { await emit({ type: "thread", thread: rows.get(id) }); return { revision: "a".repeat(64) }; },
      deleteThread: async () => { deleted++; for (const row of rows.values()) if (row.path) await rm(row.path); rows.clear(); }
    })
  });
  const input = { ...binding, modelProviderId: "openai" };
  rows.get("child").status.type = "active";
  await assert.rejects(controller.retireConversationHistory("archived", input, { runtime, session, beforeDelete: proof }), /idle native family/);
  rows.get("child").status.type = "idle";
  rows.get("child").cwd = "/another/session";
  await assert.rejects(controller.retireConversationHistory("archived", input, { runtime, session, beforeDelete: proof }), /exact saved directory/);
  rows.get("child").cwd = binding.workdir;
  assert.equal(deleted, 0);
  rows.get("child").historyMode = "legacy";
  await assert.rejects(controller.retireConversationHistory("archived", input, { runtime, session, beforeDelete: proof }), /requires paginated/);
  rows.get("child").historyMode = "paginated";
  await assert.rejects(controller.retireConversationHistory("archived", input, { runtime, session, beforeDelete: proof }), /complete native export/);
  await rm(rows.get("child").path);
  rows.get("child").path = null;
  const result = await controller.retireConversationHistory("archived", input, { runtime, session, beforeDelete: async ({ conversations, exportConversation }) => {
    assert.equal(conversations.length, 2);
    for (const row of conversations) {
      if (row.path) assert.equal(await readFile(row.path, "utf8"), "native history\n");
      else assert.deepEqual(row.files, []);
      await exportConversation(row.conversationId, async (record) => assert.equal(record.thread.id, row.conversationId));
    }
    return proof();
  } });
  assert.deepEqual(result.conversationIds, ["child", "parent"]);
  assert.equal(deleted, 1);
});

test("OpenCode retirement does not recreate archived source or make inference and checks the complete child family", async (t) => {
  const rows = new Map();
  const deleted = [];
  const inspectedDirectories = [];
  let busyChild = true;
  const client = { health: async () => ({ healthy: true }),
    forDirectory(directory) { inspectedDirectories.push(directory); return this; },
    readSession: async (id) => { if (!rows.has(id)) throw Object.assign(new Error("missing"), { statusCode: 404 }); return rows.get(id); },
    sessionStatus: async (id) => ({ type: busyChild && id === "ses_child" ? "busy" : "idle" }),
    messages: async () => assert.fail("native preservation must use bounded pages"),
    deleteSession: async (id) => { deleted.push(id); rows.clear(); } };
  const pageCalls = [];
  const h = await controllerHarness({ serverClient: client, listConversationChildren: async (id) => id === "ses_parent" && rows.size
    ? [{ id: "ses_child", parentID: id, directory: rows.get(id).location.directory }] : [],
    readConversationStoragePage: async (id, { before, signal }) => {
      assert.equal(signal.aborted, false);
      pageCalls.push([id, before]);
      return before ? { data: [{ info: { id: `msg_vibe64_${"a".repeat(40)}`, sessionID: id, role: "user", time: { created: 123 } },
        parts: [{ type: "text", text: "Keep OpenCode question" }, { type: "file", url: "data:image/png;base64,payload" }] }], nextCursor: null }
        : { data: [{ info: { id: "msg_answer", sessionID: id, role: "assistant", time: { created: 124 }, modelID: "model", providerID: "provider" },
          parts: [{ type: "text", text: "Keep OpenCode answer" }] }], nextCursor: "opaque+/=" };
    } });
  t.after(() => closeControllerHarness(h));
  const workdir = h.session.metadata.source_path;
  for (const id of ["ses_parent", "ses_child"]) rows.set(id, { id, location: { directory: workdir }, time: { updated: 1 } });
  await rm(workdir, { recursive: true });
  const binding = { engineId: "opencode", conversationId: "ses_parent", workdir };
  await assert.rejects(h.controller.retireConversationHistory("session-1", binding, {
    runtime: h.runtime, session: { ...h.session, status: "archived" },
    beforeDelete: async () => assert.fail("A busy child must block preservation and deletion.")
  }), /idle native family/);
  assert.deepEqual(deleted, []);
  busyChild = false;
  const result = await h.controller.retireConversationHistory("session-1", binding, {
    runtime: h.runtime, session: { ...h.session, status: "archived" }, beforeDelete: async ({ conversations, exportConversation }) => {
      for (const conversation of conversations) {
        const entries = [];
        await exportConversation(conversation.conversationId, async (record) => entries.push(...record.text));
        assert.deepEqual(entries.map((entry) => entry.text), ["Keep OpenCode answer", "Keep OpenCode question"]);
        assert.equal(entries[0].branchId, conversation.conversationId);
        assert.equal(entries[1].createdAt, new Date(123).toISOString());
        assert.equal(entries[0].modelId, "model");
        assert.equal(entries[0].modelProviderId, "provider");
      }
      return proof();
    }
  });
  assert.deepEqual(result.conversationIds, ["ses_child", "ses_parent"]);
  assert.deepEqual(deleted, ["ses_parent"]);
  assert.deepEqual(inspectedDirectories, [workdir, workdir]);
  assert.deepEqual(pageCalls, ["ses_child", "ses_parent", "ses_child", "ses_parent"].flatMap((id) => [[id, ""], [id, "opaque+/="]]));
  assert.equal(h.promptCalls.length, 0);
  await assert.rejects(stat(workdir), { code: "ENOENT" });
});

test("OpenCode native export rejects incomplete pages and repeated history, outlasts the old page cap, and stops on cancellation before deletion", async (t) => {
  let deleted = false;
  let nextPage;
  let pageCalls = 0;
  let native;
  const h = await controllerHarness({
    serverClient: { health: async () => ({ healthy: true }), forDirectory() { return this; }, readSession: async () => {
      if (deleted) throw Object.assign(new Error("missing"), { statusCode: 404 });
      return native;
    },
      sessionStatus: async () => ({ type: "idle" }), deleteSession: async () => { deleted = true; } },
    readConversationStoragePage: async (_id, { before, signal }) => {
      signal.throwIfAborted();
      pageCalls++;
      return nextPage(before);
    }
  });
  t.after(() => closeControllerHarness(h));
  native = { id: "ses_parent", location: { directory: h.session.metadata.source_path } };
  const binding = { engineId: "opencode", conversationId: native.id, workdir: native.location.directory };
  const message = (id = "msg_one") => ({ info: { id, sessionID: native.id, role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "Keep text" }] });
  const preserve = async ({ exportConversation }) => { await exportConversation(native.id, async () => {}); return proof(); };
  const retire = (options = {}) => h.controller.retireConversationHistory("session-1", binding, {
    runtime: h.runtime, session: { ...h.session, status: "archived" }, beforeDelete: preserve, ...options
  });
  for (const response of [
    { data: [] }, null, { data: [message(), message("msg_two")], nextCursor: null },
    { data: [], nextCursor: "missing" }, { data: [message()], nextCursor: "x".repeat(8193) }
  ]) {
    nextPage = () => response;
    await assert.rejects(retire(), /incomplete or invalid native message page/);
  }
  for (const row of [message(`msg_${"x".repeat(257)}`), { ...message(), parts: null },
    { ...message(), info: { ...message().info, role: "future-role" } },
    { ...message(), info: { ...message().info, sessionID: "ses_foreign" } }]) {
    nextPage = () => ({ data: [row], nextCursor: null });
    await assert.rejects(retire(), /invalid or duplicate native message/);
  }
  nextPage = () => ({ data: [message()], nextCursor: "repeat" });
  await assert.rejects(retire(), /duplicate native message/);
  nextPage = (before) => ({ data: [message(before ? "msg_two" : "msg_one")], nextCursor: "repeat" });
  await assert.rejects(retire(), /repeated a native history cursor/);
  // JSKIT assistant-core 0.2.157: OpenCode's export no longer stops at 20,000 messages ("A native history export of any
  // size completes"), so a history past that many pages goes on exporting until cancellation ends it, before deletion.
  const pastOldLimit = new AbortController();
  pageCalls = 0;
  nextPage = () => {
    if (pageCalls > 20_000) pastOldLimit.abort();
    return { data: [message(`msg_${pageCalls}`)], nextCursor: `page-${pageCalls}` };
  };
  await assert.rejects(retire({ signal: pastOldLimit.signal }), { name: "AbortError" });
  assert.equal(pageCalls, 20_001);
  assert.equal(deleted, false);
  const controller = new AbortController();
  pageCalls = 0;
  nextPage = () => ({ data: [message()], nextCursor: "unread" });
  await assert.rejects(retire({ signal: controller.signal, beforeDelete: async ({ exportConversation }) => {
    await exportConversation(native.id, async (record) => { if (record.type === "message") controller.abort(); });
    return proof();
  } }), { name: "AbortError" });
  assert.equal(pageCalls, 1);
  assert.equal(deleted, false);
  const emptyRecords = [];
  nextPage = () => ({ data: [], nextCursor: null });
  await retire({ beforeDelete: async ({ exportConversation }) => {
    await exportConversation(native.id, async (record) => emptyRecords.push(record.type));
    return proof();
  } });
  assert.deepEqual(emptyRecords, ["thread"]);
  assert.equal(deleted, true);
});
