import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import Fastify from "fastify";
import { configureVibe64Host } from "@local/vibe64-execution/server";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { resolveDefaultLocalEditorSystemRoot } from "@local/vibe64-core/server/studioRoots";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";
import {
  registerMultipartSupport
} from "@jskit-ai/uploads-runtime/server/multipart/registerMultipartSupport";

import {
  CODEX_ATTACHMENT_LIMITS,
  CODEX_ATTACHMENT_MAX_BYTES,
  CODEX_ATTACHMENT_REQUEST_BODY_LIMIT_BYTES,
  cleanupCodexAttachments,
  prepareCodexAttachmentStorage,
  releaseCodexSessionAttachments,
  renewCodexAttachments,
  storeCodexAttachment
} from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import {
  acquireAttachmentSessionLock,
  attachmentHostDirectory
} from "../../packages/vibe64-terminals/src/server/codexAttachmentFolders.js";
import {
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV,
  codexAttachmentHostRoot,
  prepareCodexAttachmentRoot
} from "../../packages/vibe64-runtime/src/server/codexAttachmentPaths.js";
import {
  registerRoutes
} from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { createCodexSessionRegistration } from "../../packages/vibe64-terminals/src/server/codexSessionRegistration.js";
import {
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import {
  tryAcquireExclusiveFileLock
} from "../../packages/vibe64-execution/src/server/engines/fileLock.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

// A cleanup that finds its folder or session busy retries after one to five seconds; tests that release the lock and
// wait for that retry have it retry this often instead, so they wait for the lock, not the clock.
const BUSY_RETRY_MS = 10;

test("assistant attachment route reads one bounded multipart file into the upload action", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-route-test-"));
  const app = testApp();
  const source = Readable.from([Buffer.from("multipart bytes")]);
  const readSingleMultipartFile = test.mock.fn(async () => ({
    fileName: "café.txt",
    mimeType: "text/plain",
    stream: source
  }));
  const parts = test.mock.fn(() => (async function *attachmentParts() {
    yield {
      fieldname: "file",
      file: source,
      filename: "café.txt",
      mimetype: "text/plain",
      type: "file"
    };
  })());
  const executeAction = test.mock.fn(async ({ input }) => ({
    fileName: input.fileName,
    ok: true
  }));

  try {
    registerRoutes(app.http, {
      fastify: app.fastify,
      projectContext: explicitProjectContext(root),
      terminals: app.terminals,
      uploads: { readSingleMultipartFile }
    });

    const attachmentRoute = app.registeredRoutes.find((route) => {
      return route.method === "POST" && route.path.endsWith("/sessions/:sessionId/agent-attachments");
    });

    assert.ok(attachmentRoute);
    assert.equal(attachmentRoute.options.body, undefined);
    assert.equal(attachmentRoute.options.bodyLimit, CODEX_ATTACHMENT_REQUEST_BODY_LIMIT_BYTES);

    const reply = testReply();
    await attachmentRoute.handler({
      executeAction,
      headers: { host: "localhost" },
      ip: "127.0.0.1",
      params: {
        sessionId: "session-1",
        slug: "project"
      },
      parts
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.body, {
      fileName: "café.txt",
      ok: true
    });
    assert.equal(readSingleMultipartFile.mock.callCount(), 0);
    assert.deepEqual(parts.mock.calls[0].arguments[0], {
      throwFileSizeLimit: true,
      limits: {
        fileSize: CODEX_ATTACHMENT_MAX_BYTES,
        files: 2,
        parts: 2
      }
    });
    const action = executeAction.mock.calls[0].arguments[0];
    assert.equal(action.actionId, "vibe64.terminals.agent-attachment.upload");
    assert.equal(action.input.sessionId, "session-1");
    assert.equal(action.input.stream, source);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("assistant attachment route refuses a request that is not multipart and stores nothing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-route-no-parts-test-"));
  const harness = await realAttachmentRouteHarness(root);
  try {
    const reply = await harness.fastify.inject({
      headers: { "content-type": "application/json" },
      method: "POST",
      payload: "{}",
      url: harness.url
    });
    assert.equal(reply.statusCode, 406);
    assert.match(reply.json().message, /the request is not multipart/u);
    assert.deepEqual(harness.actions, []);
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("real multipart parsing accepts exactly one file and removes a stored first file when extras follow", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-http-route-test-"));
  const harness = await realAttachmentRouteHarness(root);
  try {
    const acceptedReply = await injectRealMultipart(harness, [
      { contents: Buffer.from([0, 1, 2, 255]), fileName: "one.bin", name: "file" }
    ]);
    assert.equal(acceptedReply.statusCode, 200);
    assert.equal(acceptedReply.json().size, 4);
    assert.equal(harness.actions.filter((action) => action.actionId.endsWith(".upload")).length, 1);

    harness.actions.length = 0;
    const rejectedReply = await injectRealMultipart(harness, [
      { contents: "first", fileName: "first.txt", name: "file" },
      { contents: "second", fileName: "second.txt", name: "file" }
    ]);
    assert.equal(rejectedReply.statusCode, 400);
    assert.match(rejectedReply.body, /Validation failed/u);
    assert.deepEqual(harness.actions.map((action) => action.actionId), [
      "vibe64.terminals.agent-attachment.upload",
      "vibe64.terminals.agent-attachment.delete"
    ]);
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("real multipart parsing rejects missing, ordered field, and misnamed file parts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-http-shape-test-"));
  const harness = await realAttachmentRouteHarness(root);
  try {
    const rejectedShapes = [
      {
        label: "no file",
        parts: []
      },
      {
        label: "field before file",
        parts: [
          { contents: "metadata", name: "description" },
          { contents: "file", fileName: "after.txt", name: "file" }
        ]
      },
      {
        label: "wrong file field",
        parts: [
          { contents: "file", fileName: "wrong.txt", name: "attachment" }
        ]
      },
      {
        label: "blank file field",
        parts: [
          { contents: "file", fileName: "blank.txt", name: "" }
        ]
      }
    ];

    for (const rejected of rejectedShapes) {
      harness.actions.length = 0;
      const reply = await injectRealMultipart(harness, rejected.parts);
      assert.equal(reply.statusCode, 400, rejected.label);
      assert.match(reply.body, /Validation failed/u, rejected.label);
      assert.deepEqual(harness.actions, [], rejected.label);
    }
    // A file followed by a field is rolled back too: the drain test below proves it with a file nobody read.
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("real multipart parsing drains file streams when the action returns or throws without consuming them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-http-drain-test-"));
  const harness = await realAttachmentRouteHarness(root);
  try {
    harness.setUploadAction(async () => ({
      attachmentId: "11111111-1111-4111-8111-111111111111",
      ok: true,
      size: 0
    }));
    const accepted = await injectRealMultipart(harness, [
      { contents: "unconsumed", fileName: "return.txt", name: "file" }
    ], 1_000);
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().ok, true);
    assert.deepEqual(harness.actions.map((action) => action.actionId), [
      "vibe64.terminals.agent-attachment.upload"
    ]);

    harness.actions.length = 0;
    const rolledBack = await injectRealMultipart(harness, [
      { contents: "unconsumed", fileName: "rollback.txt", name: "file" },
      { contents: "not allowed", name: "description" }
    ], 1_000);
    assert.equal(rolledBack.statusCode, 400);
    assert.match(rolledBack.body, /Validation failed/u);
    assert.deepEqual(harness.actions.map((action) => action.actionId), [
      "vibe64.terminals.agent-attachment.upload",
      "vibe64.terminals.agent-attachment.delete"
    ]);

    harness.actions.length = 0;
    harness.setUploadAction(async () => {
      throw new Error("Action stopped before reading the attachment.");
    });
    const rejected = await injectRealMultipart(harness, [
      { contents: "unconsumed", fileName: "throw.txt", name: "file" }
    ], 1_000);
    assert.equal(rejected.statusCode, 500);
    assert.match(rejected.body, /Action stopped before reading the attachment/u);
    assert.deepEqual(harness.actions.map((action) => action.actionId), [
      "vibe64.terminals.agent-attachment.upload"
    ]);
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("real multipart parsing accepts a file of exactly the limit and rejects the next byte", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-http-boundary-test-"));
  // The limit is the route's own option, small here; the product's 500 MiB is asserted once, below.
  const limit = 64;
  const harness = await realAttachmentRouteHarness(root, { attachmentMaxBytes: limit });
  try {
    harness.setUploadAction(async (action) => {
      let size = 0;
      for await (const chunk of action.input.stream) {
        size += chunk.length;
      }
      if (action.input.stream.truncated) {
        const error = new Error("Attachment file is too large. Maximum allowed size is 500 MiB.");
        error.statusCode = 413;
        throw error;
      }
      return { ok: true, size };
    });

    const exactReply = await injectRealMultipart(harness, [
      { contents: Buffer.alloc(limit, 0x61), fileName: "boundary.bin", name: "file" }
    ]);
    assert.equal(exactReply.statusCode, 200);
    assert.equal(exactReply.json().size, limit);

    const oversizedReply = await injectRealMultipart(harness, [
      { contents: Buffer.alloc(limit + 1, 0x61), fileName: "boundary.bin", name: "file" }
    ]);
    assert.equal(oversizedReply.statusCode, 413);
    assert.match(oversizedReply.body, /too large/u);
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("the attachment upload route reads at most the product's 500 MiB unless a test gives it another limit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-default-limit-test-"));
  const harness = await realAttachmentRouteHarness(root);
  try {
    const reply = await injectRealMultipart(harness, [
      { contents: "small", fileName: "note.txt", name: "file" }
    ]);
    assert.equal(reply.statusCode, 200, reply.body);
    assert.deepEqual(harness.partsOptions, [{
      throwFileSizeLimit: true,
      limits: { fileSize: CODEX_ATTACHMENT_MAX_BYTES, files: 2, parts: 2 }
    }]);
    assert.equal(CODEX_ATTACHMENT_MAX_BYTES, 500 * 1024 * 1024);
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("the attachment limit is 500 MiB and the request body limit leaves room for the multipart framing", () => {
  assert.equal(CODEX_ATTACHMENT_MAX_BYTES, 500 * 1024 * 1024);
  assert.ok(CODEX_ATTACHMENT_REQUEST_BODY_LIMIT_BYTES > CODEX_ATTACHMENT_MAX_BYTES);
});

test("Codex attachment streams preserve binary bytes and atomically expose the final file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-stream-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        contentType: "application/octet-stream",
        fileName: "café 📄.bin",
        stream: upload
      },
      sessionId: "stream-session"
    });
    upload.write(Buffer.from([0, 1, 2, 3]));

    const partial = await waitForOnlyAttachmentFile(root);
    assert.match(partial, /^\.uploading-/u);

    upload.end(Buffer.from([254, 255]));
    const result = await storing;
    assert.equal(result.ok, true);
    assert.equal(result.fileName, "caf_ _.bin");
    assert.equal(result.size, 6);
    assert.deepEqual(await readFile(result.path), Buffer.from([0, 1, 2, 3, 254, 255]));
    assert.deepEqual(await attachmentFiles(root), [result.fileName]);

    await cleanupCodexAttachments("/source/project", "stream-session", result.attachmentId, { env });
    assert.deepEqual(await attachmentFiles(root), []);
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("managed attachment files and directories honor the shared-process umask contract", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-mode-test-"));
  configureVibe64Host({ sharedGroupAccess: true });
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "permissions.txt", stream: Readable.from(["permissions"]) },
      sessionId: "permissions-session"
    });
    assert.equal(result.ok, true);
    assert.equal((await stat(result.path)).mode & 0o777, 0o660);
    assert.equal((await stat(path.dirname(result.path))).mode & 0o777, 0o770);
    assert.equal((await stat(path.dirname(path.dirname(result.path)))).mode & 0o777, 0o770);
    await cleanupCodexAttachments("/source/project", "permissions-session", "", { env });
  } finally {
    configureVibe64Host(null);
    await rm(root, { force: true, recursive: true });
  }
});

