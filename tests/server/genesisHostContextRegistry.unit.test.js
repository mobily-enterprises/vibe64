import assert from "node:assert/strict";
import { access, chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as genesisCompiler from "genesis-compiler";

import { createVibe64HostContextRegistry } from "../../packages/vibe64-genesis/src/server/hostContextRegistry.js";
import {
  VIBE64_OPTIONAL_SESSION_CAPABILITIES,
  VIBE64_SESSION_CAPABILITIES,
  vibe64Driver,
  vibe64DriverInputFromRegistry
} from "../../packages/vibe64-genesis/src/server/promptContext.js";

function context(conversationKind) {
  return { scope: "session", conversationKind, session: {
    managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true
  } };
}

test("installed host guidance reaches native instructions and stays absent on other hosts", async (t) => {
  const registry = await createVibe64HostContextRegistry();
  t.after(() => registry.close());
  const guidance = "This host supports vibe64-local update; restore returns to the host's default version.";
  const hosted = { ...context("main"), hostGuidance: guidance };
  await registry.register("hosted", hosted);
  const resolved = await vibe64DriverInputFromRegistry({ data: { registryPath: registry.registryPath }, providerSessionId: "hosted", scope: "session" });
  assert.equal(vibe64Driver(resolved).includes(guidance), true);
  assert.equal(vibe64Driver(context("main")).includes("vibe64-local"), false);
  // A host keeps one guidance text, its own commands' lines among them, of at most 6144 bytes: 1280 until 30 Nov 2026,
  // when the only host's guidance had been squeezed to 1,274 bytes to fit; the owner chose richer guidance over
  // squeezing it, and its rules back took 1,538 of 1700. 1700 until 1 Dec 2026, when held mn keys' rules (a wait for
  // the owner's approval, its refusals, the keys a session refuses) took it to 1,692: the owner's standing rule is to
  // raise the bound rather than trim a host's detail. 2400 until 3 Dec 2026, when a session's log reader and the owner's
  // temporary root took the only host's past it. 2800 until 10 Dec 2026, when the owner lifted it for the rules of
  // reaching a test machine, as far as the room under Genesis's bound below allows. 3584 until 11 Dec 2026, when the
  // owner asked every hosted session to be told what it can reach. 4096 until 12 Dec 2026, when telling sessions which
  // deployments the host's own tool reaches took a host's past it.
  assert.equal(vibe64Driver({ ...hosted, hostGuidance: "x".repeat(6144) }).includes("x".repeat(6144)), true);
  assert.throws(() => vibe64Driver({ ...hosted, hostGuidance: "x".repeat(6145) }), /bounded text/);
});

test("a chat agent answers a message sent while it works in visible text, not only in its thinking", () => {
  // Main chat incident, 2026-10-29: three questions sent mid-task were answered
  // only inside Claude's thinking, which the chat shows as progress, not a reply.
  for (const conversationKind of ["main", "temporary"]) {
    const output = vibe64Driver(context(conversationKind));
    assert.match(output, /never your thinking/u);
    assert.match(output, /When they write while you work, reply first with a short visible message \(answer a direct question directly\), then continue\./u);
  }
});

// Release 9's sessions with every capability on passed Genesis's 24 KiB bound, which then dropped all of Genesis's
// project guidance (2026-11-24): this test counted only the first four capabilities, never the Pages block
// (managedPages, 2026-11-06). It counts every capability the driver takes, optional ones included, with the largest
// host guidance, against the bound the installed Genesis exports, and keeps 2 KiB of it spare, so the next addition
// fails here rather than being cut in production. genesis-compiler 1.10.27 and before export no bound (theirs was
// 24 KiB, which this guidance passes): a host's release pins the Genesis that does, and its release check runs this.
// It also keeps 4 KiB of room for the next rules. On 27 and 30 Nov 2026 rules moved out of the always-loaded guidance
// into on-demand specs only to keep that room under a 32 KiB bound (278 bytes were left on 27 Nov); on 30 Nov 2026 the
// owner chose richer guidance over squeezing it, so they are back, under the 40 KiB Genesis exports since. A rule that
// takes the room raises Genesis's bound again; it never moves detail out of the guidance to fit.
const GENESIS_SESSION_BOUND = genesisCompiler.HOST_CONTEXT_MAX_BYTES?.session;

test("every session capability combination stays 2 KiB under Genesis's host contribution bound, with 4 KiB of room for new rules", () => {
  assert.ok(Number.isInteger(GENESIS_SESSION_BOUND),
    "the installed genesis-compiler must export HOST_CONTEXT_MAX_BYTES.session (releases after 1.10.27 do): without it nothing guards Genesis's bound");
  const bound = GENESIS_SESSION_BOUND;
  const SPARE = 2 * 1024;
  const ROOM = 4 * 1024;
  const hostGuidance = "é".repeat(3072); // 6144 UTF-8 bytes, not characters: the largest a host may give.
  const capabilities = [...VIBE64_SESSION_CAPABILITIES, ...VIBE64_OPTIONAL_SESSION_CAPABILITIES];
  for (const conversationKind of ["main", "temporary"]) {
    for (let mask = 0; mask < 2 ** capabilities.length; mask++) {
      const session = Object.fromEntries(capabilities.map((name, bit) => [name, Boolean(mask & (1 << bit))]));
      const output = vibe64Driver({ scope: "session", conversationKind, session, hostGuidance });
      const bytes = Buffer.byteLength(output.trim(), "utf8");
      assert.ok(bytes + SPARE <= bound,
        `${conversationKind} with ${JSON.stringify(session)} is ${bytes} bytes, less than ${SPARE} under Genesis's ${bound}`);
      assert.ok(bytes + SPARE + ROOM <= bound, `${conversationKind} with ${JSON.stringify(session)} is ${bytes} bytes, ` +
        `leaving less than ${ROOM} bytes for new rules: raise Genesis's session bound (HOST_CONTEXT_MAX_BYTES), never squeeze the guidance`);
      assert.ok(output.includes(hostGuidance), "host guidance is retained in full");
    }
  }
  // The combination with everything on has the Pages block, which the earlier loop never turned on.
  const everything = Object.fromEntries(capabilities.map((name) => [name, true]));
  assert.match(vibe64Driver({ scope: "session", conversationKind: "main", session: everything }), /vibe64-helper pages publish/u);
  assert.throws(() => vibe64Driver({ ...context("main"), hostGuidance: hostGuidance + "é" }), /bounded text/);
});

test("Genesis hooks resolve concurrent native conversations without mixing their context", async (t) => {
  const registry = await createVibe64HostContextRegistry();
  t.after(() => registry.close());
  const main = context("main");
  const temporary = context("temporary");
  await Promise.all([registry.register("codex-main", main), registry.register("claude-temporary", temporary)]);
  main.conversationKind = "temporary";
  const resolve = (providerSessionId, scope = "session") => vibe64DriverInputFromRegistry({
    data: { registryPath: registry.registryPath }, providerSessionId, scope
  });
  assert.deepEqual(await resolve("codex-main"), context("main"));
  assert.deepEqual(await resolve("claude-temporary"), context("temporary"));
  assert.equal(await resolve("unknown-conversation"), null);
  assert.equal(await resolve("codex-main", "turn"), null);
  const saved = JSON.parse(await readFile(registry.registryPath, "utf8"));
  assert.deepEqual(saved.sessions.map(({ upstreamSessionId }) => upstreamSessionId), ["codex-main", "claude-temporary"]);
});

test("Genesis context registration validates inputs and releases its disposable file", async () => {
  const registry = await createVibe64HostContextRegistry();
  try {
    await assert.rejects(registry.register("", context("main")), /native conversation ID/u);
    await assert.rejects(registry.register("bad", context("invalid")), /unknown conversationKind/u);
    assert.deepEqual(JSON.parse(await readFile(registry.registryPath, "utf8")), { sessions: [] });
  } finally {
    await registry.close();
  }
  await assert.rejects(access(registry.registryPath), { code: "ENOENT" });
  await assert.rejects(registry.register("closed", context("main")), /registry is closed/u);
});

test("main chat preserves unchanged ownership and records changed capabilities", async (t) => {
  const registry = await createVibe64HostContextRegistry();
  t.after(() => registry.close());
  await registry.register("native-main", context("main"), "/workspace");
  const first = await stat(registry.registryPath);
  await registry.register("native-main", context("main"), "/workspace");
  assert.equal((await stat(registry.registryPath)).ino, first.ino, "ordinary resume does not rewrite the binding");
  const changed = context("main");
  changed.session.managedPreview = false;
  await registry.register("native-main", changed, "/workspace");
  assert.deepEqual(await vibe64DriverInputFromRegistry({
    data: { registryPath: registry.registryPath }, scope: "session", providerSessionId: "native-main"
  }), changed);
});

test("failed ownership writes retain the durable binding and can be retried", async (t) => {
  const registry = await createVibe64HostContextRegistry();
  t.after(() => registry.close());
  await registry.register("native-main", context("main"), "/workspace");
  const directory = path.dirname(registry.registryPath);
  await chmod(directory, 0o500);
  try {
    await assert.rejects(registry.register("native-main", context("temporary"), "/workspace"));
  } finally {
    await chmod(directory, 0o700);
  }
  assert.deepEqual(registry.get("native-main").promptContext, context("main"));
  assert.deepEqual(JSON.parse(await readFile(registry.registryPath, "utf8")).sessions[0].promptContext, context("main"));
  await registry.register("native-main", context("temporary"), "/workspace");
  assert.deepEqual(registry.get("native-main").promptContext, context("temporary"));
  assert.deepEqual((await readdir(directory)).sort(), ["sessions.json", "sessions.lock"], "no temporary registry file outlives a write");
});

test("Genesis context survives a controller restart at the same native runtime path", async (t) => {
  const root = await mkdtemp("/tmp/vibe64-genesis-registry-restart-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await createVibe64HostContextRegistry(root);
  await first.register("native-main", context("main"), "/workspace/source");
  await first.close();
  const next = await createVibe64HostContextRegistry(root);
  t.after(() => next.close());
  assert.equal(next.registryPath, first.registryPath);
  await next.register("native-temporary", context("temporary"), "/workspace/source");
  assert.deepEqual(await vibe64DriverInputFromRegistry({
    data: { registryPath: next.registryPath }, scope: "session", providerSessionId: "native-main"
  }), context("main"));
  assert.equal(JSON.parse(await readFile(next.registryPath, "utf8")).sessions[0].workdir, "/workspace/source");
});

const savedIds = async (registryPath) => JSON.parse(await readFile(registryPath, "utf8")).sessions
  .map(({ upstreamSessionId }) => upstreamSessionId);

test("a saved binding this release cannot read, or a damaged registry, never stops new conversations", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-registry-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registryPath = path.join(root, "sessions.json");
  const valid = { upstreamSessionId: "kept", workdir: "/workspace/source", promptContext: context("main") };
  const retired = context("main");
  retired.session.retiredCapability = true; // a capability an earlier release had
  const missing = context("temporary");
  delete missing.session.managedGit; // a capability this release requires that an earlier one lacked
  await writeFile(registryPath, JSON.stringify({ sessions: [
    valid,
    { upstreamSessionId: "retired", workdir: "/workspace/source", promptContext: retired },
    { upstreamSessionId: "missing", workdir: "/workspace/source", promptContext: missing },
    { upstreamSessionId: "no-context", workdir: "/workspace/source", promptContext: null },
    { promptContext: context("main") },
    "not an entry"
  ] }));
  const registry = await createVibe64HostContextRegistry(root);
  assert.deepEqual(registry.get("kept"), valid);
  assert.equal(registry.get("retired"), undefined);
  await registry.register("new", context("temporary"), "/workspace/source");
  assert.deepEqual(await savedIds(registryPath), ["kept", "new"]);
  await registry.close();

  for (const damaged of ["{", "null", JSON.stringify({ sessions: { kept: valid } })]) {
    await writeFile(registryPath, damaged);
    const next = await createVibe64HostContextRegistry(root);
    await next.register("after-damage", context("main"), "/workspace/source");
    assert.deepEqual(await savedIds(registryPath), ["after-damage"], damaged);
    await next.close();
  }
});

// The bound VIBE64_HOST_CONTEXT_MAX_SESSIONS: every conversation start and resume registers again, so only bindings of
// conversations that have not started for this many others go.
const MAX_SESSIONS = 256;

test("the registry keeps the most recently registered conversations, so its file stays the same size however many have run", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-registry-bound-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = await createVibe64HostContextRegistry(root);
  t.after(() => registry.close());
  await registry.register("resumed", context("main"), "/workspace/source");
  const counts = [];
  for (let index = 0; index < 2 * MAX_SESSIONS; index++) {
    await registry.register(`conversation-${index}`, context("temporary"), "/workspace/source");
    // A conversation resumed with an unchanged binding is recent again, without a write of its own.
    if (index % 64 === 0) await registry.register("resumed", context("main"), "/workspace/source");
    if (index === MAX_SESSIONS || index === 2 * MAX_SESSIONS - 1) counts.push((await savedIds(registry.registryPath)).length);
  }
  assert.deepEqual(counts, [MAX_SESSIONS, MAX_SESSIONS], "the file holds as many bindings at twice the conversations");
  const ids = await savedIds(registry.registryPath);
  assert.equal(ids.at(-1), `conversation-${2 * MAX_SESSIONS - 1}`);
  assert.equal(ids.includes("resumed"), true, "a conversation resumed recently keeps its binding");
  assert.equal(ids.includes("conversation-0"), false, "the oldest binding goes");
  assert.equal(registry.get("conversation-0"), undefined);

  // A registry an earlier release let grow loads only its most recent bindings.
  await writeFile(registry.registryPath, JSON.stringify({ sessions: Array.from({ length: MAX_SESSIONS + 10 }, (_, index) => ({
    upstreamSessionId: `earlier-${index}`, workdir: "/workspace/source", promptContext: context("main")
  })) }));
  const restarted = await createVibe64HostContextRegistry(root);
  t.after(() => restarted.close());
  const loaded = await savedIds(restarted.registryPath);
  assert.equal(loaded.length, MAX_SESSIONS);
  assert.equal(loaded[0], "earlier-10");
});

