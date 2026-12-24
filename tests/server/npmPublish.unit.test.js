import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// `npm run npm-publish` against a stand-in `jskit-release` on PATH (it records the words it is given and can make
// `prepare` change a file, as a version bump does) and a temporary Git repository: what each call receives, and the
// two refusals.
const SCRIPT = fileURLToPath(new URL("../../tooling/release/npm-publish.mjs", import.meta.url));
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com"
};

function repository(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe64-npm-publish-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "package");
  const tools = path.join(root, "tools");
  mkdirSync(folder);
  mkdirSync(tools);
  const calls = path.join(root, "calls.log");
  // One line per call: its words, tab-separated. STANDIN_PREPARE_BUMP=1 makes `prepare` write a file;
  // STANDIN_PREPARE_STATUS is its exit status.
  writeFileSync(path.join(tools, "jskit-release"), [
    "#!/bin/sh",
    `printf '%s\\n' "$(printf '%s\\t' "$@")" >> '${calls}'`,
    'if [ "$1" = prepare ]; then',
    '  [ "$STANDIN_PREPARE_BUMP" = 1 ] && echo bumped > version-bump.txt',
    '  exit "${STANDIN_PREPARE_STATUS:-0}"',
    "fi",
    "exit 0",
    ""
  ].join("\n"));
  chmodSync(path.join(tools, "jskit-release"), 0o755);
  const git = (...args) => execFileSync("git", args, { cwd: folder, env: { PATH: process.env.PATH, ...GIT_ENV }, encoding: "utf8" });
  git("init", "--quiet");
  writeFileSync(path.join(folder, "package.json"), "{}\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "start");
  const publish = (args = [], env = {}) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: folder, encoding: "utf8", timeout: 20_000,
      env: { PATH: `${tools}${path.delimiter}${process.env.PATH}`, HOME: root, ...GIT_ENV, ...env }
    });
    return { status: result.status, stderr: result.stderr };
  };
  const called = () => {
    try {
      return readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => line.split("\t").filter(Boolean));
    } catch {
      return [];
    }
  };
  return { folder, git, publish, called };
}

test("a dry run only asks the release tool what publishing would do, with every word given", (t) => {
  const { publish, called } = repository(t);
  assert.equal(publish(["--dry-run", "--ci-override", "tests are slow"]).status, 0);
  assert.deepEqual(called(), [["publish", "--dry-run", "--ci-override", "tests are slow"]]);
});

test("prepare takes the publish's words but --ci-override with its reason, in both spellings, and publish takes them all", (t) => {
  const separate = repository(t);
  assert.equal(separate.publish(["--tag", "next", "--ci-override", "tests are slow"]).status, 0);
  assert.deepEqual(separate.called(), [["prepare", "--tag", "next"], ["publish", "--tag", "next", "--ci-override", "tests are slow"]]);
  const joined = repository(t);
  assert.equal(joined.publish(["--ci-override=tests are slow", "--tag", "next"]).status, 0);
  assert.deepEqual(joined.called(), [["prepare", "--tag", "next"], ["publish", "--ci-override=tests are slow", "--tag", "next"]]);
});

test("changes in the folder, committed or not, are refused before the release tool runs", (t) => {
  const { folder, publish, called } = repository(t);
  writeFileSync(path.join(folder, "new-file.txt"), "not committed\n");
  const refused = publish();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /commit or remove this folder's changes first/u);
  assert.deepEqual(called(), []);
});

test("a version bump that prepare makes stops the publish, leaving the bump to commit", (t) => {
  const { git, publish, called } = repository(t);
  const stopped = publish([], { STANDIN_PREPARE_BUMP: "1" });
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /version bump is ready in this folder\. Commit it as an ordinary change/u);
  assert.deepEqual(called(), [["prepare"]], "nothing is published right after a bump");
  assert.match(git("status", "--porcelain"), /version-bump\.txt/u);
  // Once the bump is the tip, the next run prepares nothing and publishes.
  git("add", "-A");
  git("commit", "--quiet", "-m", "bump");
  assert.equal(publish().status, 0);
  assert.deepEqual(called(), [["prepare"], ["prepare"], ["publish"]]);
});

test("a prepare that fails ends the run with its status and publishes nothing", (t) => {
  const { publish, called } = repository(t);
  assert.equal(publish([], { STANDIN_PREPARE_STATUS: "3" }).status, 3);
  assert.deepEqual(called(), [["prepare"]]);
});
