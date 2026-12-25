import assert from "node:assert/strict";
import { readFile, stat, writeFile, utimes, mkdir, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { prepareCodexAttachmentStorage } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import { codexTurnInput } from "@jskit-ai/assistant-core/server/codex-provider";
import { sendCodexAppServerPromptForSession } from "./codexAppServerTestHelpers.js";
import { createOpenCodeServerClient } from "@jskit-ai/assistant-core/testing/native-opencode";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

function recordingLogger() {
  const lines = [];
  const record = (level) => (fields, message) => lines.push({ level, fields, message });
  return { lines, logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") } };
}

async function fixture(root, { logger } = {}) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
  for (const sessionId of ["one", "two"]) {
    await store.createSession({ runtimeKind: "genesis", sessionId, metadata: sourceMetadata(root, sessionId) });
  }
  const runtime = { store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") };
  const project = { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } };
  const attachments = createSessionAttachments({ env, project, logger });
  return { attachments, env, project, runtime, store };
}

async function upload(attachments, fileName = "screen.png") {
  const result = await attachments.uploadAttachment({ sessionId: "one" }, {
    fileName, contentType: "text/html", stream: Readable.from([Buffer.from("attachment bytes")])
  });
  assert.equal(result.ok, true);
  return result;
}

for (const engine of ["codex", "opencode"]) {
  test(`${engine}: shared attachment admission resolves IDs, persists metadata, and keeps files beyond upload expiry`, async () => {
    await withTemporaryRoot(async (root) => {
      const { attachments, env, project, runtime, store } = await fixture(root);
      let delivered;
      const manager = createSessionAgentManager({
        ...sessionAgentManagerDefaults,
        attachments, defaultProviderId: engine,
        providers: [{ id: engine, transportId: `${engine}_test`, async sendMessage(_context, input) {
          delivered = input;
          await store.writeConversationUserMessage("one", { text: input.displayMessage, messageId: "message-1", attachments: input.displayAttachments });
          return { ok: true, delivered: true };
        } }]
      });
      const uploaded = await manager.uploadAttachment("one", { fileName: "screen.png", stream: Readable.from(["attachment bytes"]) });
      await manager.sendMessage("one", {
        message: "Inspect [Image #1]", attachmentIds: [uploaded.attachmentId], attachmentsPrepared: true,
        attachments: [{ path: "/etc/passwd", contentType: "image/png" }],
        displayAttachments: [{ attachmentId: uploaded.attachmentId, fileName: "forged.html", reference: "[Image #1]" }]
      }, { runtime });
      assert.equal(delivered.attachments[0].fileName, "screen.png");
      assert.equal(delivered.attachments[0].contentType, "image/png");
      assert.equal(await readFile(delivered.attachments[0].path, "utf8"), "attachment bytes");
      assert.ok(delivered.attachments[0].path.startsWith(store.paths("one").artifactsRoot));
      assert.ok(!delivered.message.includes("/etc/passwd"));
      const old = new Date(Date.now() - 60 * 60 * 1000);
      await utimes(uploaded.path, old, old);
      await prepareCodexAttachmentStorage({ env });
      await assert.rejects(readFile(uploaded.path), { code: "ENOENT" });
      const restarted = createSessionAttachments({ env, project });
      for (let turn = 0; turn < 5; turn++) {
        await store.writeConversationUserMessage("one", { text: `Follow-up ${turn}`, messageId: `follow-${turn}` });
      }
      const opened = await restarted.readAttachment({ sessionId: "one" }, uploaded.attachmentId);
      assert.equal(await opened.fileHandle.readFile("utf8"), "attachment bytes");
      await opened.fileHandle.close();
      const history = await store.readConversationLog("one");
      assert.equal(history[0].user.attachments[0].attachmentId, uploaded.attachmentId);
      assert.equal(history[0].user.attachments[0].reference, "[Image #1]");
      assert.ok(!JSON.stringify(history).includes(store.paths("one").artifactsRoot));
      const retried = await restarted.prepareMessage({ sessionId: "one" }, { message: "Retry", attachmentIds: [uploaded.attachmentId] });
      assert.equal(retried.attachments[0].path, delivered.attachments[0].path);
      assert.equal((await restarted.deleteAttachment({ sessionId: "one" }, { attachmentId: uploaded.attachmentId })).ok, false);
      await store.writeMetadataValue("one", "source_path", "");
      await store.writeStatus("one", VIBE64_SESSION_STATUS.ARCHIVED);
      await store.publishSessionArchive("one");
      const archived = await restarted.readAttachment({ sessionId: "one" }, uploaded.attachmentId);
      assert.equal(await archived.fileHandle.readFile("utf8"), "attachment bytes");
      await archived.fileHandle.close();
      await assert.rejects(restarted.readAttachment({ sessionId: "one" }, "00000000-0000-4000-8000-000000000000"), { statusCode: 404 });
      await store.pruneArchivedSessionAttachments("one", { beforePrune: async () => ({ ok: true }) });
      await assert.rejects(restarted.readAttachment({ sessionId: "one" }, uploaded.attachmentId), {
        code: "vibe64_agent_attachment_expired", statusCode: 410
      });
      const retained = await store.readConversationLog("one");
      assert.equal(retained[0].user.attachments[0].fileName, "screen.png");
      assert.equal(retained[0].user.text, "Inspect [Image #1]");
    });
  });
}

test("OpenCode terminal attachments use authorized retained files without submitting input", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, env, runtime, store } = await fixture(root);
    const writes = [];
    let ownerOnly = false;
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      attachments, defaultProviderId: "opencode",
      readAssistantAccess: async () => ({ available: true, ownerOnly, connectionIdentity: "shared-1" }),
      providers: [{ id: "opencode", transportId: "opencode_test",
        async startTerminal({ sessionId }) { return { ok: true, id: `terminal-${sessionId}` }; },
        async writeTerminal(context, input) { writes.push({ context, input }); return { ok: true }; }
      }]
    });
    const owner = { role: "owner", username: "owner" };
    const member = { role: "user", username: "member" };
    // The member opens both, so the member and the owner may type into them (only the opener or the owner may).
    await manager.startTerminal("one", {}, { runtime, vibe64User: member });
    await manager.startTerminal("two", {}, { runtime, vibe64User: member });
    const uploaded = await upload(attachments);
    await manager.writeTerminal("one", "terminal-one", "/etc/passwd\r", {
      attachmentIds: [uploaded.attachmentId], attachments: [{ path: "/etc/passwd" }]
    }, { runtime, vibe64User: member });
    assert.equal(writes.length, 1);
    const [{ path: retainedPath }] = writes[0].input.input.attachments;
    assert.ok(retainedPath.startsWith(store.paths("one").artifactsRoot));
    assert.equal(writes[0].input.data, `[${retainedPath}] `);
    assert.doesNotMatch(writes[0].input.data, /[\r\n]/u);
    assert.equal(writes[0].context.vibe64User.username, "member");
    await utimes(uploaded.path, new Date(0), new Date(0));
    await prepareCodexAttachmentStorage({ env });
    assert.equal(await readFile(retainedPath, "utf8"), "attachment bytes");

    await assert.rejects(manager.writeTerminal("two", "terminal-two", "ignored", {
      attachmentIds: [uploaded.attachmentId]
    }, { runtime, vibe64User: member }));
    assert.equal(writes.length, 1);
    ownerOnly = true;
    await assert.rejects(manager.writeTerminal("one", "terminal-one", "ignored", {
      attachmentIds: [uploaded.attachmentId]
    }, { runtime, vibe64User: member }), { code: "vibe64_assistant_owner_required" });
    assert.equal(writes.length, 1);
    await manager.writeTerminal("one", "terminal-one", "ordinary input", {
      attachments: [{ path: "/etc/passwd" }]
    }, { runtime, vibe64User: owner });
    assert.deepEqual(writes[1].input.input.attachments, []);
    assert.equal(writes[1].input.data, "ordinary input");
  });
});

