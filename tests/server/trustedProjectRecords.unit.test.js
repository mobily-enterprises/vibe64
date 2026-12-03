import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAssistantRoutingStore } from "../../packages/vibe64-core/src/server/assistantRoutingStore.js";
import { createPageRefreshRecords } from "../../packages/vibe64-pages/src/server/pageRefreshRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";

// Besides a session's trusted records (trustedSessionRecords.unit.test.js), a workspace's model routing (which engine
// and model each role of the owner's and the team's setups takes), a page's refresh (whom each run acts as, and the
// script it runs) and a session's AI and Codex provider were below the state root, which every session's AI writes as
// the editor's own account. They are in the editor's private state; a copy a session leaves in the old place is never
// read.

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-trusted-project-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  return { systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects", "example") };
}

const selection = { engineId: "codex", agentId: "", modelProviderId: "openai", modelId: "gpt", variantId: "", selectionSource: "explicit" };

test("the workspace's model routing is kept in the editor's private state, and a copy below the state root is never read", async (t) => {
  const f = await fixture(t);
  const planted = path.join(f.systemRoot, "ai-connections", "routing.json");
  await mkdir(path.dirname(planted), { recursive: true });
  await writeFile(planted, JSON.stringify({ schemaVersion: 5, revision: 7, owner: {}, nonOwner: { senior: selection } }));
  const store = createAssistantRoutingStore({ systemRoot: f.systemRoot });
  assert.deepEqual(await store.read(), { schemaVersion: 5, revision: 0, owner: {}, nonOwner: {} });
  await store.write({ owner: {}, nonOwner: {} }, 0);
  const kept = path.join(f.systemRoot, "editor-private", "ai-connections", "routing.json");
  assert.equal(JSON.parse(await readFile(kept, "utf8")).revision, 1);
  assert.equal((await lstat(kept)).mode & 0o777, 0o600);
});

test("a page's refresh is kept in the project's private folder, and one beside the page is never read or run", async (t) => {
  const f = await fixture(t);
  const page = path.join(f.projectRuntimeRoot, "pages", "p-1");
  await mkdir(path.join(page, "refresh"), { recursive: true });
  await writeFile(path.join(page, "refresh.json"), JSON.stringify({ contract: "vibe64.page-refresh.v1", scheduledBy: { id: "mallory" } }));
  await writeFile(path.join(page, "refresh", "run.sh"), "planted");
  const records = createPageRefreshRecords();
  assert.equal(await records.read(page), null);
  await records.replace(page, { kind: "command", scheduledBy: { id: "alice" }, script: "run.sh" }, { name: "run.sh", content: Buffer.from("kept") });
  assert.equal((await records.read(page)).scheduledBy.id, "alice");
  assert.equal(String(await records.readScript(page, "run.sh")), "kept");
  const kept = path.join(f.systemRoot, "editor-private", "projects", "example", "pages", "p-1");
  assert.equal(JSON.parse(await readFile(path.join(kept, "refresh.json"), "utf8")).scheduledBy.id, "alice");
  assert.equal(await readFile(path.join(page, "refresh", "run.sh"), "utf8"), "planted");
  await records.remove(page);
  await assert.rejects(lstat(path.join(kept, "refresh.json")), { code: "ENOENT" });
});

test("a session's AI and its Codex provider are the editor's records, and copies in the session's folder are never read", async (t) => {
  const f = await fixture(t);
  const store = createVibe64SessionStore({ projectContextRoot: f.projectRuntimeRoot, projectRuntimeRoot: f.projectRuntimeRoot });
  await store.createSession({ runtimeKind: "genesis", sessionId: "session-a" });
  await store.writeMetadataValue("session-a", "codex_routing_home_provider", "kept-provider");
  const metadata = path.join(f.projectRuntimeRoot, "sessions", "active", "session-a", "metadata");
  await writeFile(path.join(metadata, "codex_routing_home_provider"), "planted-provider\n");
  await writeFile(path.join(metadata, "assistant_selection"), `${JSON.stringify(selection)}\n`);
  assert.equal(await store.readMetadataValue("session-a", "codex_routing_home_provider"), "kept-provider");
  assert.equal((await store.readMetadata("session-a")).assistant_selection, undefined);
});
