import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-trusted-records.js";
import { registerWorkspaceTeamReader } from "../../packages/vibe64-core/src/server/workspaceTeam.js";
import { createPageRefreshRecords } from "../../packages/vibe64-pages/src/server/pageRefreshRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { pageAuthor } from "../../packages/vibe64-terminals/src/server/agentPagesCommand.js";
import { createMainConversationBinding } from "../../packages/vibe64-terminals/src/server/mainConversationBinding.js";
import { sessionGitCommandActorFromMetadata } from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";

// The senior review of the trusted records' move: the move refuses an item that changed, a link inside a folder leaves that folder
// alone, and the readers that chose a person or a provider take the editor's own records first.

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-trusted-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const own = (...parts) => path.join(projectRuntimeRoot, ...parts);
  const put = async (file, text) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  const exists = (file) => readFile(file).then(() => true, () => false);
  return { root, systemRoot, projectRuntimeRoot, store, own, put, exists,
    kept: (...parts) => path.join(systemRoot, "editor-private", "projects", "example", ...parts) };
}

// The owner's choice (3 Dec 2026, no users yet, so nothing can have been forged): the upgrade takes in every trusted
// record as it is, by rename, and a page refresh keeps running as it was set.
test("the upgrade moves every trusted record as it is, by rename, and a GitHub command before anyone speaks is refused, saying why", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ runtimeKind: "genesis", sessionId: "s" });
  const metadata = f.own("sessions", "active", "s", "metadata");
  const names = ["session_git_command_actor_user_key", "session_git_command_actor_scope", "session_git_identities",
    "assistant_routing_request", "assistant_routing_goal", "assistant_goal_intent", "created_by", "main_chat_approvals",
    "problem_consents", "git_identity", "assistant_selection", "codex_routing_home_provider"];
  for (const name of names) await f.put(path.join(metadata, name), `${name}-value\n`);
  await f.put(f.own("sessions", "active", "s", "conversations", "c1", "conversation.json"), "{\"task\":{\"startedBy\":{\"username\":\"alice\"}}}\n");
  for (const file of ["targets.json", "confirmations.json", "verification.json", "results/build-1.json", "releases/r-1.json"]) {
    await f.put(f.own("publishing", file), `{"${file}":true}\n`);
  }
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report() {} });
  for (const name of names) {
    assert.equal(await readFile(f.kept("sessions", "s", name), "utf8"), `${name}-value\n`, name);
    assert.equal(await f.exists(path.join(metadata, name)), false, name);
  }
  assert.equal(await readFile(f.kept("sessions", "s", "conversations", "c1.json"), "utf8"), "{\"task\":{\"startedBy\":{\"username\":\"alice\"}}}\n");
  for (const file of ["targets.json", "confirmations.json", "verification.json", "results/build-1.json", "releases/r-1.json"]) {
    assert.equal(await readFile(f.kept("publishing", file), "utf8"), `{"${file}":true}\n`, file);
  }
  assert.equal(await f.exists(f.own("publishing")), false);
  const read = await f.store.readMetadata("s");
  assert.equal(read.session_git_command_actor_user_key, "session_git_command_actor_user_key-value");
  assert.equal(read.git_identity, "git_identity-value");
  // A session nobody has spoken in yet has no GitHub actor: its GitHub command is refused, saying why.
  const actor = sessionGitCommandActorFromMetadata({ sessionId: "t", metadata: {} });
  assert.equal(actor.code, "vibe64_session_git_command_actor_missing");
  assert.match(actor.error, /Send the session a message/u);
});

test("a page refresh the upgrade moved keeps running as it was set", async (t) => {
  const f = await fixture(t);
  const page = f.own("pages", "p-1");
  await f.put(f.kept("pages", "p-1", "refresh.json"), JSON.stringify({ contract: "vibe64.page-refresh.v1", paused: false, scheduledBy: { id: "alice" } }));
  const records = createPageRefreshRecords();
  const moved = await records.read(page);
  assert.equal(moved.paused, false);
  assert.equal(moved.pausedReason, undefined);
  assert.deepEqual(moved.scheduledBy, { id: "alice" });
});

test("a link inside a folder that moves whole leaves that folder alone and the rest moves; a bind mount is refused before anything moves", async (t) => {
  const f = await fixture(t);
  await f.put(f.own("pages", "p-1", "refresh", "run.sh"), "echo\n");
  // A link to a file outside the state, which the test makes in its own folder.
  await f.put(path.join(f.root, "outside", "secret"), "outside\n");
  await symlink(path.join(f.root, "outside", "secret"), f.own("pages", "p-1", "refresh", "planted"));
  await f.put(f.own("pages", "p-2", "refresh", "run.sh"), "echo\n");
  await f.put(f.own("publishing", "releases", "r-1.json"), "{}\n");
  await link(f.own("publishing", "releases", "r-1.json"), f.own("publishing", "second-name"));
  const messages = [];
  await upgrade.run({ systemRoot: f.systemRoot, apply: true, report: (level, message) => messages.push(`${level}: ${message}`) });
  assert.equal(await f.exists(f.kept("pages", "p-2", "refresh", "run.sh")), true);
  assert.equal(await f.exists(f.kept("pages", "p-1", "refresh", "run.sh")), false);
  assert.equal(await f.exists(f.kept("publishing", "releases", "r-1.json")), false);
  assert.ok(messages.some((line) => line.startsWith("warning:") && line.includes("p-1/refresh/planted")), messages.join("\n"));
});

test("a page's author is the person behind the request, else the session's last speaker; with a team and neither, it is refused", async (t) => {
  const store = (values) => ({ readMetadataValue: async (_id, name) => values[name] || "" });
  assert.deepEqual(await pageAuthor(store({ assistant_routing_request: JSON.stringify({ submittedBy: { username: "alice" } }) }), "s"),
    { id: "alice", name: "alice" });
  assert.deepEqual(await pageAuthor(store({ session_git_command_actor_scope: "user", session_git_command_actor_user_key: "bob" }), "s"),
    { id: "bob", name: "bob" });
  const release = registerWorkspaceTeamReader(async () => ({ available: true, ownerName: "Owner", memberCount: 2 }));
  t.after(release);
  await assert.rejects(pageAuthor(store({}), "s"), { code: "vibe64_agent_pages_author_unknown" });
});

test("a replaced conversation's provider is the session's own selection, never the provider its identity names", async (t) => {
  const f = await fixture(t);
  const metadata = {
    assistant_selection: JSON.stringify({ schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai",
      modelId: "gpt", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}`, selectionSource: "explicit" }),
    agent_identity_provider: "codex", agent_identity_conversation_id: "c1", agent_identity_workdir: "/w",
    agent_identity_model_provider: "planted", codex_conversation_id: "c1"
  };
  const binding = createMainConversationBinding(f.store, "s", { session: { sessionId: "s", metadata, agentRuns: [] } });
  const inspected = await binding.identity.inspect("c1");
  assert.equal(inspected.previous.modelProviderId, "openai");
});
