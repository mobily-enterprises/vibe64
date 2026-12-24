import assert from "node:assert/strict";
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearVibe64CurrentSessionAliasIfMatches,
  readVibe64CurrentSessionAlias,
  updateVibe64CurrentSessionAlias
} from "@local/vibe64-runtime/server/currentSessionAlias";

async function aliasFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-alias-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return { root, aliasPath: path.join(root, "selected") };
}

test("a current-session alias reads back the session it names, and an absent alias reads as no session", async (t) => {
  const { aliasPath } = await aliasFixture(t);
  assert.equal(await readVibe64CurrentSessionAlias({ aliasPath }), "");
  await updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "one" });
  assert.equal(await readVibe64CurrentSessionAlias({ aliasPath }), "one");
});

test("a current-session alias whose target is not a plain active/<id> link is refused as invalid", async (t) => {
  const { root, aliasPath } = await aliasFixture(t);
  for (const target of [path.join(root, "elsewhere"), "../x", "active/a/b", "other/x", "active/..", "/etc", "x"]) {
    await rm(aliasPath, { force: true });
    await symlink(target, aliasPath, "dir");
    await assert.rejects(
      readVibe64CurrentSessionAlias({ aliasPath }),
      (error) => error.code === "vibe64_current_session_alias_invalid" && error.message.includes(target),
      `target ${target}`
    );
  }
});

test("a current-session alias that is a real folder or file is refused to read, update and leave alone to clear", async (t) => {
  const { root, aliasPath } = await aliasFixture(t);
  await mkdir(aliasPath);
  await assert.rejects(readVibe64CurrentSessionAlias({ aliasPath }), /is not a symbolic link/u);
  await assert.rejects(updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "one" }), /is not a symbolic link/u);
  await assert.rejects(updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "" }), /is not a symbolic link/u);
  await clearVibe64CurrentSessionAliasIfMatches({ aliasPath, sessionId: "one" });
  assert.equal((await lstat(aliasPath)).isDirectory(), true);

  const fileAlias = path.join(root, "file-alias");
  await writeFile(fileAlias, "data");
  await assert.rejects(readVibe64CurrentSessionAlias({ aliasPath: fileAlias }), /is not a symbolic link/u);
  await assert.rejects(updateVibe64CurrentSessionAlias({ aliasPath: fileAlias, sessionId: "one" }), /is not a symbolic link/u);
  assert.equal((await lstat(fileAlias)).isFile(), true);
});

test("clearing an alias removes it only when it still names that session", async (t) => {
  const { aliasPath } = await aliasFixture(t);
  await updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "one" });
  await clearVibe64CurrentSessionAliasIfMatches({ aliasPath, sessionId: "two" });
  assert.equal(await readlink(aliasPath), path.join("active", "one"));
  await clearVibe64CurrentSessionAliasIfMatches({ aliasPath, sessionId: "one" });
  assert.equal(await readVibe64CurrentSessionAlias({ aliasPath }), "");
});

test("updating an alias with no session id removes the alias", async (t) => {
  const { aliasPath } = await aliasFixture(t);
  await updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "one" });
  await updateVibe64CurrentSessionAlias({ aliasPath, sessionId: "" });
  assert.equal(await readVibe64CurrentSessionAlias({ aliasPath }), "");
});