test("duplicate Unicode filenames receive isolated attachment ids and paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-duplicate-test-"));
  try {
    const env = attachmentRootEnv(root);
    const results = await Promise.all(["first", "second"].map((contents) => (
      storeCodexAttachment({
        env,
        executionRoot: "/source/project",
        input: {
          fileName: "résumé.txt",
          stream: Readable.from([contents])
        },
        sessionId: "duplicate-session"
      })
    )));

    assert.notEqual(results[0].attachmentId, results[1].attachmentId);
    assert.notEqual(results[0].path, results[1].path);
    assert.deepEqual(await Promise.all(results.map((result) => readFile(result.path, "utf8"))), [
      "first",
      "second"
    ]);
    await cleanupCodexAttachments("/source/project", "duplicate-session", "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("configured-size overflow and empty streams leave no partial attachment", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-invalid-test-"));
  try {
    const env = attachmentRootEnv(root);
    const tooLarge = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        fileName: "too-large.bin",
        stream: Readable.from([Buffer.from("12345")])
      },
      maxBytes: 4,
      sessionId: "limit-session"
    });
    const empty = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        fileName: "empty.txt",
        stream: Readable.from([])
      },
      sessionId: "empty-session"
    });

    assert.deepEqual(tooLarge, {
      code: "vibe64_agent_attachment_too_large",
      error: "Attachment file is too large. Maximum allowed size is 4 bytes.",
      ok: false,
      statusCode: 413
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "vibe64_agent_attachment_empty");
    assert.deepEqual(await attachmentFiles(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// Repeated uploads must not fill the disk the editor's state lives on: each session, and all sessions together, hold
// at most so many unsent uploads and bytes, and the attachment root's disk keeps a free-space floor. Under the session's
// lock, an upload past a limit is refused before its stream is read, and one that would cross a limit stops there.
test("unsent uploads are capped per session, in all sessions and by the disk's free space, refused before they are written", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-limits-test-"));
  const env = attachmentRootEnv(root);
  let free = Number.MAX_SAFE_INTEGER;
  let lockedWhileChecked = true;
  const limits = { sessionCount: 2, sessionBytes: 10, totalCount: 3, totalBytes: 14, freeBytesFloor: 100 };
  // The free space is read last of the limits: the session's lock must be held then.
  const freeBytes = (sessionId) => async () => {
    const lock = await acquireAttachmentSessionLock("/source/project", sessionId, { env }, { waitMs: 0 });
    if (lock.release) {
      lockedWhileChecked = false;
      await lock.release();
    }
    return free;
  };
  try {
    const store = (sessionId, contents) => (
      storeCodexAttachment({
        env,
        executionRoot: "/source/project",
        freeBytes: freeBytes(sessionId),
        input: { fileName: "upload.bin", stream: Readable.from([Buffer.from(contents)]) },
        limits,
        sessionId
      })
    );
    // A stream nothing writes to: reading it would never end, so an answer proves it was refused unread.
    const unread = async (sessionId) => {
      const stream = new PassThrough();
      try {
        return await storeCodexAttachment({
          env,
          executionRoot: "/source/project",
          freeBytes: freeBytes(sessionId),
          input: { fileName: "unread.bin", stream },
          limits,
          sessionId
        });
      } finally {
        assert.equal(stream.readableEnded, false);
        stream.destroy();
      }
    };

    assert.equal((await store("first-session", "123456")).ok, true);
    assert.deepEqual(await store("first-session", "12345"), {
      code: "vibe64_agent_attachment_session_full",
      error: "This session's unsent attachments may take at most 10 bytes together. Send or remove some, then attach this file again.",
      ok: false,
      statusCode: 413
    }, "an upload that would cross the session's bytes stops there");
    assert.equal((await store("first-session", "1234")).ok, true, "one that fits is stored");
    assert.deepEqual(await unread("first-session"), {
      code: "vibe64_agent_attachment_session_count",
      error: "This session already holds 2 unsent attachments, the most it may hold. Send or remove some, then attach this file again.",
      ok: false,
      statusCode: 429
    });
    limits.sessionCount = 5;
    assert.equal((await unread("first-session")).code, "vibe64_agent_attachment_session_full", "a full session is refused unread");

    assert.deepEqual(await store("second-session", "12345"), {
      code: "vibe64_agent_attachment_storage_full",
      error: "This workspace's unsent attachments may take at most 14 bytes together. Send or remove some, or wait for unused ones to expire, then attach this file again.",
      ok: false,
      statusCode: 413
    }, "another session stops at what all sessions may hold");
    assert.equal((await store("second-session", "1234")).ok, true);
    assert.equal((await unread("third-session")).code, "vibe64_agent_attachment_storage_count");
    assert.equal((await unread("third-session")).statusCode, 429);

    limits.totalCount = 10;
    limits.totalBytes = 100;
    free = 103;
    assert.deepEqual(await store("third-session", "12345"), {
      code: "vibe64_agent_attachment_disk_full",
      error: "The workspace's disk is too full to store attachments. Free some space, then attach this file again.",
      ok: false,
      statusCode: 507
    }, "an upload stops at the disk's free-space floor");
    free = 100;
    assert.equal((await unread("third-session")).code, "vibe64_agent_attachment_disk_full");

    assert.equal(lockedWhileChecked, true, "the limits are checked under the session's lock");
    assert.equal((await attachmentFiles(root)).length, 3, "nothing refused is left behind");
    assert.ok(CODEX_ATTACHMENT_LIMITS.sessionBytes >= 10 * CODEX_ATTACHMENT_MAX_BYTES, "a session holds ten files of the largest size");
  } finally {
    for (const sessionId of ["first-session", "second-session"]) await cleanupCodexAttachments("/source/project", sessionId, "", { env });
    await rm(root, { force: true, recursive: true });
  }
});

// One session's uploads run one at a time (its write lock), but uploads in two sessions run at once: one that starts
// while another streams counts the most that one may still write, so together they never pass what all sessions may
// hold.
test("an upload in another session counts the room an upload still streaming may take", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-concurrent-limits-test-"));
  const env = attachmentRootEnv(root);
  const limits = { sessionCount: 50, sessionBytes: 100, personCount: 50, personBytes: 100, totalCount: 50, totalBytes: 10 };
  const store = (sessionId, stream) => storeCodexAttachment({
    env,
    executionRoot: "/source/project",
    freeBytes: async () => Number.MAX_SAFE_INTEGER,
    input: { fileName: "upload.bin", stream },
    limits,
    sessionId
  });
  try {
    const streaming = new PassThrough();
    const started = once(streaming, "resume");
    const first = store("streaming-session", streaming);
    streaming.write(Buffer.from("12"));
    await started;
    const second = await store("other-session", Readable.from([Buffer.from("12345")]));
    streaming.end(Buffer.from("34567890"));
    const firstResult = await first;
    assert.equal(firstResult.ok, true, "the upload that started first takes the room it was given");
    assert.equal(second.code, "vibe64_agent_attachment_storage_full", "the other session's upload finds no room left");
    const stored = await Promise.all((await attachmentDataPaths(root)).map(async (file) => (await stat(file)).size));
    assert.ok(stored.reduce((sum, size) => sum + size, 0) <= limits.totalBytes, `stored ${stored.join("+")} bytes`);
  } finally {
    for (const sessionId of ["streaming-session", "other-session"]) await cleanupCodexAttachments("/source/project", sessionId, "", { env });
    await rm(root, { force: true, recursive: true });
  }
});

// One person's uploads, across every session they upload in, stop at the person's limit, so no one person takes all
// the room the workspace's limit leaves everyone. Who uploads is the upload action's signed-in person, kept in an
// index of the editor's own beside the files, never in the attachment's folder, which still holds exactly its file.
test("unsent uploads are capped per person across their sessions, the person kept beside the attachment folder", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-person-limits-test-"));
  const env = attachmentRootEnv(root);
  const limits = { personCount: 2, personBytes: 10, sessionCount: 50, sessionBytes: 100, totalCount: 50, totalBytes: 100 };
  const store = (sessionId, person, contents, stream = Readable.from([Buffer.from(contents)])) => storeCodexAttachment({
    env,
    executionRoot: "/source/project",
    freeBytes: async () => Number.MAX_SAFE_INTEGER,
    input: { fileName: "upload.bin", stream },
    limits,
    person,
    sessionId
  });
  try {
    const first = await store("ada-first", "ada", "123456");
    assert.equal(first.ok, true);
    assert.deepEqual(await store("ada-second", "ada", "12345"), {
      code: "vibe64_agent_attachment_person_full",
      error: "Your unsent attachments in this workspace's sessions may take at most 10 bytes together. " +
        "Send or remove some, or wait for unused ones to expire, then attach this file again.",
      ok: false,
      statusCode: 413
    }, "an upload in another of the person's sessions stops at what the person may hold");
    assert.equal((await store("ada-second", "ada", "1234")).ok, true);
    const unread = new PassThrough();
    assert.deepEqual(await store("ada-third", "ada", "", unread), {
      code: "vibe64_agent_attachment_person_count",
      error: "You already have 2 unsent attachments in this workspace's sessions, the most one person may have. " +
        "Send or remove some, or wait for unused ones to expire, then attach this file again.",
      ok: false,
      statusCode: 429
    }, "refused before the stream is read");
    assert.equal(unread.readableEnded, false);
    unread.destroy();
    assert.equal((await store("ada-second", "grace", "123456")).ok, true, "another person, even in that session, has room of their own");
    assert.equal((await store("no-person", "", "123456")).ok, true, "an upload no person made has no person's limit");

    // The attachment's folder holds its one file; the person is in the owners index beside the files root.
    const folder = attachmentHostDirectory("/source/project", "ada-first", first.attachmentId, { env });
    assert.deepEqual((await readdir(folder)).filter((name) => name !== ".lease-lock"), ["upload.bin"], "beside its lease's lock, its one file");
    const owners = path.join(codexAttachmentHostRoot({ env }), "owners");
    assert.deepEqual((await readdir(owners)).length, 3, "one entry per upload a person made");
    assert.doesNotMatch(await readFile(path.join(owners, first.attachmentId), "utf8"), /ada/u, "the index holds a key, not the person's id");
    assert.deepEqual(await renewCodexAttachments("/source/project", "ada-first", [first.attachmentId], { env }),
      { missing: [], retained: [first.attachmentId] }, "the attachment still renews");

    // Once the person's attachment is gone, its index entry goes at the next count and the person has room again.
    await cleanupCodexAttachments("/source/project", "ada-first", "", { env });
    const stale = new Date(Date.now() - 5 * 60_000);
    await utimes(path.join(owners, first.attachmentId), stale, stale);
    assert.equal((await store("ada-third", "ada", "123456")).ok, true);
    assert.equal((await readdir(owners)).includes(first.attachmentId), false, "a gone attachment's index entry is removed");
    assert.ok(CODEX_ATTACHMENT_LIMITS.personBytes < CODEX_ATTACHMENT_LIMITS.totalBytes, "one person never takes all the workspace's room");
    assert.ok(CODEX_ATTACHMENT_LIMITS.personBytes >= 2 * CODEX_ATTACHMENT_LIMITS.sessionBytes, "a person holds two full sessions");
  } finally {
    for (const sessionId of ["ada-first", "ada-second", "ada-third", "no-person"]) {
      await cleanupCodexAttachments("/source/project", sessionId, "", { env });
    }
    await rm(root, { force: true, recursive: true });
  }
});

