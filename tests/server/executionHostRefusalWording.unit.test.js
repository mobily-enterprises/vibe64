import assert from "node:assert/strict";
import { closeSync, constants as fsConstants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { commandExitCode } from "../../packages/vibe64-execution/src/host/execHelper.js";
import { assertEnabledForVibe64, MEMBERSHIP_DIRECTORY } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { openRootOwnedDirectory, readOwnedFile } from "../../packages/vibe64-execution/src/host/hostFiles.js";
import { stagingLogWindow } from "../../packages/vibe64-execution/src/host/stagingLogin.js";

// What the privileged helper tells whoever runs it when it refuses or when a command is ended: the exit code keeps a
// kill apart from the command's own failure, each refusal names the folder or file, a membership that could not be read
// is told apart from a person who is not a member, and one mistake in `--lines` always gets the same answer.

const posix = { skip: typeof process.getuid !== "function" };

function scratch(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe64-host-refusals-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a command a signal ended exits 128 plus the signal and says which signal, while its own status is kept as it is", (t) => {
  const written = [];
  t.mock.method(process.stderr, "write", (text) => { written.push(String(text)); return true; });
  assert.equal(commandExitCode({ status: 3, signal: null }, "git"), 3);
  assert.equal(commandExitCode({ status: 0, signal: null }, "git"), 0);
  assert.deepEqual(written, [], "an ordinary exit writes nothing");
  assert.equal(commandExitCode({ status: null, signal: "SIGKILL" }, "node"), 137);
  assert.equal(commandExitCode({ status: null, signal: "SIGTERM" }, "node"), 143);
  assert.deepEqual(written, ["Vibe64 exec helper: node was ended by SIGKILL.\n", "Vibe64 exec helper: node was ended by SIGTERM.\n"]);
  assert.equal(commandExitCode({ status: null, signal: null }, "node"), 1, "no status and no signal stays a plain failure");
});

test("a person who is not a member and a membership that could not be read are told apart, and neither shows the file's content", posix, (t) => {
  const home = scratch(t);
  const users = path.join(home, ...MEMBERSHIP_DIRECTORY);
  mkdirSync(users, { recursive: true });
  const owner = { home, uid: process.getuid(), username: "shop-owner" };
  writeFileSync(path.join(users, "alice.json"), JSON.stringify({ status: "active", username: "alice" }));
  writeFileSync(path.join(users, "bob.json"), JSON.stringify({ status: "disabled", username: "bob" }));
  writeFileSync(path.join(users, "erin.json"), "not json at all, hunter2");

  assert.doesNotThrow(() => assertEnabledForVibe64(owner, "alice"));
  for (const username of ["bob", "frank"]) {
    assert.throws(() => assertEnabledForVibe64(owner, username), { message: "OS user is not enabled for Vibe64." });
  }
  assert.throws(() => assertEnabledForVibe64(owner, "erin"), (error) => {
    assert.match(error.message, /^OS user is not enabled for Vibe64: its membership record could not be read safely, which is a setup fault, not a refusal\./u);
    assert.ok(error.message.includes(users), "names the folder");
    assert.ok(!error.message.includes("hunter2"), "never the file's content");
    return true;
  });
  assert.throws(() => assertEnabledForVibe64({ ...owner, uid: owner.uid + 1 }, "alice"), /setup fault.*Ask the workspace administrator/u,
    "a file of another owner is unsafe, not a refusal");
  assert.throws(() => assertEnabledForVibe64({ ...owner, home: path.join(home, "nowhere") }, "alice"), { message: "OS user is not enabled for Vibe64." });
});

test("a folder or file the helper refuses is named, with what it must be", posix, (t) => {
  const root = scratch(t);
  const uid = process.getuid();
  const open = path.join(root, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  assert.throws(() => openRootOwnedDirectory(open, uid), (error) => {
    assert.ok(error.message.includes(open), error.message);
    assert.match(error.message, /not a directory only root can change \(it must be a real folder owned by user \d+ that group and others cannot write to\)\.$/u);
    return true;
  });

  const folder = path.join(root, "folder");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "wide.json"), "x".repeat(20));
  writeFileSync(path.join(folder, "loose.json"), "{}");
  chmodSync(path.join(folder, "loose.json"), 0o666);
  const descriptor = openSync(folder, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    assert.throws(() => readOwnedFile(descriptor, "wide.json", { maxBytes: 10, uid }), (error) => {
      assert.equal(error.code, "EVIBE64UNSAFEFILE");
      assert.equal(error.message, `Vibe64 exec helper refused a file that is too large: ${path.join(folder, "wide.json")} (at most 10 bytes).`);
      return true;
    });
    assert.throws(() => readOwnedFile(descriptor, "wide.json", { maxBytes: 100, uid: uid + 1 }), (error) => {
      assert.equal(error.code, "EVIBE64UNSAFEFILE");
      assert.ok(error.message.includes(path.join(folder, "wide.json")), error.message);
      assert.match(error.message, /refused a file that is not its owner's regular file: .* \(it must be a regular file owned by user \d+\)\.$/u);
      return true;
    });
    assert.throws(() => readOwnedFile(descriptor, "loose.json", { maxBytes: 100, uid, othersMayWrite: false }), /\(it must be a regular file owned by user \d+ that group and others cannot write to\)\.$/u);
    assert.equal(readOwnedFile(descriptor, "loose.json", { maxBytes: 100, uid }), "{}");
  } finally {
    closeSync(descriptor);
  }
});

test("staging-logs answers every number of lines out of range with the range, and a word that is no number with the usage", () => {
  for (const lines of ["0", "5001", "6000", "20000", "99999999999999999999"]) {
    assert.throws(() => stagingLogWindow(["--lines", lines]), /reads 1 to 5000 lines/u, `--lines ${lines}`);
  }
  assert.deepEqual(stagingLogWindow(["--lines", "5000"]).lines, 5000);
  assert.throws(() => stagingLogWindow(["--lines", "many"]), (error) => !/reads 1 to 5000 lines/u.test(error.message));
});
