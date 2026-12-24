import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createCapabilityHttpRuntime } from "@jskit-ai/kernel/server/http";

import { assistantStatusServer } from "../e2e/support/assistant-status-server.ts";

// The browser tests' status server makes its temporary conversations' and Colleague's scratch folders and an AI task
// runner before it starts listening. A start that fails after them leaves nothing behind, as its close() would.
test("a status server whose start fails removes the folders it made", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-status-server-start-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  // The server makes its folders in the temp directory: this test's own, which it can read back whole.
  const temp = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(() => {
    if (temp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temp;
  });
  t.mock.method(net.Server.prototype, "listen", function refuse() {
    process.nextTick(() => this.emit("error", Object.assign(new Error("Listening refused by the test."), { code: "EACCES" })));
    return this;
  });

  await assert.rejects(assistantStatusServer({ temporaryEngineId: "codex", colleague: true }), /Listening refused by the test/u);
  assert.deepEqual(await readdir(scratch), []);
});

// Between its temporary conversations and its start, the server wires its actions, routes and runtime, each of which
// can refuse what it is given; a refusal there releases what was made as well.
test("a status server whose wiring fails after its temporary conversations are made removes them", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-status-server-wiring-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const temp = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(() => {
    if (temp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temp;
  });
  // The router every HTTP runtime shares registers the server's AI task routes after its temporary conversations
  // are made: it refuses them here.
  const router = Object.getPrototypeOf(createCapabilityHttpRuntime({ fastify: {}, actions: createActionCatalogue() }).router);
  const register = router.register;
  t.mock.method(router, "register", function refuseAiTaskRoutes(method, route, ...rest) {
    if (String(route).includes("/ai-tasks")) throw new Error("AI task routes refused by the test.");
    return register.call(this, method, route, ...rest);
  });

  await assert.rejects(assistantStatusServer({ temporaryEngineId: "codex" }), /AI task routes refused by the test/u);
  assert.deepEqual(await readdir(scratch), []);
});