test("the upload action passes its signed-in person, never the request's input, down to the attachment's storage", async () => {
  const calls = [];
  const conversations = createServiceAgentConversations({
    assistantContext: {},
    publishAgentSessionChanged: async () => null,
    sessionAccess: { runMainAgentWrite: async (sessionId, options, operation) => operation({ ...options, sessionId }) },
    sessionAgent: { uploadAttachment: async (sessionId, input, context) => { calls.push({ sessionId, input, context }); return { ok: true }; } }
  });
  const upload = createTerminalActions({ terminals: conversations })
    .find((action) => action.id === "vibe64.terminals.agent-attachment.upload");
  const input = { sessionId: "session-1", fileName: "a.txt", attachmentPerson: "someone-else" };
  await upload.execute(input, { actor: { id: "ada" } });
  await upload.execute(input, {});
  assert.deepEqual(calls.map((call) => call.input.attachmentPerson), ["ada", ""]);
  assert.equal(calls[0].context.person, undefined, "the person goes with the upload, not into the session's access options");
});

test("aborted Codex attachment streams reject and leave no partial file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-abort-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        fileName: "aborted.txt",
        stream: upload
      },
      sessionId: "abort-session"
    });
    upload.write("partial");
    await waitForOnlyAttachmentFile(root);
    upload.destroy(Object.assign(new Error("client disconnected"), {
      code: "ECONNRESET"
    }));

    await assert.rejects(storing, {
      code: "ECONNRESET",
      message: "client disconnected"
    });
    assert.deepEqual(await attachmentFiles(root), []);
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("attachment DELETE rejects traversal instead of touching sibling namespaces", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-delete-test-"));
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        fileName: "keep.txt",
        stream: Readable.from(["keep"])
      },
      sessionId: "delete-session"
    });

    await assert.rejects(
      () => cleanupCodexAttachments("/source/project", "delete-session", "..", { env }),
      {
        code: "vibe64_invalid_agent_attachment_id"
      }
    );
    assert.equal(await readFile(result.path, "utf8"), "keep");
    await cleanupCodexAttachments("/source/project", "delete-session", result.attachmentId, { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("accepted attachments renew their persisted and in-process 30-minute lease", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-renew-test-"));
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: {
        fileName: "renew.txt",
        stream: Readable.from(["renew"])
      },
      sessionId: "renew-session"
    });
    const old = new Date(Date.now() - 20 * 60 * 1000);
    await utimes(result.path, old, old);

    assert.deepEqual(await renewCodexAttachments(
      "/source/project",
      "renew-session",
      [result.attachmentId],
      { env }
    ), {
      missing: [],
      retained: [result.attachmentId]
    });
    assert.ok((await fileMtime(result.path)) > old.getTime());
    await cleanupCodexAttachments("/source/project", "renew-session", "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("an attachment lease held by another process is busy until that process releases it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-process-lock-test-"));
  let holder = null;
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "process-lock.txt", stream: Readable.from(["locked"]) },
      sessionId: "process-lock-session"
    });
    holder = await spawnExclusiveLockHolder(
      path.join(path.dirname(result.path), ".lease-lock"),
      root
    );

    assert.deepEqual(await renewCodexAttachments(
      "/source/project",
      "process-lock-session",
      [result.attachmentId],
      { env, lockWaitMs: 25 }
    ), {
      busy: [result.attachmentId],
      missing: [],
      retained: []
    });

    await holder.release();
    assert.deepEqual(await renewCodexAttachments(
      "/source/project",
      "process-lock-session",
      [result.attachmentId],
      { env, lockWaitMs: 25 }
    ), {
      missing: [],
      retained: [result.attachmentId]
    });
    await cleanupCodexAttachments(
      "/source/project",
      "process-lock-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    await holder?.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

test("SIGKILL releases an attachment lease for immediate renewal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-killed-lock-test-"));
  let holder = null;
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "killed-lock.txt", stream: Readable.from(["locked"]) },
      sessionId: "killed-lock-session"
    });
    holder = await spawnExclusiveLockHolder(
      path.join(path.dirname(result.path), ".lease-lock"),
      root
    );

    await holder.kill();
    assert.deepEqual(await renewCodexAttachments(
      "/source/project",
      "killed-lock-session",
      [result.attachmentId],
      { env, lockWaitMs: 250 }
    ), {
      missing: [],
      retained: [result.attachmentId]
    });
    await cleanupCodexAttachments(
      "/source/project",
      "killed-lock-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    await holder?.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

test("multi-attachment renewal records each lease after its own lock wait", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-renew-wait-test-"));
  const holders = [];
  try {
    const env = attachmentRootEnv(root);
    const [first, second] = await Promise.all([
      storeCodexAttachment({
        env,
        executionRoot: "/source/project",
        input: { fileName: "first-wait.txt", stream: Readable.from(["first"]) },
        sessionId: "renew-wait-session"
      }),
      storeCodexAttachment({
        env,
        executionRoot: "/source/project",
        input: { fileName: "second-wait.txt", stream: Readable.from(["second"]) },
        sessionId: "renew-wait-session"
      })
    ]);
    const old = new Date(Date.now() - (20 * 60 * 1000));
    await Promise.all([
      utimes(first.path, old, old),
      utimes(second.path, old, old)
    ]);
    holders.push(
      await spawnExclusiveLockHolder(
        path.join(path.dirname(first.path), ".lease-lock"),
        root
      ),
      await spawnExclusiveLockHolder(
        path.join(path.dirname(second.path), ".lease-lock"),
        root
      )
    );

    // Each lock is let go at a recorded moment, the second only once the first lease shows its renewal, so each
    // renewal time is checked against what happened, never against how fast the machine took each lock (every
    // attempt starts a process, which a loaded machine can hold back longer than any fixed gap allows).
    const releasedAt = [];
    let renewing = true;
    const firstRelease = delay(75).then(() => {
      releasedAt[0] = Date.now();
      return holders[0].release();
    });
    const secondRelease = (async () => {
      await firstRelease;
      while (renewing && !(await fileMtime(first.path) >= releasedAt[0])) await delay(5);
      releasedAt[1] = Date.now();
      await holders[1].release();
    })();
    const renewed = await renewCodexAttachments(
      "/source/project",
      "renew-wait-session",
      [first.attachmentId, second.attachmentId],
      { env, lockWaitMs: 750 }
    ).finally(() => {
      renewing = false;
    });
    await Promise.all([firstRelease, secondRelease]);
    assert.deepEqual(renewed, {
      missing: [],
      retained: [first.attachmentId, second.attachmentId]
    });

    const [firstMtime, secondMtime] = await Promise.all([
      fileMtime(first.path),
      fileMtime(second.path)
    ]);
    assert.ok(
      firstMtime >= releasedAt[0] && firstMtime <= releasedAt[1] && secondMtime >= releasedAt[1],
      `Expected each renewal after its own lock was let go (${releasedAt.join(", ")}); got ${firstMtime} and ${secondMtime}.`
    );
    await cleanupCodexAttachments(
      "/source/project",
      "renew-wait-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    await Promise.all(holders.map((holder) => holder.dispose()));
    await rm(root, { force: true, recursive: true });
  }
});

test("a cleanup timer in another process observes a later lease renewal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-cross-process-lease-test-"));
  let child = null;
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "cross-process.txt", stream: Readable.from(["keep"]) },
      sessionId: "cross-process-session"
    });
    const nearlyExpired = new Date(Date.now() - (30 * 60 * 1000) + 60_000);
    await utimes(result.path, nearlyExpired, nearlyExpired);

    const moduleUrl = new URL(
      "../../packages/vibe64-terminals/src/server/codexAttachments.js",
      import.meta.url
    ).href;
    // The other process's clock and timers are this test's: its cleanup timer, due when the attachment first expires
    // a minute out, runs when the test moves that clock on, after the renewal. Each outcome of a cleanup sets its next
    // timer (the next cleanup, or a scan of the session it emptied), which says the cleanup has decided.
    const childScript = `
      import { access } from "node:fs/promises";
      import { mock } from "node:test";
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
      const clockSetTimeout = globalThis.setTimeout;
      let timerSet = () => {};
      globalThis.setTimeout = (...args) => {
        const timer = clockSetTimeout(...args);
        timerSet();
        return timer;
      };
      const { prepareCodexAttachmentStorage } = await import(${JSON.stringify(moduleUrl)});
      await prepareCodexAttachmentStorage({
        env: { VIBE64_CODEX_ATTACHMENTS_ROOT: process.env.ATTACHMENT_TEST_ROOT }
      });
      process.stdout.write("READY\\n");
      await new Promise((resolve) => process.stdin.once("data", resolve));
      const decided = new Promise((resolve) => { timerSet = resolve; });
      mock.timers.tick(60_000);
      await decided;
      try {
        await access(process.env.ATTACHMENT_TEST_PATH);
        process.stdout.write("EXISTS\\n");
      } catch {
        process.stdout.write("MISSING\\n");
      }
    `;
    child = spawn(process.execPath, ["--input-type=module", "--eval", childScript], {
      env: {
        ...process.env,
        ATTACHMENT_TEST_PATH: result.path,
        ATTACHMENT_TEST_ROOT: root
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let output = "";
    let errors = "";
    let outputEnded = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.once("close", () => {
      outputEnded = true;
    });
    await waitForOutput(() => output, "READY", () => (
      outputEnded
        ? `the other process exited before it was ready${errors ? `: ${errors}` : ""}` : ""
    ));

    assert.deepEqual(await renewCodexAttachments(
      "/source/project",
      "cross-process-session",
      [result.attachmentId],
      { env }
    ), {
      missing: [],
      retained: [result.attachmentId]
    });
    child.stdin.end("renewed\n");
    const [exitCode] = await once(child, "exit");
    assert.equal(exitCode, 0, errors);
    assert.match(output, /EXISTS/u);
    assert.equal(await readFile(result.path, "utf8"), "keep");
    await cleanupCodexAttachments("/source/project", "cross-process-session", "", { env });
  } finally {
    // A check that failed before the renewal was signalled leaves the other process waiting for it: end it.
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    await rm(root, { force: true, recursive: true });
  }
});

