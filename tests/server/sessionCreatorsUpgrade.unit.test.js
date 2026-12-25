import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-session-creators.js";
import { createSessionViewResolver } from "../../packages/vibe64-terminals/src/server/sessionViewResolver.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// A renewal's successor made before renewal carried created_by has none, so the session view resolver places it with
// the workspace owner's sessions, even a member's (security pass G29). 20261224-session-creators gives each such open
// session its predecessor's trusted created_by, following the editor's own renewal records, and leaves without one a
// session nothing in the editor's private state proves: never what the session's own folder says.

const MiB = 1024 * 1024;
const exists = (target) => lstat(target).then(() => true, () => false);

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-creators-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectsRoot = path.join(root, "projects");
  const privateProject = path.join(systemRoot, "editor-private", "projects", "shop");
  const createdBy = (id) => path.join(privateProject, "sessions", id, "created_by");
  /** An open session as the editor keeps it, its source folder and state folder, with its trusted created_by if any. */
  async function openSession(id, { person = "", group = "active" } = {}) {
    await mkdir(path.join(projectsRoot, "shop", "sessions", "active", id, "source"), { recursive: true });
    await mkdir(path.join(systemRoot, "projects", "shop", "sessions", group, id, "metadata"), { recursive: true });
    if (person) await trusted(id, person);
  }
  /** A session's trusted created_by, kept after the session is archived. */
  async function trusted(id, person) {
    await mkdir(path.dirname(createdBy(id)), { recursive: true });
    await writeFile(createdBy(id), `${person}\n`);
  }
  /** The project's record of a renewal of `from` into `to`, as the editor keeps it. */
  async function renewal(from, to, { file = from, folder = path.join(privateProject, "session-renewals") } = {}) {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `${file}.json`), JSON.stringify({
      kind: "vibe64.session_renewal", schemaVersion: 1, sessionId: from, renewalId: `r-${from}`, stage: "completed",
      status: "completed", successor: { sessionId: to }, actor: { id: "someone" }
    }));
  }
  /** What a session's own AI may write in its own metadata folder. */
  async function forged(id, name, value) {
    await writeFile(path.join(systemRoot, "projects", "shop", "sessions", "active", id, "metadata", name), `${value}\n`);
  }
  const messages = [];
  const run = (apply) => upgrade.run({ systemRoot, apply, report: (level, message) => messages.push(`${level}: ${message}`) });
  const read = async (id) => (await exists(createdBy(id))) ? (await readFile(createdBy(id), "utf8")).trim() : null;
  return { createdBy, forged, messages, openSession, projectsRoot, read, renewal, root, run, systemRoot, trusted };
}

test("the upgrade gives each renewed session its predecessor's creator, through a chain of renewals, and its check writes nothing", async (t) => {
  const w = await workspace(t);
  // bob's session b0 was renewed into b1 (archived, never given created_by), and b1 into b2, which is open.
  await w.trusted("b0", "bob");
  await w.renewal("b0", "b1");
  await w.renewal("b1", "b2");
  await w.openSession("b2");
  // alice's archived a0 renewed into the open a1, closing at upgrade time.
  await w.trusted("a0", "alice");
  await w.renewal("a0", "a1");
  await w.openSession("a1", { group: "closing" });
  // The owner's own session, recorded, stays as it is; an old session nothing proves stays without one.
  await w.openSession("o1", { person: "olivia" });
  await w.openSession("old");

  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(w.root, "helpers", "shop"), VIBE64_WORKSPACE_OWNER: "olivia" };
  const resolve = createSessionViewResolver({ env, systemRoot: w.systemRoot, projectsRoot: w.projectsRoot });
  const before = await resolve({ projectSlug: "shop", sessionId: "b2" });
  assert.deepEqual({ person: before.person, ownerSession: before.ownerSession }, { person: "olivia", ownerSession: false },
    "before it, bob's renewed session is placed with the owner's, though never given the owner's credentials");

  await w.run(false);
  assert.equal(await w.read("b2"), null, "the check writes nothing");
  assert.equal(await w.read("a1"), null);
  assert.ok(w.messages.some((line) => line.includes("2 renewed session(s)") && line.includes("1 session(s) with no creator")),
    w.messages.join("\n"));

  await w.run(true);
  assert.equal(await w.read("b2"), "bob");
  assert.equal(await w.read("a1"), "alice");
  assert.equal(await w.read("b1"), null, "an archived link of the chain is not written");
  assert.equal(await w.read("o1"), "olivia");
  assert.equal(await w.read("old"), null, "nothing proves who made it");
  assert.equal((await lstat(w.createdBy("b2"))).mode & 0o777, 0o600);
  const after = await resolve({ projectSlug: "shop", sessionId: "b2" });
  assert.deepEqual({ person: after.person, ownerSession: after.ownerSession }, { person: "bob", ownerSession: false });

  // A retry writes nothing more and changes nothing written.
  await w.trusted("b0", "mallory");
  await w.run(true);
  assert.equal(await w.read("b2"), "bob");
});