test("two processes given one runtime directory keep each other's bindings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-registry-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Each registry stands for one process: it loads the file once, at its start.
  const first = await createVibe64HostContextRegistry(root);
  t.after(() => first.close());
  const second = await createVibe64HostContextRegistry(root);
  t.after(() => second.close());
  await first.register("first-main", context("main"), "/workspace/first");
  await second.register("second-main", context("main"), "/workspace/second");
  await first.register("first-temporary", context("temporary"), "/workspace/first");
  await second.register("second-temporary", context("temporary"), "/workspace/second");
  assert.deepEqual(await savedIds(first.registryPath),
    ["first-main", "second-main", "first-temporary", "second-temporary"]);
  assert.deepEqual(await vibe64DriverInputFromRegistry({
    data: { registryPath: first.registryPath }, scope: "session", providerSessionId: "second-main"
  }), context("main"), "the hook still finds the other process's conversation");
});

test("two processes registering at the same moment keep both bindings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-registry-together-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await createVibe64HostContextRegistry(root);
  t.after(() => first.close());
  const second = await createVibe64HostContextRegistry(root);
  t.after(() => second.close());
  for (const round of [1, 2, 3]) {
    await Promise.all([
      first.register(`first-${round}`, context("main"), "/workspace/first"),
      second.register(`second-${round}`, context("main"), "/workspace/second")
    ]);
  }
  assert.deepEqual((await savedIds(first.registryPath)).sort(),
    ["first-1", "first-2", "first-3", "second-1", "second-2", "second-3"]);
});
