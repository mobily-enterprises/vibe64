import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { moveTrustedRecords } from "../../packages/vibe64-core/src/server/privateStores.js";
import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-trusted-records.js";
import { TRUSTED_SESSION_RECORDS } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { registerWorkspaceTeamReader } from "../../packages/vibe64-core/src/server/workspaceTeam.js";
import { createPageRefreshRecords } from "../../packages/vibe64-pages/src/server/pageRefreshRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { pageAuthor } from "../../packages/vibe64-terminals/src/server/agentPagesCommand.js";
import { createMainConversationBinding } from "../../packages/vibe64-terminals/src/server/mainConversationBinding.js";
import { sessionGitCommandActorFromMetadata } from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";
import { onAnotherMount, replaceFsPromise } from "./mountStubs.js";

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

test("a link or a second name inside a folder that moves whole leaves that folder alone, and the rest moves", async (t) => {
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

const present = (file) => lstat(file).then(() => true, () => false);

// A rename cannot cross mounts (EXDEV) even of one filesystem, which st_dev does not tell apart, and a mount inside a
// folder that moves whole would be carried along unmoved: the check and the apply refuse either, naming it, before
// anything moves.
test("a record, or a file inside a folder that moves whole, on another mount (a bind mount) is refused before anything moves", async (t) => {
  for (const [label, mounted, away] of [
    ["a session's record", ["sessions", "active", "s", "metadata", "assistant_selection"], ["sessions", "active", "s", "metadata", "assistant_selection"]],
    ["a folder inside a page's refresh", ["pages", "p-1", "refresh", "inner"], ["pages", "p-1", "refresh", "inner", "run.sh"]]
  ]) {
    await t.test(label, async (st) => {
      const f = await fixture(st);
      const files = [
        f.own("sessions", "active", "s", "metadata", "assistant_selection"),
        f.own("sessions", "active", "s", "metadata", "created_by"),
        f.own("pages", "p-1", "refresh.json"),
        f.own("pages", "p-1", "refresh", "inner", "run.sh"),
        f.own("pages", "p-2", "refresh", "run.sh")
      ];
      for (const file of files) await f.put(file, "kept\n");
      onAnotherMount(st, await realpath(f.own(...mounted)));
      const named = `${path.join("projects", "example", ...away)}: on another filesystem than the editor's private state, or another mount of it`;
      for (const apply of [false, true]) {
        await assert.rejects(upgrade.run({ systemRoot: f.systemRoot, apply, report() {} }),
          (error) => error.code === "vibe64_private_stores_refused" && error.message.includes(named));
      }
      for (const file of files) assert.equal(await readFile(file, "utf8"), "kept\n", file);
      assert.equal(await present(path.join(f.systemRoot, "editor-private")), false, "nothing moves or is made");
    });
  }
});

/**
 * Runs one apply of the move on its own, with replace(real) in place of node:fs/promises's `name` for it, and returns
 * what it moved and refused and the errors it reported.
 */
async function applyWith(t, f, name, replace) {
  replaceFsPromise(t, name, replace);
  const errors = [];
  const result = await moveTrustedRecords(f.systemRoot, {
    names: TRUSTED_SESSION_RECORDS,
    report: (level, message) => { if (level === "error") errors.push(message); }
  });
  return { ...result, errors };
}

// Each item is checked again right before its rename (a folder walked again), and a file's link count after it: an
// item that changed since the move planned it is refused, loudly, and stays, or is put back, where it was, unread,
// while the rest moves.
test("an item that changed after the move planned it, or while it moved, stays where it was, named, and the rest moves", async (t) => {
  const mountinfo = "/proc/self/mountinfo";
  await t.test("a record replaced after the check", async (st) => {
    const f = await fixture(st);
    const record = f.own("sessions", "active", "s", "metadata", "assistant_selection");
    await f.put(record, "planned\n");
    await f.put(f.own("sessions", "active", "s", "metadata", "git_identity"), "moves\n");
    // Read once, between the plan and the renames.
    const moved = await applyWith(st, f, "readFile", (real) => async (file, ...rest) => {
      if (file === mountinfo) {
        await writeFile(`${record}.swap`, "swapped\n");
        await rename(`${record}.swap`, record);
      }
      return real(file, ...rest);
    });
    const relative = path.join("projects", "example", "sessions", "active", "s", "metadata", "assistant_selection");
    assert.deepEqual({ moved: moved.moved, refused: moved.refused }, { moved: 1, refused: [relative] });
    assert.ok(moved.errors.some((line) => line.startsWith(`${relative} changed since the upgrade's check`)), moved.errors.join("\n"));
    assert.equal(await readFile(record, "utf8"), "swapped\n");
    assert.equal(await present(f.kept("sessions", "s", "assistant_selection")), false);
    assert.equal(await readFile(f.kept("sessions", "s", "git_identity"), "utf8"), "moves\n");
  });

  await t.test("a folder that gains a file after the check", async (st) => {
    const f = await fixture(st);
    await f.put(f.own("pages", "p-1", "refresh", "run.sh"), "planned\n");
    await f.put(f.own("pages", "p-2", "refresh", "run.sh"), "moves\n");
    const moved = await applyWith(st, f, "readFile", (real) => async (file, ...rest) => {
      if (file === mountinfo) await writeFile(f.own("pages", "p-1", "refresh", "late.sh"), "late\n");
      return real(file, ...rest);
    });
    const relative = path.join("projects", "example", "pages", "p-1", "refresh");
    assert.deepEqual({ moved: moved.moved, refused: moved.refused }, { moved: 1, refused: [relative] });
    assert.ok(moved.errors.some((line) => line.startsWith(`${relative} changed since the upgrade's check`)), moved.errors.join("\n"));
    assert.equal(await readFile(f.own("pages", "p-1", "refresh", "late.sh"), "utf8"), "late\n");
    assert.equal(await readFile(f.own("pages", "p-1", "refresh", "run.sh"), "utf8"), "planned\n");
    assert.equal(await present(f.kept("pages", "p-1", "refresh")), false);
    assert.equal(await readFile(f.kept("pages", "p-2", "refresh", "run.sh"), "utf8"), "moves\n");
  });

  await t.test("a folder that changes while it moves", async (st) => {
    const f = await fixture(st);
    await f.put(f.own("pages", "p-1", "refresh", "run.sh"), "planned\n");
    await f.put(f.own("pages", "p-2", "refresh", "run.sh"), "moves\n");
    // Its place's parent is made after its modes are set and right before its second walk.
    const parent = f.kept("pages", "p-1");
    const moved = await applyWith(st, f, "mkdir", (real) => async (folder, ...rest) => {
      const made = await real(folder, ...rest);
      if (String(folder) === parent) await writeFile(f.own("pages", "p-1", "refresh", "late.sh"), "late\n");
      return made;
    });
    const relative = path.join("projects", "example", "pages", "p-1", "refresh");
    assert.deepEqual({ moved: moved.moved, refused: moved.refused }, { moved: 1, refused: [relative] });
    assert.ok(moved.errors.some((line) => line.startsWith(`${relative} changed while it was being moved`)), moved.errors.join("\n"));
    assert.equal(await readFile(f.own("pages", "p-1", "refresh", "late.sh"), "utf8"), "late\n");
    assert.equal(await present(f.kept("pages", "p-1", "refresh")), false);
    assert.equal(await readFile(f.kept("pages", "p-2", "refresh", "run.sh"), "utf8"), "moves\n");
  });

  await t.test("a record that gains a second name while it moves", async (st) => {
    const f = await fixture(st);
    const record = f.own("sessions", "active", "s", "metadata", "created_by");
    await f.put(record, "alice\n");
    await f.put(f.own("sessions", "active", "s", "metadata", "git_identity"), "moves\n");
    const secondName = f.own("sessions", "active", "s", "kept-name");
    const moved = await applyWith(st, f, "rename", (real) => async (from, to) => {
      await real(from, to);
      if (String(from) === record) await link(to, secondName);
    });
    const relative = path.join("projects", "example", "sessions", "active", "s", "metadata", "created_by");
    assert.deepEqual({ moved: moved.moved, refused: moved.refused }, { moved: 1, refused: [relative] });
    assert.ok(moved.errors.some((line) => line.startsWith(`${relative} gained another name while it was being moved`)), moved.errors.join("\n"));
    // Put back where it was, where nothing reads it.
    assert.equal(await readFile(record, "utf8"), "alice\n");
    assert.equal((await lstat(record)).ino, (await lstat(secondName)).ino);
    assert.equal(await present(f.kept("sessions", "s", "created_by")), false);
    assert.equal(await readFile(f.kept("sessions", "s", "git_identity"), "utf8"), "moves\n");
  });
});

test("a page's author is the person behind the open request, else the session's last speaker; with a team and neither, it is refused", async (t) => {
  const store = (values) => ({ readMetadataValue: async (_id, name) => values[name] || "" });
  assert.deepEqual(await pageAuthor(store({ assistant_routing_request: JSON.stringify({ status: "working", submittedBy: { username: "alice" } }) }), "s"),
    { id: "alice", name: "alice" });
  // An ended request's submitter is no longer whom the AI works for: the page is by whoever last spoke or typed in the
  // session, never the owner whose finished request is still on record.
  assert.deepEqual(await pageAuthor(store({
    assistant_routing_request: JSON.stringify({ status: "complete", submittedBy: { username: "alice" } }),
    session_git_command_actor_scope: "user", session_git_command_actor_user_key: "bob"
  }), "s"), { id: "bob", name: "bob" });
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