test("a value planted in the session-writable folder is never used: its own created_by and renewed_from, or a renewal record below the state root", async (t) => {
  const w = await workspace(t);
  await w.trusted("o0", "olivia");
  // A member's renewed session whose own folder says it was renewed from the owner's session and made by the owner.
  await w.trusted("m0", "bob");
  await w.renewal("m0", "m1");
  await w.openSession("m1");
  await w.forged("m1", "created_by", "olivia");
  await w.forged("m1", "renewed_from", "o0");
  // A session with no trusted renewal record, only one planted where sessions write (projects/<key>/session-renewals).
  await w.openSession("x1");
  await w.forged("x1", "renewed_from", "o0");
  await w.renewal("o0", "x1", { folder: path.join(w.systemRoot, "projects", "shop", "session-renewals") });
  // A private record that names another session than its own file, and two records that name the same successor.
  await w.openSession("y1");
  await w.renewal("o0", "y1", { file: "z9" });
  await w.openSession("d1");
  await w.trusted("d0", "bob");
  await w.renewal("o0", "d1");
  await w.renewal("d0", "d1");

  await w.run(true);
  assert.equal(await w.read("m1"), "bob", "the editor's renewal record and the predecessor's trusted record decide");
  assert.equal(await w.read("x1"), null, "a renewal record below the state root proves nothing");
  assert.equal(await w.read("y1"), null, "a record naming another session than its file proves nothing");
  assert.equal(await w.read("d1"), null, "two records naming one successor prove nothing");
  assert.ok(w.messages.some((line) => line.startsWith("warning: ") && line.includes("z9.json")), w.messages.join("\n"));
});

const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: per open or closing session the upgrade makes one lstat of its trusted
// created_by, and per project with a session that has none it reads the renewal records once, and a predecessor's
// created_by per link of a chain; nothing of a session's own folder, its archives or its other records.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of files as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await workspace(t);
    const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
    for (let index = 0; index < 200; index += 1) {
      const id = `s${index}`;
      const renewed = index % 2 === 0;
      if (renewed) {
        await w.trusted(`p${index}`, `person-${index % 7}`);
        await w.renewal(`p${index}`, id);
      }
      await w.openSession(id, renewed ? {} : { person: `person-${index % 7}` });
      for (let other = 0; other < scale.beside; other += 1) {
        await w.forged(id, `value_${other}`, "x".repeat(4096));
        await mkdir(path.dirname(w.createdBy(`p${index}`)), { recursive: true });
        await writeFile(path.join(path.dirname(w.createdBy(`p${index}`)), `record_${other}`), "x".repeat(4096));
      }
    }
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const archives = path.join(w.systemRoot, "projects", "shop", "sessions", "archived");
      await mkdir(archives, { recursive: true });
      await writeFile(path.join(archives, `big-${index}.tar.gz`), "");
      await truncate(path.join(archives, `big-${index}.tar.gz`), large ? 512 * MiB : MiB);
      const source = path.join(w.projectsRoot, "shop", "sessions", "active", "s0", "source", `big-${index}.bin`);
      await writeFile(source, "");
      await truncate(source, large ? 512 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await w.run(false);
      await w.run(true);
    });
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth };
    assert.equal(await w.read("s198"), "person-2");
  }
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