test("Codex controller renews accepted attachments in the selected session source namespace", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-controller-renew-test-"));
  try {
    const env = attachmentRootEnv(root);
    const sessionId = "controller-renew-session";
    const executionRoot = path.join(root, "managed", "sessions", "active", sessionId, "source");
    const result = await storeCodexAttachment({
      env,
      executionRoot,
      input: {
        fileName: "renew-controller.txt",
        stream: Readable.from(["renew"])
      },
      sessionId
    });
    const old = new Date(Date.now() - 20 * 60 * 1000);
    await utimes(result.path, old, old);
    const { attachments: controller } = createCodexSessionRegistration({ logger: silentLogger, trackShutdownWork: work => work,
      listConnections: async () => [], codexAppServerProviderOptions: {}, publishSessionChanged: async () => null,
      connectionStatus: async () => true, publishConversation: async () => null, runtimeProfile: null,
      env: {
        ...env,
        VIBE64_RUNTIME_NAMESPACE: "test",
        VIBE64_WORKSPACE: "test"
      },
      project: {
        createRuntime() {
          return {
            async getSession() {
              return {
                metadata: {
                  source_kind: "session_clone",
                  source_path: executionRoot,
                  source_path_authority: "managed_session_source"
                },
                sessionId,
                sessionRoot: path.join(root, "runtime", "sessions", "active", sessionId)
              };
            },
            getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
          };
        },
        createRuntimeWithoutSource(options) { return this.createRuntime(options); }
      }
    });

    assert.deepEqual(await controller.renewAttachments(sessionId, [result.attachmentId]), {
      missing: [],
      ok: true,
      retained: [result.attachmentId]
    });
    assert.ok((await fileMtime(result.path)) > old.getTime());
    await cleanupCodexAttachments(executionRoot, sessionId, "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("shared upload, Codex renewal, and cleanup use the configured attachment root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-controller-env-test-"));
  const configuredRoot = path.join(root, "configured-root");
  const sessionId = "controller-configured-root-session";
  const executionRoot = path.join(root, "sessions", "active", sessionId, "source");
  const env = {
    [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: configuredRoot,
    VIBE64_RUNTIME_NAMESPACE: "test",
    VIBE64_WORKSPACE: "test"
  };
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "runtime")
  });
  const runtime = { store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const project = { createRuntime: () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } };
  const attachments = createSessionAttachments({ env, project });
  const { attachments: controller } = createCodexSessionRegistration({ listConnections: async () => [], codexAppServerProviderOptions: {},
    logger: silentLogger, publishSessionChanged: async () => null, connectionStatus: async () => true, trackShutdownWork: work => work,
    publishConversation: async () => null, env, project, runtimeProfile: null });
  try {
    await store.createSession({
      metadata: {
        source_kind: "session_clone",
        source_path: executionRoot,
        source_path_authority: "managed_session_source"
      },
      runtimeKind: "genesis",
      sessionId,
      status: VIBE64_SESSION_STATUS.ACTIVE
    });
    await mkdir(executionRoot, { recursive: true });
    const upload = await attachments.uploadAttachment({ sessionId }, {
      fileName: "configured.txt",
      stream: Readable.from(["configured"])
    });
    assert.equal(upload.ok, true, JSON.stringify(upload));
    assert.equal(upload.path.startsWith(`${configuredRoot}${path.sep}`), true);

    const old = new Date(Date.now() - 20 * 60 * 1000);
    await utimes(upload.path, old, old);
    assert.deepEqual(await controller.renewAttachments(sessionId, [upload.attachmentId]), {
      missing: [],
      ok: true,
      retained: [upload.attachmentId]
    });
    assert.ok((await fileMtime(upload.path)) > old.getTime());
    assert.deepEqual(await attachments.deleteAttachment({ sessionId }, {
      attachmentId: upload.attachmentId
    }), {
      attachmentId: upload.attachmentId,
      ok: true
    });
    await assert.rejects(() => access(upload.path), { code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("shared attachment admission rejects persisted and in-flight session closing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-closing-session-test-"));
  const metadata = (sessionId, closingReason = "") => ({
    source_kind: "session_clone",
    source_path: path.join(root, "managed", "sessions", "active", sessionId, "source"),
    source_path_authority: "managed_session_source",
    ...(closingReason ? { session_closing_reason: closingReason } : {})
  });
  const env = {
    [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root,
    VIBE64_RUNTIME_NAMESPACE: "test",
    VIBE64_WORKSPACE: "test"
  };
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "runtime")
  });
  try {
    await store.createSession({
      metadata: metadata("persisted-closing", "archived"),
      runtimeKind: "genesis",
      sessionId: "persisted-closing",
      status: VIBE64_SESSION_STATUS.ACTIVE
    });
    await store.createSession({
      metadata: metadata("in-flight-closing"),
      runtimeKind: "genesis",
      sessionId: "in-flight-closing",
      status: VIBE64_SESSION_STATUS.ACTIVE
    });
    const runtime = { store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
    const persistedAttachments = createSessionAttachments({
      env,
      project: { createRuntime: () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }
    });
    await assert.rejects(persistedAttachments.uploadAttachment({ sessionId: "persisted-closing" }, {
      fileName: "blocked.txt",
      stream: Readable.from(["blocked"])
    }), {
      code: "vibe64_agent_attachment_session_unavailable",
      statusCode: 409,
      message: "Session is archived. Attachments cannot be added while it is closing."
    });

    let sessionReads = 0;
    const racingAttachments = createSessionAttachments({
      env,
      project: {
        createRuntime() {
          return {
            store,
            async getSession(sessionId) {
              sessionReads += 1;
              if (sessionReads > 1) {
                await store.writeMetadataValue(sessionId, "session_closing_reason", "deleting");
              }
              return store.readSession(sessionId);
            },
            getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
          };
        },
        createRuntimeWithoutSource(options) { return this.createRuntime(options); }
      }
    });
    await assert.rejects(racingAttachments.uploadAttachment({ sessionId: "in-flight-closing" }, {
      fileName: "race.txt",
      stream: Readable.from(["blocked"])
    }), {
      code: "vibe64_agent_attachment_session_unavailable",
      statusCode: 409,
      message: "Session is deleting. Attachments cannot be added while it is closing."
    });
    assert.equal(sessionReads, 2);
    assert.deepEqual(await attachmentIds(root), []);
    assert.deepEqual(await attachmentDataPaths(root), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("session cleanup leaves a slow active upload intact and succeeds after it finishes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-slow-cleanup-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "slow.txt", stream: upload },
      lockWaitMs: 25,
      sessionId: "slow-cleanup-session"
    });
    upload.write("partial");
    const partialPath = await waitForAttachmentStage(root);

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "slow-cleanup-session",
      "",
      { env, lockWaitMs: 25 }
    ), false);
    assert.equal(await readFile(partialPath, "utf8"), "partial");

    upload.end("-complete");
    const result = await storing;
    assert.equal(await readFile(result.path, "utf8"), "partial-complete");
    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "slow-cleanup-session",
      "",
      { env, lockWaitMs: 25 }
    ), true);
    await assert.rejects(() => access(result.path), { code: "ENOENT" });
    assert.deepEqual(await attachmentIds(root), []);
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("a concurrent startup sweep cannot remove an upload while it is starting", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-startup-race-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const seed = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "seed.txt", stream: Readable.from(["seed"]) },
      sessionId: "startup-race-session"
    });
    const expiredTime = new Date(Date.now() - (31 * 60 * 1000));
    await utimes(seed.path, expiredTime, expiredTime);

    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "starting.txt", stream: upload },
      lockWaitMs: 25,
      sessionId: "startup-race-session"
    });
    const sweeping = prepareCodexAttachmentStorage({
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root
      },
      now: Date.now() + (31 * 60 * 1000)
    });
    upload.write("still-uploading");
    const partialPath = await waitForAttachmentStage(root);
    await sweeping;

    assert.equal(await readFile(partialPath, "utf8"), "still-uploading");
    upload.end("-done");
    const result = await storing;
    assert.equal(await readFile(result.path, "utf8"), "still-uploading-done");
    await cleanupCodexAttachments(
      "/source/project",
      "startup-race-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("session cleanup racing upload startup leaves no untracked attachment directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-session-start-race-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const seed = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "seed.txt", stream: Readable.from(["seed"]) },
      sessionId: "session-start-race"
    });
    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "racing.txt", stream: upload },
      lockWaitMs: 250,
      sessionId: "session-start-race"
    });
    // A busy cleanup's retry waits out this test (busyRetryMs), so whichever side wins, what it left is still on disk.
    const cleaning = cleanupCodexAttachments(
      "/source/project",
      "session-start-race",
      "",
      { busyRetryMs: 60_000, env, lockWaitMs: 25 }
    );
    upload.write("racing");

    const cleanupResult = await cleaning;
    await waitForAttachmentStage(root);
    upload.end("-complete");
    const result = await storing;
    const ids = await attachmentIds(root);
    // A cleanup that reports success removed the session's attachments (the seed); one that found the upload busy
    // removed nothing.
    assert.equal(typeof cleanupResult, "boolean");
    assert.equal(ids.includes(seed.attachmentId), !cleanupResult, `cleanup returned ${cleanupResult}`);
    assert.equal(ids.includes(result.attachmentId), true);
    assert.equal(ids.every((id) => [seed.attachmentId, result.attachmentId].includes(id)), true);
    assert.equal(await readFile(result.path, "utf8"), "racing-complete");

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "session-start-race",
      "",
      { env, lockWaitMs: 250 }
    ), true);
    assert.deepEqual(await attachmentIds(root), []);
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("busy session cleanup preserves the attachment for its eventual expiry retry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-busy-expiry-test-"));
  let holder = null;
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "expire-after-busy.txt", stream: Readable.from(["expired"]) },
      sessionId: "busy-expiry-session"
    });
    const expiredTime = new Date(Date.now() - (31 * 60 * 1000));
    await utimes(result.path, expiredTime, expiredTime);
    holder = await spawnExclusiveLockHolder(
      path.join(path.dirname(result.path), ".lease-lock"),
      root
    );

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "busy-expiry-session",
      "",
      { busyRetryMs: BUSY_RETRY_MS, env, lockWaitMs: 25 }
    ), false);
    assert.equal(await readFile(result.path, "utf8"), "expired");
    await holder.release();

    await waitForMissing(result.path, 2_500);
    assert.deepEqual(await attachmentIds(root), []);
    // The retry goes on after the file is gone: it removes the session's emptied folder under the session's lock. Once
    // the folder is gone and that lock is free, nothing of it still runs in the root this test removes (12 Dec 2026:
    // removing it while the retry still did failed with ENOTEMPTY).
    await waitForMissing(attachmentHostDirectory("/source/project", "busy-expiry-session", "", { env }), 2_500);
    const sessionLock = await acquireAttachmentSessionLock("/source/project", "busy-expiry-session", { env }, { waitMs: 2_500 });
    assert.ok(sessionLock.release, "the retry let go of the session's lock");
    await sessionLock.release();
  } finally {
    await holder?.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

test("strict session attachment release retries busy ownership and cannot cross namespaces", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-strict-release-test-"));
  let holder = null;
  try {
    const env = attachmentRootEnv(root);
    const owned = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "owned.txt", stream: Readable.from(["owned"]) },
      sessionId: "strict-release-session"
    });
    const sibling = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "sibling.txt", stream: Readable.from(["sibling"]) },
      sessionId: "strict-release-sibling"
    });
    holder = await spawnExclusiveLockHolder(
      path.join(path.dirname(owned.path), ".lease-lock"),
      root
    );

    await assert.rejects(
      () => releaseCodexSessionAttachments(
        "/source/project",
        "strict-release-session",
        { env, lockWaitMs: 25 }
      ),
      { code: "vibe64_agent_attachment_busy", retryable: true }
    );
    assert.equal(await readFile(owned.path, "utf8"), "owned");
    assert.equal(await readFile(sibling.path, "utf8"), "sibling");

    await holder.release();
    assert.deepEqual(await releaseCodexSessionAttachments(
      "/source/project",
      "strict-release-session",
      { env, lockWaitMs: 250 }
    ), {
      alreadyReleased: false,
      released: true
    });
    await assert.rejects(() => access(owned.path), { code: "ENOENT" });
    assert.equal(await readFile(sibling.path, "utf8"), "sibling");
    assert.deepEqual(await releaseCodexSessionAttachments(
      "/source/project",
      "strict-release-session",
      { env, lockWaitMs: 250 }
    ), {
      alreadyReleased: true,
      released: true
    });
  } finally {
    await holder?.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

test("startup defers a busy session scan and expires stale data after lock release", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-deferred-scan-test-"));
  let holder = null;
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "deferred-stale.txt", stream: Readable.from(["stale"]) },
      sessionId: "deferred-scan-session"
    });
    const sessionDirectory = path.dirname(path.dirname(result.path));
    const expiredTime = new Date(Date.now() - (31 * 60 * 1000));
    await utimes(result.path, expiredTime, expiredTime);
    const sessionLockPath = await waitForOnlySessionLock(root);
    holder = await spawnExclusiveLockHolder(sessionLockPath, path.dirname(sessionLockPath));

    await prepareCodexAttachmentStorage({
      busyRetryMs: BUSY_RETRY_MS,
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root
      },
      lockWaitMs: 25,
      now: Date.now()
    });
    assert.equal(await readFile(result.path, "utf8"), "stale");
    await holder.release();

    await waitForMissing(sessionDirectory, 2_500);
    await assert.rejects(() => access(result.path), { code: "ENOENT" });
  } finally {
    await holder?.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

test("session cleanup automatically retries after losing an active-upload lock race", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-cleanup-retry-test-"));
  const upload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const storing = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "cleanup-retry.txt", stream: upload },
      lockWaitMs: 25,
      sessionId: "cleanup-retry-session"
    });
    upload.write("active");
    const partialPath = await waitForAttachmentStage(root);
    const sessionDirectory = path.dirname(path.dirname(partialPath));

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "cleanup-retry-session",
      "",
      { busyRetryMs: BUSY_RETRY_MS, env, lockWaitMs: 25 }
    ), false);
    upload.end("-complete");
    const result = await storing;
    assert.equal(await readFile(result.path, "utf8"), "active-complete");

    await waitForMissing(sessionDirectory, 2_500);
    await assert.rejects(() => access(result.path), { code: "ENOENT" });
    assert.deepEqual(await attachmentIds(root), []);
  } finally {
    upload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("deferred session cleanup removes only attachments from its original snapshot", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-cleanup-snapshot-test-"));
  const firstUpload = new PassThrough();
  try {
    const env = attachmentRootEnv(root);
    const storingFirst = storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "snapshot-first.txt", stream: firstUpload },
      lockWaitMs: 25,
      sessionId: "cleanup-snapshot-session"
    });
    firstUpload.write("first-active");
    await waitForAttachmentStage(root);

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "cleanup-snapshot-session",
      "",
      { busyRetryMs: BUSY_RETRY_MS, env, lockWaitMs: 25 }
    ), false);
    const second = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "snapshot-second.txt", stream: Readable.from(["second-valid"]) },
      lockWaitMs: 25,
      sessionId: "cleanup-snapshot-session"
    });
    firstUpload.end("-complete");
    const first = await storingFirst;

    await waitForMissing(first.path, 2_500);
    assert.equal(await readFile(second.path, "utf8"), "second-valid");
    assert.deepEqual(await attachmentIds(root), [second.attachmentId]);

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "cleanup-snapshot-session",
      second.attachmentId,
      { env, lockWaitMs: 25 }
    ), true);
    await assert.rejects(
      () => access(path.dirname(path.dirname(second.path))),
      { code: "ENOENT" }
    );
  } finally {
    firstUpload.destroy();
    await rm(root, { force: true, recursive: true });
  }
});

