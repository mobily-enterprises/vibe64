import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  materializeProjectEnvironmentFiles,
  writeSourceFileAtomic
} from "../../packages/vibe64-project/src/server/projectEnvironmentFiles.js";
import { swapFolderAfterLookup } from "./swapBeforeOpening.js";

// The editor writes files into a person's source (environment files, the
// connections lock, Git's exclude, files the source editor saves), which the
// session can change. A folder on the way that is, or is swapped for, a link
// out of the source must not carry the write outside it (the editor's own
// state); a link that stays in the source still works as before.
async function withSource(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-source-writes-"));
  t.after(() => rm(base, { force: true, recursive: true }));
  const sourceRoot = path.join(base, "source");
  const outside = path.join(base, "editor-private");
  await mkdir(path.join(sourceRoot, ".git", "info"), { recursive: true });
  await writeFile(path.join(sourceRoot, ".git", "info", "exclude"), "# Keep local rules.\n");
  await mkdir(outside);
  await writeFile(path.join(outside, "editor.key"), "SECRET");
  await writeFile(path.join(outside, "exclude"), "SECRET");
  await writeFile(path.join(outside, ".env"), "SECRET");
  return { base, outside, sourceRoot };
}

async function untouched(outside) {
  assert.deepEqual((await readdir(outside)).sort(), [".env", "editor.key", "exclude"]);
  for (const name of [".env", "editor.key", "exclude"]) assert.equal(await readFile(path.join(outside, name), "utf8"), "SECRET");
}

test("a source file is not written through a folder that links out of the source", async (t) => {
  const { outside, sourceRoot } = await withSource(t);
  await symlink(outside, path.join(sourceRoot, "linked"));
  await writeSourceFileAtomic(sourceRoot, path.join(sourceRoot, "linked", "editor.key"), "FORGED").catch((error) => {
    assert.equal(error.code, "vibe64_path_outside_root");
  });
  await untouched(outside);
});

test("a source file is still written through a folder that links inside the source", async (t) => {
  const { sourceRoot } = await withSource(t);
  await mkdir(path.join(sourceRoot, "real"));
  await symlink("real", path.join(sourceRoot, "alias"));
  await writeSourceFileAtomic(sourceRoot, path.join(sourceRoot, "alias", "deeper", "note.txt"), "kept");
  assert.equal(await readFile(path.join(sourceRoot, "real", "deeper", "note.txt"), "utf8"), "kept");
});

test("Git's info folder swapped for a link after its check takes no exclude write outside the source", async (t) => {
  const { outside, sourceRoot } = await withSource(t);
  const swapped = swapFolderAfterLookup(t, {
    lookup: path.join(sourceRoot, ".git", "info", "exclude"),
    folder: path.join(sourceRoot, ".git", "info"),
    target: outside,
    aside: path.join(path.dirname(sourceRoot), "info-aside")
  });
  await materializeProjectEnvironmentFiles({
    environment: { DB_PASSWORD: "session value" }, files: [{ format: "dotenv", path: ".env" }], sourceRoot
  }).catch(() => null);
  assert.equal(swapped(), true);
  await untouched(outside);
});

test("an environment file's folder swapped for a link after its checks is neither moved aside nor written outside the source", async (t) => {
  const { outside, sourceRoot } = await withSource(t);
  await mkdir(path.join(sourceRoot, "config"));
  await writeFile(path.join(sourceRoot, "config", ".env"), "MINE=1\n");
  const now = new Date("2026-12-01T10:00:00.000Z");
  const backup = path.join(sourceRoot, "config", `.env.vibe64-backup-${now.toISOString().replace(/[:.]/gu, "-")}`);
  // The last check before the old file is moved aside: whether its backup name is free.
  const swapped = swapFolderAfterLookup(t, {
    lookup: backup, folder: path.join(sourceRoot, "config"), target: outside, aside: path.join(path.dirname(sourceRoot), "config-aside")
  });
  await materializeProjectEnvironmentFiles({
    environment: { DB_PASSWORD: "session value" }, files: [{ format: "dotenv", path: "config/.env" }], now, sourceRoot
  }).catch(() => null);
  assert.equal(swapped(), true);
  await untouched(outside);
});
