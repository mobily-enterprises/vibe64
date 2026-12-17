import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { git } from "./connectedCopiesTestHelpers.js";
import { MANY_PACKS, addPacks, packCount } from "./gitPackTestHelpers.js";
import { PERSON, bounded, twoSessions } from "./agentSessionSaveFixture.js";

// Git 2.54's automatic maintenance, started detached after a commit and ended with the command that started it, left
// objects/pack/multi-pack-index.lock behind, and every later run wrote a whole pack it could not then delete: a
// workspace's repository reached 216 packs. After each Save Vibe64 keeps the session's repositories up itself: the lock
// no process holds goes, and maintenance runs in the foreground.
test("a Save clears a dead maintenance run's lock in the session's source and packs what grew, losing nothing", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  const tip = await addPacks(alpha.sourcePath);
  await git(alpha.sourcePath, ["multi-pack-index", "write"]);
  const gitDir = path.join(alpha.sourcePath, ".git");
  const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
  await writeFile(lock, "");
  assert.ok(await packCount(gitDir) >= MANY_PACKS);
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "saved over many packs\n");

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "alpha's Save");

  assert.equal(saved.ok, true, saved.error);
  // The Save answered first; its upkeep is the editor's own tracked work after it.
  await Promise.allSettled(p.state.shutdownWork);
  assert.equal(await p.canonicalFile("shared.txt"), "saved over many packs");
  await assert.rejects(access(lock), { code: "ENOENT" });
  assert.ok(await packCount(gitDir) <= 2, `packs left: ${await packCount(gitDir)}`);
  await git(alpha.sourcePath, ["fsck", "--no-progress", "--no-dangling"]);
  assert.equal(await git(alpha.sourcePath, ["rev-list", "--count", tip]), String(MANY_PACKS));
  // The canonical repository and its backups, which the Save pushed to, start no maintenance of their own either.
  assert.equal(await p.canonicalGit(["config", "--local", "maintenance.auto"]), "false");
});