test("last-item DELETE prunes session data while its persistent lock remains reusable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-last-delete-test-"));
  try {
    const env = attachmentRootEnv(root);
    const first = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "first.txt", stream: Readable.from(["first"]) },
      sessionId: "last-delete-session"
    });
    const sessionDirectory = path.dirname(path.dirname(first.path));
    const sessionLockPath = await waitForOnlySessionLock(root);

    assert.equal(await cleanupCodexAttachments(
      "/source/project",
      "last-delete-session",
      first.attachmentId,
      { env, lockWaitMs: 25 }
    ), true);
    await assert.rejects(() => access(sessionDirectory), { code: "ENOENT" });
    assert.equal((await stat(sessionLockPath)).isFile(), true);

    const second = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "second.txt", stream: Readable.from(["second"]) },
      lockWaitMs: 25,
      sessionId: "last-delete-session"
    });
    assert.equal(await readFile(second.path, "utf8"), "second");
    assert.equal(await waitForOnlySessionLock(root), sessionLockPath);
    await cleanupCodexAttachments(
      "/source/project",
      "last-delete-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("startup removes a leftover retired-session quarantine", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-session-quarantine-test-"));
  try {
    const env = attachmentRootEnv(root);
    const result = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "live.txt", stream: Readable.from(["live"]) },
      sessionId: "session-quarantine-session"
    });
    const sessionDirectory = path.dirname(path.dirname(result.path));
    const projectDirectory = path.dirname(sessionDirectory);
    const quarantine = path.join(
      projectDirectory,
      `.expired-session-${path.basename(sessionDirectory)}-leftover`
    );
    await writeFileAfterMkdir(path.join(quarantine, "orphan.txt"), "orphan");

    await prepareCodexAttachmentStorage({
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root
      },
      lockWaitMs: 25
    });

    await assert.rejects(() => access(quarantine), { code: "ENOENT" });
    assert.equal(await readFile(result.path, "utf8"), "live");
    await cleanupCodexAttachments(
      "/source/project",
      "session-quarantine-session",
      "",
      { env, lockWaitMs: 25 }
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("attachment admission runs under the session lock and rejection creates no data directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-before-create-test-"));
  let enterAdmission;
  let rejectAdmission;
  const admissionEntered = new Promise((resolve) => {
    enterAdmission = resolve;
  });
  const admission = new Promise((_, reject) => {
    rejectAdmission = reject;
  });
  try {
    const env = attachmentRootEnv(root);
    const storing = storeCodexAttachment({
      env,
      beforeCreate: async () => {
        enterAdmission();
        await admission;
      },
      executionRoot: "/source/project",
      input: { fileName: "rejected.txt", stream: Readable.from(["rejected"]) },
      lockWaitMs: 25,
      sessionId: "before-create-session"
    });
    const rejected = assert.rejects(storing, {
      code: "vibe64_test_attachment_admission_rejected",
      message: "Attachment admission was rejected."
    });
    await admissionEntered;
    const sessionLockPath = await waitForOnlySessionLock(root);

    assert.equal(await tryAcquireExclusiveFileLock(sessionLockPath, {
      cwd: path.dirname(sessionLockPath)
    }), null);
    rejectAdmission(Object.assign(new Error("Attachment admission was rejected."), {
      code: "vibe64_test_attachment_admission_rejected"
    }));
    await rejected;
    await assert.rejects(() => access(path.join(root, "files")), { code: "ENOENT" });

    const release = await tryAcquireExclusiveFileLock(sessionLockPath, {
      cwd: path.dirname(sessionLockPath)
    });
    assert.equal(typeof release, "function");
    await release();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("restart preparation expires stale stages and files without deleting another live process upload", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-restart-test-"));
  try {
    const env = attachmentRootEnv(root);
    const expired = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "expired.txt", stream: Readable.from(["old"]) },
      sessionId: "restart-session"
    });
    const live = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "live.txt", stream: Readable.from(["live"]) },
      sessionId: "restart-session"
    });
    const expiredTime = new Date(Date.now() - (31 * 60 * 1000));
    await utimes(expired.path, expiredTime, expiredTime);
    const sessionDirectory = path.dirname(path.dirname(live.path));
    const staleStageDirectory = path.join(sessionDirectory, "11111111-1111-4111-8111-111111111111");
    const liveStageDirectory = path.join(sessionDirectory, "22222222-2222-4222-8222-222222222222");
    const staleStagePath = path.join(staleStageDirectory, ".uploading-interrupted");
    const liveStagePath = path.join(liveStageDirectory, ".uploading-active");
    await writeFileAfterMkdir(staleStagePath, "stale partial");
    await writeFileAfterMkdir(liveStagePath, "live partial");
    await utimes(staleStagePath, expiredTime, expiredTime);

    await prepareCodexAttachmentStorage({
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root
      }
    });

    await assert.rejects(() => access(expired.path), { code: "ENOENT" });
    await assert.rejects(() => access(staleStageDirectory), { code: "ENOENT" });
    assert.equal(await readFile(liveStagePath, "utf8"), "live partial");
    assert.equal(await readFile(live.path, "utf8"), "live");
    await cleanupCodexAttachments("/source/project", "restart-session", "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("attachment cleanup is idempotent and cannot cross session namespaces", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-session-isolation-test-"));
  try {
    const env = attachmentRootEnv(root);
    const first = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "first.txt", stream: Readable.from(["first"]) },
      sessionId: "session-first"
    });
    const second = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "second.txt", stream: Readable.from(["second"]) },
      sessionId: "session-second"
    });

    await cleanupCodexAttachments("/source/project", "session-first", first.attachmentId, { env });
    await cleanupCodexAttachments("/source/project", "session-first", first.attachmentId, { env });

    await assert.rejects(() => access(first.path), { code: "ENOENT" });
    assert.equal(await readFile(second.path, "utf8"), "second");
    await cleanupCodexAttachments("/source/project", "session-second", "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a file of exactly the configured limit is stored and one extra byte is rejected with nothing left behind", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-binary-limit-test-"));
  const limit = 4096;
  const upload = (extraByte = false) => Readable.from((function *attachmentChunks() {
    yield Buffer.alloc(limit / 2, 0x61);
    yield Buffer.alloc(limit / 2, 0x61);
    if (extraByte) {
      yield Buffer.from([0x62]);
    }
  })());
  try {
    const env = attachmentRootEnv(root);
    const accepted = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "exact.bin", stream: upload() },
      maxBytes: limit,
      sessionId: "exact-limit"
    });
    const rejected = await storeCodexAttachment({
      env,
      executionRoot: "/source/project",
      input: { fileName: "too-large.bin", stream: upload(true) },
      maxBytes: limit,
      sessionId: "over-limit"
    });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.size, limit);
    assert.equal((await stat(accepted.path)).size, limit);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "vibe64_agent_attachment_too_large");
    assert.equal(rejected.error, `Attachment file is too large. Maximum allowed size is ${limit} bytes.`);
    assert.deepEqual((await attachmentFiles(root)).filter((name) => name.includes("uploading")), []);
    await cleanupCodexAttachments("/source/project", "exact-limit", "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Codex attachment root comes from the caller's env and isolates files from sibling state", async () => {
  // An env that names no root uses the local state root in the account's home, never temporary space. A test run's
  // HOME is a folder of its own inside its TMPDIR (withRunHome, tooling/run-targeted-tests.mjs), so the root is
  // checked against that home, not against temporary space.
  const defaultRoot = codexAttachmentHostRoot({ env: {} });
  assert.equal(defaultRoot, path.join(resolveDefaultLocalEditorSystemRoot({ env: {} }), "attachments"));
  assert.equal(defaultRoot.startsWith(path.join(homedir(), path.sep)), true);

  const configuredRoot = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-root-test-"));
  const attachmentRoot = path.join(configuredRoot, "owner", "state", "attachments");
  try {
    const env = { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: attachmentRoot };
    assert.equal(codexAttachmentHostRoot({ env }), attachmentRoot);
    await prepareCodexAttachmentRoot({ env });
    await access(attachmentRoot);
    await writeFile(path.join(attachmentRoot, "codex-git-command"), "owned elsewhere");
    await prepareCodexAttachmentStorage({ env });
    assert.equal(await readFile(path.join(attachmentRoot, "codex-git-command"), "utf8"), "owned elsewhere");
  } finally {
    await rm(configuredRoot, { force: true, recursive: true });
  }
});

