import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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

// 12 Dec 2026 review: the publishing tests' throwaway registries (Verdaccio, pypiserver) were installed into the
// account's cache, which a run's own home made the run's: every run installed them again from the internet. They are
// kept in the checkout's own cache instead, which outlives the run and which tests may change.
test("the publishing tests' registry tools are kept in the checkout, not in a run's home", () => {
  const checkout = path.resolve(new URL("../..", import.meta.url).pathname);
  assert.ok(TEST_TOOLS_ROOT.startsWith(path.join(checkout, "node_modules", ".cache") + path.sep), TEST_TOOLS_ROOT);
});
