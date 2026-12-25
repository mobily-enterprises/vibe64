import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { markClaudeTerminalReady } from "../../packages/vibe64-terminals/src/server/claudeConversationEnvironment.js";

// Before the person's Claude terminal opens, the editor reads Claude's settings
// file, adds the folder trust and onboarding marks, and writes the whole file
// back. Claude runs as the session and can write its own home, so it can put a
// link in that file's place naming a file of the editor's own (or another
// project's): the editor must not copy that file into the home.
async function withClaudeHome(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-claude-home-"));
  try {
    const configDir = path.join(base, "claude");
    const workdir = path.join(base, "source");
    const outside = path.join(base, "editor-private", "store.json");
    await Promise.all([mkdir(configDir), mkdir(workdir), mkdir(path.dirname(outside))]);
    await writeFile(outside, JSON.stringify({ token: "SECRET editor token" }));
    return await callback({ base, configDir, outside, settings: path.join(configDir, ".claude.json"), workdir });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a Claude settings file that is a link out of the Claude home is not copied into it", async () => {
  await withClaudeHome(async ({ base, configDir, outside, settings, workdir }) => {
    await symlink(outside, settings);
    const ready = markClaudeTerminalReady({ CLAUDE_CONFIG_DIR: configDir }, { home: base }, workdir);
    await assert.rejects(ready.then(async () => assert.fail(`wrote back ${await readFile(settings, "utf8")}`)), (error) => {
      assert.doesNotMatch(String(error.message), /SECRET/u);
      assert.equal(error.code, "vibe64_path_outside_root");
      return true;
    });
    assert.equal((await lstat(settings)).isSymbolicLink(), true, "the link is left as it was");
  });
});

test("a Claude settings file kept elsewhere in the Claude home through a link gets its marks there, and the link stays", async () => {
  await withClaudeHome(async ({ base, configDir, settings, workdir }) => {
    const kept = path.join(configDir, "dotfiles", "claude.json");
    await mkdir(path.dirname(kept));
    await writeFile(kept, JSON.stringify({ oauthAccount: { emailAddress: "fixture@example.test" } }));
    await symlink(kept, settings);
    await markClaudeTerminalReady({ CLAUDE_CONFIG_DIR: configDir }, { home: base }, workdir);
    assert.equal((await lstat(settings)).isSymbolicLink(), true, "the person's link is not replaced by a copy");
    const written = JSON.parse(await readFile(kept, "utf8"));
    assert.deepEqual(written.oauthAccount, { emailAddress: "fixture@example.test" });
    assert.equal(written.hasCompletedOnboarding, true);
    assert.equal(written.projects[path.resolve(workdir)].hasTrustDialogAccepted, true);
  });
});

test("a Claude settings file not there yet is made in the Claude home, which is made too", async () => {
  await withClaudeHome(async ({ base, workdir }) => {
    const configDir = path.join(base, "new-claude");
    await markClaudeTerminalReady({ CLAUDE_CONFIG_DIR: configDir }, { home: base }, workdir);
    const file = path.join(configDir, ".claude.json");
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.equal((await lstat(configDir)).mode & 0o777, 0o700);
    const written = JSON.parse(await readFile(file, "utf8"));
    assert.equal(written.hasCompletedOnboarding, true);
    assert.equal(written.projects[path.resolve(workdir)].hasTrustDialogAccepted, true);
  });
});

test("a Claude settings file that is not valid JSON is refused in words that name it and say what to do, and is left as it was", async () => {
  await withClaudeHome(async ({ base, configDir, settings, workdir }) => {
    for (const damaged of ["{\"hasCompletedOnboarding\": tr", "", "null", "[1]"]) {
      await writeFile(settings, damaged);
      await assert.rejects(markClaudeTerminalReady({ CLAUDE_CONFIG_DIR: configDir }, { home: base }, workdir), (error) => {
        assert.equal(error.status, 409, JSON.stringify(damaged));
        assert.equal(error.code, "vibe64_claude_settings_unreadable");
        assert.equal(error.message, "Claude's settings file (.claude.json) is damaged. Repair or remove it, then open the terminal again.");
        return true;
      });
      assert.equal(await readFile(settings, "utf8"), damaged, "the file is not overwritten");
    }
  });
});