test("Codex attachment namespace follows project identity instead of its absolute path", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-scope-test-"));
  const sessionId = "attachment-scope-session";
  const oldProjectsRoot = path.join(root, "old-root");
  const newProjectsRoot = path.join(root, "new-root");
  const oldTargetRoot = path.join(oldProjectsRoot, "shop");
  const newTargetRoot = path.join(newProjectsRoot, "shop");
  try {
    const env = attachmentRootEnv(root);
    const oldResult = await runWithProjectRequestContext({
      projectsRoot: oldProjectsRoot,
      slug: "shop",
      targetRoot: oldTargetRoot
    }, () => storeCodexAttachment({
      env,
      executionRoot: oldTargetRoot,
      input: { fileName: "old.txt", stream: Readable.from(["hello"]) },
      sessionId
    }));
    const newResult = await runWithProjectRequestContext({
      projectsRoot: newProjectsRoot,
      slug: "shop",
      targetRoot: newTargetRoot
    }, () => storeCodexAttachment({
      env,
      executionRoot: newTargetRoot,
      input: { fileName: "new.txt", stream: Readable.from(["hello"]) },
      sessionId
    }));

    assert.equal(path.dirname(path.dirname(oldResult.path)), path.dirname(path.dirname(newResult.path)));
    await cleanupCodexAttachments(oldTargetRoot, sessionId, "", { env });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

function attachmentRootEnv(root) {
  return { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: root };
}

// Every entry under one folder of the attachment root, depth first; a folder that is not there has none.
async function treeEntries(directory) {
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const found = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    found.push({ directory: entry.isDirectory(), name: entry.name, path: entryPath });
    if (entry.isDirectory()) {
      found.push(...await treeEntries(entryPath));
    }
  }
  return found;
}

async function attachmentDataPaths(root) {
  return (await treeEntries(path.join(root, "files")))
    .filter((entry) => !entry.directory && entry.name !== ".lease-lock")
    .map((entry) => entry.path)
    .sort();
}

async function attachmentFiles(root) {
  return (await attachmentDataPaths(root)).map((filePath) => path.basename(filePath)).sort();
}

async function attachmentIds(root) {
  const attachmentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
  return (await treeEntries(path.join(root, "files")))
    .filter((entry) => entry.directory && attachmentIdPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

// How long a wait for something another process or the code under test does may take before the test says what it
// waited for. It is a cap on a hang, never a pause: each wait returns as soon as its condition holds, and a loaded
// machine can hold a process start back for seconds.
const WAIT_CAP_MS = 8_000;

// Polls `find` until it answers something, then returns that. `abandoned` may name why waiting is pointless (a child
// that has exited), which fails at once with it.
async function waitFor(find, what, { abandoned = () => "", capMs = WAIT_CAP_MS, everyMs = 5 } = {}) {
  const deadline = Date.now() + capMs;
  for (;;) {
    const found = await find();
    if (found) {
      return found;
    }
    const why = abandoned();
    if (why) {
      assert.fail(`Stopped waiting for ${what}: ${why}`);
    }
    if (Date.now() >= deadline) {
      assert.fail(`Timed out after ${capMs} ms waiting for ${what}.`);
    }
    await delay(everyMs);
  }
}

async function waitForOnlyAttachmentFile(root) {
  const files = await waitFor(async () => {
    const found = await attachmentFiles(root);
    return found.length === 1 ? found : null;
  }, "the one partial attachment file");
  return files[0];
}

async function fileMtime(filePath) {
  return (await stat(filePath)).mtimeMs;
}

async function writeFileAfterMkdir(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

// `abandoned` names why the child can no longer print it (it exited), with its stderr, so a child that failed to start
// is reported by its own error rather than as a timeout.
async function waitForOutput(readOutput, expected, abandoned = () => "") {
  await waitFor(() => readOutput().includes(expected), `child-process output ${JSON.stringify(expected)}`, {
    abandoned,
    everyMs: 10
  });
}

async function spawnExclusiveLockHolder(lockPath, cwd) {
  const moduleUrl = new URL(
    "../../packages/vibe64-execution/src/server/engines/fileLock.js",
    import.meta.url
  ).href;
  const script = `
    import { tryAcquireExclusiveFileLock } from ${JSON.stringify(moduleUrl)};
    const release = await tryAcquireExclusiveFileLock(process.env.ATTACHMENT_LOCK_PATH, {
      cwd: process.env.ATTACHMENT_LOCK_CWD
    });
    if (!release) {
      throw new Error("Child process could not acquire the attachment lock.");
    }
    process.stdout.write("READY\\n");
    process.stdin.once("data", async () => {
      await release();
      process.stdout.write("RELEASED\\n");
    });
    process.stdin.resume();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    env: {
      ...process.env,
      ATTACHMENT_LOCK_CWD: cwd,
      ATTACHMENT_LOCK_PATH: lockPath
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let closed = false;
  // Set once the child has exited and all its output has been read, so what it printed last is never missed.
  let outputEnded = false;
  let output = "";
  let errors = "";
  let releaseStarted = false;
  const exited = once(child, "exit");
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  child.once("exit", () => {
    closed = true;
  });
  child.once("close", () => {
    outputEnded = true;
  });
  try {
    await waitForOutput(() => output, "READY", () => (
      outputEnded ? `the lock holder exited before it was ready${errors ? `: ${errors}` : ""}` : ""
    ));
  } catch (error) {
    child.kill("SIGKILL");
    await exited.catch(() => null);
    throw new Error(`${error.message}${errors ? `\n${errors}` : ""}`);
  }

  return {
    async dispose() {
      if (closed) {
        return;
      }
      child.kill("SIGKILL");
      await exited.catch(() => null);
    },
    async kill() {
      if (closed) {
        return;
      }
      child.kill("SIGKILL");
      const [code, signal] = await exited;
      assert.equal(code, null, errors);
      assert.equal(signal, "SIGKILL", errors);
    },
    async release() {
      if (closed || releaseStarted) {
        return;
      }
      releaseStarted = true;
      child.stdin.end("release\n");
      await waitForOutput(() => output, "RELEASED", () => (
        outputEnded ? `the lock holder exited without releasing${errors ? `: ${errors}` : ""}` : ""
      ));
      const [code, signal] = await exited;
      assert.equal(code, 0, errors);
      assert.equal(signal, null, errors);
    }
  };
}

async function waitForAttachmentStage(root) {
  return waitFor(async () => (await attachmentDataPaths(root)).find((filePath) => (
    path.basename(filePath).startsWith(".uploading-")
  )), "the partial attachment file");
}

async function waitForOnlySessionLock(root) {
  const lockPaths = await waitFor(async () => {
    const found = (await treeEntries(path.join(root, "locks")))
      .filter((entry) => !entry.directory && entry.name.endsWith(".lock"));
    return found.length === 1 ? found : null;
  }, "exactly one persistent attachment session lock");
  return lockPaths[0].path;
}

async function waitForMissing(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    await delay(20);
  }
  assert.fail(`Timed out waiting for attachment cleanup: ${filePath}`);
}

function delay(timeoutMs) {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

function explicitProjectContext(targetRoot) {
  const noTargetRoot = () => "";
  return {
    currentPracticeProjectScope: () => null,
    projectCatalogEnabled: false,
    selectedProject: { slug: "project" },
    selectionSource: "explicit",
    targetRoot,
    projectRecordPathForTarget: noTargetRoot,
    projectRuntimeRootForTarget: noTargetRoot,
    projectSessionSourceRootForTarget: noTargetRoot,
    sourceConfigRootForTarget: noTargetRoot,
    sourceRootForTarget: noTargetRoot
  };
}

function testReply() {
  return {
    body: null,
    statusCode: 200,
    code(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    }
  };
}

function testApp() {
  const registeredRoutes = [];
  const registeredWebSocketRoutes = [];
  return {
    fastify: {
      get(routePath, options, handler) {
        registeredWebSocketRoutes.push({ handler, options, path: routePath });
      }
    },
    http: {
      router: {
        register(method, routePath, options, handler) {
          registeredRoutes.push({ handler, method, options, path: routePath });
        }
      }
    },
    registeredRoutes,
    registeredWebSocketRoutes,
    terminals: {}
  };
}

async function realAttachmentRouteHarness(root, { attachmentMaxBytes } = {}) {
  const captured = testApp();
  const fastify = Fastify();
  const actions = [];
  const partsOptions = [];
  let uploadAction = async (action) => {
    let size = 0;
    for await (const chunk of action.input.stream) {
      size += chunk.length;
    }
    return {
      attachmentId: "11111111-1111-4111-8111-111111111111",
      ok: true,
      size
    };
  };

  registerRoutes(captured.http, {
    attachmentMaxBytes,
    fastify: captured.fastify,
    projectContext: explicitProjectContext(root),
    terminals: captured.terminals,
    uploads: { readSingleMultipartFile() {} }
  });
  const attachmentRoute = captured.registeredRoutes.find((route) => {
    return route.method === "POST" && route.path.endsWith("/sessions/:sessionId/agent-attachments");
  });
  assert.ok(attachmentRoute);

  await registerMultipartSupport(fastify);
  fastify.route({
    bodyLimit: attachmentRoute.options.bodyLimit,
    method: attachmentRoute.method,
    url: attachmentRoute.path,
    async handler(request, reply) {
      const parts = request.parts.bind(request);
      request.parts = (options) => {
        partsOptions.push(options);
        return parts(options);
      };
      request.executeAction = async (action) => {
        actions.push(action);
        if (action.actionId === "vibe64.terminals.agent-attachment.delete") {
          return { ok: true };
        }
        return uploadAction(action);
      };
      return attachmentRoute.handler(request, reply);
    }
  });
  await fastify.ready();

  return {
    actions,
    async close() {
      await fastify.close();
    },
    fastify,
    partsOptions,
    setUploadAction(action) {
      uploadAction = action;
    },
    url: attachmentRoute.path
      .replace(":slug", "project")
      .replace(":sessionId", "session-1")
  };
}

async function injectRealMultipart(harness, parts, timeoutMs = 2_000) {
  const payload = multipartPayload(parts);
  return settleWithin(harness.fastify.inject({
    headers: { "content-type": payload.contentType },
    method: "POST",
    payload: payload.body,
    url: harness.url
  }), timeoutMs, "Multipart request did not settle after its file stream was drained.");
}

async function settleWithin(promise, timeoutMs, message) {
  let timeout = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function multipartPayload(parts) {
  const boundary = `----vibe64-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.fileName) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.fileName}"\r\n` +
        `Content-Type: ${part.contentType || "application/octet-stream"}\r\n\r\n`
      ));
    } else {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"\r\n\r\n`
      ));
    }
    chunks.push(Buffer.isBuffer(part.contents) ? part.contents : Buffer.from(String(part.contents || "")));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}