test("attachment reads and sends reject other sessions, invalid IDs and expired uploads", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, env } = await fixture(root);
    const uploaded = await upload(attachments);
    for (const id of [uploaded.attachmentId, "../../etc/passwd"]) {
      await assert.rejects(attachments.readAttachment({ sessionId: "two" }, id));
      await assert.rejects(attachments.prepareMessage({ sessionId: "two" }, { message: "Inspect", attachmentIds: [id] }));
    }
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(uploaded.path, old, old);
    await prepareCodexAttachmentStorage({ env });
    await assert.rejects(attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [uploaded.attachmentId] }), /no longer available/u);
  });
});

test("draft uploads support preview and deletion while historical request attachments remain retained", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, env } = await fixture(root);
    const uploaded = await upload(attachments, "unsafe.svg");
    const opened = await attachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId);
    assert.equal(opened.attachment.contentType, "application/octet-stream");
    await opened.fileHandle.close();
    const pin = path.join(path.dirname(uploaded.path), ".suggestion-pin-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    await writeFile(pin, "2026-09-01T00:00:00.000Z\n");
    // A pinned upload is present for renewal as for reading and sending: the pin is no second file in its folder.
    assert.deepEqual(await attachments.renewAttachments({ sessionId: "one" }, { attachmentIds: [uploaded.attachmentId] }),
      { ok: true, renewed: [uploaded.attachmentId], missing: [] });
    await prepareCodexAttachmentStorage({ env, now: Date.now() + 3600000 });
    assert.equal(await readFile(uploaded.path, "utf8"), "attachment bytes");
    await assert.rejects(attachments.deleteAttachment({ sessionId: "one" }, { attachmentId: uploaded.attachmentId }), /historical message request/u);
    await rm(pin);
    await attachments.deleteAttachment({ sessionId: "one" }, { attachmentId: uploaded.attachmentId });
    await assert.rejects(readFile(uploaded.path), { code: "ENOENT" });
  });
});

