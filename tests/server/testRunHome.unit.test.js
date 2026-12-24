import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { withRunHome } from "../../tooling/run-targeted-tests.mjs";
import { TEST_TOOLS_ROOT } from "./packagingRegistryTestTools.js";

// 11 Dec 2026: on the test machines the check account's home is under /var/cache, and 207 tests that ran Git in it (its
// identity read) were refused. Each run has a home of its own in its TMPDIR instead, on every machine, so no test reads
// the account's Git identity or settings; Playwright's browsers stay where the account installed them.
test("a test run's home and XDG folders are its own, inside its TMPDIR, and a child process sees them", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "vibe64-run-home-proof-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const account = { HOME: "/home/someone", XDG_CONFIG_HOME: "/home/someone/.config", XDG_CACHE_HOME: "/home/someone/cache",
    npm_config_cache: "/home/someone/npm", NPM_CONFIG_CACHE: "/home/someone/npm",
    // A host's own npm prefix for the account's global tools (its tool home).
    NPM_CONFIG_PREFIX: "/home/someone/.tools/npm", npm_config_prefix: "/home/someone/.tools/npm",
    // The account's npm and Git settings (npm's global one below its prefix), and a Git identity named in its environment.
    npm_config_userconfig: "/home/someone/.npmrc", npm_config_globalconfig: "/home/someone/.tools/npm/etc/npmrc", GIT_CONFIG_GLOBAL: "/home/someone/.gitconfig",
    GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "someone@example.com", GIT_COMMITTER_NAME: "Someone",
    GIT_COMMITTER_EMAIL: "someone@example.com", EMAIL: "someone@example.com" };
  const env = withRunHome({ ...process.env, ...account, TMPDIR: tmp, PLAYWRIGHT_BROWSERS_PATH: "" });
  assert.ok(env.HOME.startsWith(`${tmp}/`), env.HOME);
  assert.equal(existsSync(env.HOME), true, "the home exists before a test starts");
  assert.ok(env.npm_config_cache.startsWith(`${env.HOME}/`), env.npm_config_cache);
  // The account's XDG folders are not named, so each follows HOME: the run's, or one a test gives itself.
  for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    assert.equal(env[name], undefined, name);
  }
  assert.equal(env.NPM_CONFIG_CACHE, undefined);
  assert.equal(env.NPM_CONFIG_PREFIX, undefined);
  assert.equal(env.npm_config_prefix, undefined);
  for (const name of ["npm_config_userconfig", "npm_config_globalconfig", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) {
    assert.equal(env[name], undefined, name);
  }
  // Playwright's browsers, installed once in the account's cache, stay reachable there.
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, path.join("/home/someone/cache", "ms-playwright"));
  assert.equal(withRunHome({ ...account, TMPDIR: tmp, PLAYWRIGHT_BROWSERS_PATH: "/home/someone/browsers" }).PLAYWRIGHT_BROWSERS_PATH, "/home/someone/browsers");

  const seen = spawnSync(process.execPath, ["--input-type=module", "--eval",
    "import os from 'node:os'; console.log(JSON.stringify({ home: os.homedir(), config: process.env.XDG_CONFIG_HOME }))"],
  { encoding: "utf8", env });
  assert.equal(seen.status, 0, seen.stderr);
  assert.deepEqual(JSON.parse(seen.stdout), { home: env.HOME });
  // Git finds no identity of the account's there.
  const git = spawnSync("git", ["config", "--global", "user.email"], { encoding: "utf8", env });
  assert.equal(git.stdout.trim(), "");
});

// Catch-up review, 23 Dec 2026: the run's home kept the account's global Git settings out, but Git still read the
// system file and the settings an environment passes it (GIT_CONFIG_COUNT with its keys and values, and
// GIT_CONFIG_PARAMETERS, which `git -c` hands its children), so a host's commit.gpgsign or core.hooksPath could still
// decide every test that runs real Git.
test("a test run's Git reads no system settings and none the account's environment passes it", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "vibe64-run-git-proof-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const systemFile = path.join(tmp, "system-gitconfig");
  await writeFile(systemFile, "[commit]\n\tgpgsign = true\n");
  const account = { GIT_CONFIG_SYSTEM: systemFile, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/home/someone/hooks", GIT_CONFIG_PARAMETERS: "'init.templateDir'='/home/someone/templates'" };
  const env = withRunHome({ ...process.env, ...account, TMPDIR: tmp });
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  for (const name of Object.keys(account)) assert.equal(env[name], undefined, name);
  // In a repository of its own, so Git has settings to list (its own core.*): a Git that fails, or reads nothing, shows.
  const made = spawnSync("git", ["init", "--quiet"], { cwd: tmp, encoding: "utf8", env });
  assert.equal(made.status, 0, made.stderr);
  const listed = spawnSync("git", ["config", "--list"], { cwd: tmp, encoding: "utf8", env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^core\./mu, "Git listed its own settings, so the absence below means something");
  assert.doesNotMatch(listed.stdout, /gpgsign|hookspath|templatedir/iu);
});

// Catch-up review 140 F1, 23 Dec 2026: the variables above were dropped, but others act on Git as much: GIT_TEMPLATE_DIR
// is init.templateDir, whose hooks every `git init` copies, and a runner started from a Git hook inherits GIT_DIR and
// the other location variables, which send every test's Git at the hook's repository. No GIT_* of the account's
// reaches a test.
test("a test run's Git takes no template, repository or other setting the account's GIT_* variables name", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "vibe64-run-git-env-proof-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const template = path.join(tmp, "template");
  await mkdir(path.join(template, "hooks"), { recursive: true });
  await writeFile(path.join(template, "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const hookRepository = path.join(tmp, "hook-repository");
  assert.equal(spawnSync("git", ["init", "-q", hookRepository], { encoding: "utf8" }).status, 0);
  const account = { GIT_TEMPLATE_DIR: template, GIT_DIR: path.join(hookRepository, ".git"), GIT_WORK_TREE: hookRepository,
    GIT_INDEX_FILE: path.join(hookRepository, ".git", "index"), GIT_OBJECT_DIRECTORY: path.join(hookRepository, ".git", "objects"),
    GIT_COMMON_DIR: path.join(hookRepository, ".git"), GIT_CEILING_DIRECTORIES: tmp };
  const env = withRunHome({ ...process.env, ...account, TMPDIR: tmp });
  for (const name of Object.keys(account)) assert.equal(env[name], undefined, name);
  const own = path.join(tmp, "own");
  const git = (...args) => spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd: own, encoding: "utf8", env });
  await mkdir(own);
  assert.equal(git("init", "-q").status, 0);
  assert.equal(existsSync(path.join(own, ".git", "hooks", "pre-commit")), false, "the account's template gave no hook");
  const commit = git("commit", "-q", "--allow-empty", "-m", "first");
  assert.equal(commit.status, 0, commit.stderr);
  assert.equal(git("rev-parse", "--absolute-git-dir").stdout.trim(), path.join(own, ".git"));
});

// 12 Dec 2026 review: the publishing tests' throwaway registries (Verdaccio, pypiserver) were installed into the
// account's cache, which a run's own home made the run's: every run installed them again from the internet. They are
// kept in the checkout's own cache instead, which outlives the run and which tests may change.
test("the publishing tests' registry tools are kept in the checkout, not in a run's home", () => {
  const checkout = path.resolve(new URL("../..", import.meta.url).pathname);
  assert.ok(TEST_TOOLS_ROOT.startsWith(path.join(checkout, "node_modules", ".cache") + path.sep), TEST_TOOLS_ROOT);
});