test("attachment download route streams bytes and restricts inline previews to raster images", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-download-"));
  const app = testApp();
  const fastify = Fastify();
  const calls = [];
  await writeFile(path.join(root, "content"), "downloaded bytes");
  app.terminals.readAgentAttachment = async (sessionId, attachmentId) => {
    calls.push({ sessionId, attachmentId });
    return {
      attachment: { contentType: attachmentId === "raster" ? "image/png" : "application/octet-stream", fileName: attachmentId === "raster" ? "image.png" : "unsafe.svg" },
      fileHandle: await open(path.join(root, "content"), "r")
    };
  };
  registerRoutes(app.http, { fastify: app.fastify, projectContext: explicitProjectContext(root), terminals: app.terminals, uploads: { readSingleMultipartFile() {} } });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "terminals", domain: "terminals", actions: createTerminalActions({ terminals: app.terminals }).map((action) => ({
    channels: ["api"], surfaces: ["app"], ...action
  })) });
  registerVibe64ActionContext(actions, { projectContext: explicitProjectContext(root),
    resolveUser: async () => ({ username: "owner", role: "owner" }), authorizeProject: async () => {}
  });
  fastify.addHook("onRequest", async (request) => {
    request.executeAction = ({ actionId, input }) => actions.execute({ actionId, input,
      context: { channel: "api", surface: "app", requestMeta: { request } } });
  });
  const route = app.registeredRoutes.find((candidate) => candidate.method === "GET" && candidate.path.endsWith("/agent-attachments/:attachmentId"));
  fastify.route({ method: "GET", url: route.path, handler: route.handler });
  try {
    for (const attachmentId of ["raster", "document"]) {
      for (const query of ["", "?inline=1"]) {
        const response = await fastify.inject({ method: "GET", url: route.path.replace(":slug", "project").replace(":sessionId", "one").replace(":attachmentId", attachmentId) + query });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, "downloaded bytes");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["cache-control"], "private, no-store");
        assert.match(response.headers["content-security-policy"], /sandbox/u);
        assert.match(response.headers["content-disposition"], attachmentId === "raster" && query ? /^inline$/u : /^attachment;/u);
      }
    }
    assert.deepEqual(calls.map((call) => call.sessionId), ["one", "one", "one", "one"]);
  } finally {
    await fastify.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("practice session attachments keep their project identity with or without a request context", async () => {
  const { __testables: { catalogProjectSlugFromTargetRoot }, targetRuntimeIdentity } =
    await import("../../packages/vibe64-core/src/server/projectRuntimeIdentity.js");
  const { configureStudioProjectContext } = await import("../../packages/vibe64-core/src/server/studioProjectContext.js");
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-practice-identity-"));
  const learningSpaceRoot = path.join(root, "projects", ".learning");
  const slug = "training-12345678123442348234123456789abc";
  const namespace = path.join(learningSpaceRoot, "NDI", "12345678-1234-4234-8234-123456789abc", slug);
  const executionRoot = path.join(namespace, "sessions", "active", "lesson", "source");
  try {
    configureStudioProjectContext({ explicitProjectsRoot: path.join(root, "projects"), explicitSystemRoot: path.join(root, "system"),
      env: {}, home: root, learningSpace: { root: learningSpaceRoot } });
    const projectsRoot = path.join(root, "projects");
    assert.equal(catalogProjectSlugFromTargetRoot(executionRoot, { projectsRoot, learningSpaceRoot }), slug);
    assert.equal(catalogProjectSlugFromTargetRoot(executionRoot, { projectsRoot, learningSpaceRoot: "" }), "");
    assert.equal(catalogProjectSlugFromTargetRoot(path.join(projectsRoot, "ordinary", "app"), { projectsRoot, learningSpaceRoot: "" }),
      "ordinary");
    assert.equal(targetRuntimeIdentity(executionRoot), `project:${slug}`);
    assert.equal(await runWithProjectRequestContext({ slug, targetRoot: namespace, projectSessionSourceRoot: namespace },
      () => targetRuntimeIdentity(executionRoot)), `project:${slug}`);
    for (const lookalike of [path.join(learningSpaceRoot, "NDI", "12345678-1234-4234-8234-123456789abd", slug),
      path.join(learningSpaceRoot, "NDI", slug)]) {
      assert.equal(catalogProjectSlugFromTargetRoot(lookalike, { projectsRoot, learningSpaceRoot }), "",
        "only the exact namespace layout names a practice project");
      assert.equal(targetRuntimeIdentity(lookalike).startsWith("local-project:"), true);
    }
  } finally {
    configureStudioProjectContext({ env: process.env });
    await rm(root, { force: true, recursive: true });
  }
});