test("Codex and OpenCode translate the same resolved image into native input and leave other files as path references", async () => {
  const attachments = [
    { attachmentId: "image", fileName: "a b.png", path: "/session/artifacts/a b.png", contentType: "image/png" },
    { attachmentId: "file", fileName: "data.csv", path: "/session/artifacts/data.csv", contentType: "application/octet-stream" }
  ];
  let codexInput;
  await sendCodexAppServerPromptForSession({
    attachments, prompt: "Inspect [Image #1] and [File #1]", threadId: "thread", workdir: "/session",
    provider: { async sendTurn(_id, input) { codexInput = codexTurnInput(input); return { id: "turn" }; } }
  });
  assert.deepEqual(codexInput, [
    { type: "text", text: "Inspect [Image #1] and [File #1]", text_elements: [] },
    { type: "localImage", path: attachments[0].path }
  ]);
  let openCodeInput;
  const client = createOpenCodeServerClient({
    baseUrl: "http://127.0.0.1:4096", password: "test",
    fetchImpl: async (url, init) => {
      if (init.method === "GET") return new Response(JSON.stringify({ permission: [] }));
      if (new URL(url).pathname.endsWith("/prompt_async")) openCodeInput = JSON.parse(init.body);
      return new Response(JSON.stringify({ info: { id: "message" } }), { headers: { "content-type": "application/json" } });
    }
  });
  await client.prompt("session", { prompt: { text: "Inspect" }, attachments });
  assert.deepEqual(openCodeInput.parts, [
    { type: "text", text: "Inspect" },
    { type: "file", mime: "image/png", filename: "a b.png", url: "file:///session/artifacts/a%20b.png" }
  ]);
});

test("temporary conversation sends resolve shared uploads without retaining them past explicit cleanup", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, runtime, store } = await fixture(root);
    let delivered;
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      attachments,
      providers: [{ id: "codex", transportId: "codex_test", async startConversationTurn(_context, input) {
        delivered = input;
        return { ok: true };
      } }]
    });
    const uploaded = await upload(attachments);
    // A temporary conversation's draft upload is stored with the session's, so a renewal finds it.
    assert.deepEqual(await attachments.renewAttachments({ sessionId: "one" }, { attachmentIds: [uploaded.attachmentId] }), {
      ok: true, renewed: [uploaded.attachmentId], missing: []
    });
    await manager.startConversationTurn("one", {
      message: "Inspect", attachmentIds: [uploaded.attachmentId]
    }, { runtime });
    assert.equal(delivered.attachments[0].path, uploaded.path);
    assert.equal(delivered.displayAttachments[0].reference, "[Image #1]");
    await assert.rejects(readFile(path.join(store.paths("one").artifactsRoot, "attachments", uploaded.attachmentId, "file")), { code: "ENOENT" });
    await attachments.deleteAttachment({ sessionId: "one" }, { attachmentId: uploaded.attachmentId });
    await assert.rejects(readFile(uploaded.path), { code: "ENOENT" });
  });
});


// The session can write its attachments folder: a folder there the editor did not write (a name that is no
// attachment id, a record it cannot read) is not this conversation's, and never stops its close.
test("closing a conversation removes its attachments and passes over entries of the folder the editor did not write", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, store } = await fixture(root);
    const ours = await upload(attachments, "ours.png");
    const theirs = await upload(attachments, "theirs.png");
    await attachments.prepareMessage({ sessionId: "one" }, { message: "Ours", attachmentIds: [ours.attachmentId] }, { conversationId: "A" });
    await attachments.prepareMessage({ sessionId: "one" }, { message: "Theirs", attachmentIds: [theirs.attachmentId] }, { conversationId: "B" });
    const kept = path.join(store.paths("one").artifactsRoot, "attachments");
    const unreadable = "8f0c3a52-6c1e-4f3b-9a51-2d7e9b6c4a10";
    await mkdir(path.join(kept, "not-an-id"));
    await mkdir(path.join(kept, unreadable));
    await writeFile(path.join(kept, unreadable, "attachment.json"), "{");

    await attachments.deleteConversationAttachments({ sessionId: "one" }, { conversationId: "A" });

    await assert.rejects(stat(path.join(kept, ours.attachmentId)), { code: "ENOENT" });
    assert.ok((await stat(path.join(kept, theirs.attachmentId, "file"))).isFile(), "another conversation's stays");
    assert.ok((await stat(path.join(kept, "not-an-id"))).isDirectory());
    assert.equal(await readFile(path.join(kept, unreadable, "attachment.json"), "utf8"), "{");
  });
});

test("saved attachment reads reject symlink replacement and other project identities", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, env } = await fixture(root);
    const uploaded = await upload(attachments);
    const prepared = await attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [uploaded.attachmentId] });
    const otherRoot = path.join(root, "other-project");
    await mkdir(otherRoot);
    const other = await fixture(otherRoot);
    const otherAttachments = createSessionAttachments({ env, project: other.project });
    await assert.rejects(otherAttachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId));
    await rm(prepared.attachments[0].path);
    await symlink(uploaded.path, prepared.attachments[0].path);
    // Refused by the one rule for links in session-writable folders (filesBeneath), with its clear message.
    await assert.rejects(attachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId), { code: "vibe64_path_link", status: 403 });
  });
});

test("shared admission rejects excess files and closing sessions before upload", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, store } = await fixture(root);
    await assert.rejects(attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: Array.from({ length: 11 }, (_, i) => String(i)) }), /at most 10/u);
    await store.writeStatus("one", VIBE64_SESSION_STATUS.ARCHIVED);
    await assert.rejects(attachments.uploadAttachment({ sessionId: "one" }, { fileName: "closed.png", stream: Readable.from(["data"]) }), /closing/u);
  });
});

test("uploads log one stored line, and one refused line with the refusal's code, never the file name", async () => {
  await withTemporaryRoot(async (root) => {
    const { lines, logger } = recordingLogger();
    const { attachments, store } = await fixture(root, { logger });
    const uploaded = await upload(attachments, "private-name.png");
    const empty = await attachments.uploadAttachment({ sessionId: "one" }, {
      fileName: "private-empty.png", contentType: "image/png", stream: Readable.from([])
    });
    assert.equal(empty.ok, false);
    await store.writeStatus("one", VIBE64_SESSION_STATUS.ARCHIVED);
    await assert.rejects(attachments.uploadAttachment({ sessionId: "one" }, { fileName: "closed.png", stream: Readable.from(["data"]) }), /closing/u);
    assert.deepEqual(lines.map(({ level, fields }) => ({ level, fields: { ...fields, component: undefined } })), [
      { level: "info", fields: {
        event: "vibe64.agent-attachment.stored", sessionId: "one", attachmentId: uploaded.attachmentId,
        bytes: 16, mediaType: "text/html", extension: ".png", component: undefined
      } },
      { level: "info", fields: {
        event: "vibe64.agent-attachment.refused", sessionId: "one", code: empty.code, status: empty.statusCode,
        component: undefined
      } },
      { level: "info", fields: {
        event: "vibe64.agent-attachment.refused", sessionId: "one", code: "vibe64_agent_attachment_session_unavailable",
        status: 409, component: undefined
      } }
    ]);
    assert.doesNotMatch(JSON.stringify(lines), /private-/u);
  });
});

test("renewing uploads answers which are still present and which are gone, and refuses bad ids", async () => {
  await withTemporaryRoot(async (root) => {
    const { lines, logger } = recordingLogger();
    const { attachments } = await fixture(root, { logger });
    const uploaded = await upload(attachments);
    const gone = "8f0c3a52-6c1e-4f3b-9a51-2d7e9b6c4a10";
    const old = new Date(Date.now() - 20 * 60 * 1000);
    await utimes(uploaded.path, old, old);
    assert.deepEqual(await attachments.renewAttachments({ sessionId: "one" }, { attachmentIds: [uploaded.attachmentId, gone] }), {
      ok: true, renewed: [uploaded.attachmentId], missing: [gone]
    });
    assert.ok((await stat(uploaded.path)).mtimeMs > old.getTime() + 10 * 60 * 1000);
    const missingLine = lines.find(({ fields }) => fields.event === "vibe64.agent-attachment.missing");
    assert.deepEqual({ ...missingLine.fields, component: undefined }, {
      event: "vibe64.agent-attachment.missing", sessionId: "one", attachmentIds: [gone], component: undefined
    });
    for (const attachmentIds of [undefined, [], "x", ["../../etc/passwd"], [42], Array.from({ length: 33 }, () => gone)]) {
      await assert.rejects(attachments.renewAttachments({ sessionId: "one" }, { attachmentIds }), { status: 400 });
    }
  });
});
