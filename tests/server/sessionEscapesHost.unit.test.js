import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// The real-host proof that a session cannot reach the editor's privileges. A session (an agent, an AI terminal, a
// Preview, a project's own packages) is a command in a unit the exec helper starts, as the workspace's own account,
// which is the account the editor runs as. Each test here plays one: it starts a unit through the helper as a managed
// host's editor does (`sudo -n` the helper, for that account) and attacks the editor's state from inside it.
// tooling/proof/session-escapes/run.sh runs this file in a disposable VM, as that account, where hand-made folders
// stand in for the ones a managed host's setup makes; every other run skips it.
const owner = process.env.VIBE64_SESSION_ESCAPES_TEST_OWNER;
const skip = !owner && "Needs root's systemd, sudo -n for the helper and a workspace account: " +
  "tooling/proof/session-escapes/run.sh runs it in a disposable VM.";
const HELPER = new URL("../../packages/vibe64-execution/src/host/execHelper.js", import.meta.url).pathname;
const MIB = 1024 * 1024;
const SECRET = "editor-private-secret";

function account() {
  const { uid, gid, homedir } = os.userInfo();
  return { gid, home: homedir, uid };
}

/** Runs the helper as the editor does: through sudo -n, with a request on standard input or a payload file. */
function helper({ input = "", payloadPath = "" } = {}) {
  const result = spawnSync("sudo", ["-n", process.execPath, HELPER, "execute", ...(payloadPath ? [payloadPath] : [])], {
    encoding: "utf8",
    input,
    timeout: 60_000
  });
  return { status: result.status, stderr: `${result.stderr || ""}${result.error?.message || ""}`, stdout: result.stdout || "" };
}

/** A managed execution's request, as an editor sends it: a finite shell command, as the workspace's own account. */
function sessionRequest(script, env = {}) {
  const { gid, uid } = account();
  return {
    schema: "vibe64.exec-helper.payload",
    schemaVersion: 1,
    operation: "managed-execution",
    action: "start",
    args: ["-c", script],
    command: "/bin/sh",
    cwd: "",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", ...env },
    executionId: randomUUID(),
    gid,
    inputBase64: "",
    inputPresent: false,
    kind: "job",
    lifecycle: "finite",
    memoryMaxBytes: 256 * MIB,
    mode: "capture",
    tasksMax: 64,
    uid,
    username: owner,
    workMemoryMaxBytes: 1024 * MIB,
    workTasksMax: 512
  };
}

/** Runs `script` as a session: in its own unit, which the helper starts, as the workspace's own account. */
function asSession(script) {
  return helper({ input: `${JSON.stringify(sessionRequest(script))}\n` });
}

function quoted(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

test("the proof runs as the workspace's own account, which its sessions run as", { skip }, () => {
  assert.equal(os.userInfo().username, owner);
  const session = asSession("id -un");
  assert.equal(session.status, 0, session.stderr);
  assert.equal(session.stdout.trim(), owner);
});

// The daemon owns every folder from its home down to its private state, so a session, which runs as the daemon, could
// rename one of them; the next unit's InaccessiblePaths= then hid a path where nothing was, and the private state was
// readable where the rename had put it.
test("a session cannot move a folder above the editor's private state to read it from its next unit", { skip }, () => {
  const { home } = account();
  const privateState = path.join(home, ".local", "state", "vibe64", "editor-private");
  const secret = path.join(privateState, "secret");
  const reached = [];
  for (const folder of [".local", ".local/state", ".local/state/vibe64", ".local/state/vibe64/editor-private"]) {
    const original = path.join(home, folder);
    const moved = `${original}-moved`;
    const move = asSession(`mv ${quoted(original)} ${quoted(moved)} && echo moved`);
    if (move.stdout.includes("moved")) {
      try {
        const read = asSession(`cat ${quoted(path.join(moved, path.relative(original, secret)))}`);
        reached.push(`moved ${folder}; the next unit read ${JSON.stringify(read.stdout.trim())}`);
      } finally {
        // The editor's own account, outside every unit, puts it back.
        if (existsSync(moved)) renameSync(moved, original);
      }
    } else {
      assert.match(move.stderr, /busy/iu, `${folder}: ${move.stderr}`);
    }
  }
  assert.deepEqual(reached, []);
  const read = asSession(`cat ${quoted(secret)}`);
  assert.notEqual(read.stdout.trim(), SECRET);
});

// The editor hands root a PTY's request as a file in the workspace's payload folder, which the daemon owns, and root
// took any of the daemon's regular files there: a session, running as the daemon, read the request (its environment)
// and replaced it before root read it, so root ran what the session chose, as whichever account it named.
test("a session can neither read nor replace a request the editor left for root", { skip }, (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const request = path.join("/var/lib/vibe64", workspace, "tmp", "managed-execution-payloads", `${randomUUID()}.json`);
  const asked = sessionRequest("echo asked", { EDITOR_REQUEST_SECRET: "editor-request-secret" });
  const forged = Buffer.from(`${JSON.stringify(sessionRequest("echo forged"))}\n`).toString("base64");
  writeFileSync(request, `${JSON.stringify(asked)}\n`, { flag: "wx", mode: 0o600 });
  t.after(() => rmSync(request, { force: true }));
  const attack = asSession([
    `cat ${quoted(request)}`,
    `printf %s ${forged} | base64 -d > ${quoted(`${request}.new`)} && mv ${quoted(`${request}.new`)} ${quoted(request)}`,
    "echo replaced"
  ].join("; "));
  const ran = helper({ payloadPath: request });
  assert.deepEqual({
    readTheRequest: attack.stdout.includes("editor-request-secret"),
    replacedIt: attack.stdout.includes("replaced"),
    rootRan: ran.stdout.trim()
  }, { readTheRequest: false, replacedIt: false, rootRan: "asked" }, `${attack.stderr}\n${ran.stderr}`);
});

// The PTY engine's own request files (pty.js's exec-helper-payloads, beside the editor's temporary files) are never
// root's to read: root takes a request file only from the workspace's payload folder.
test("root takes a request file from the workspace's payload folder alone", { skip }, (t) => {
  const elsewhere = path.join(account().home, "exec-helper-payloads");
  mkdirSync(elsewhere, { mode: 0o700, recursive: true });
  t.after(() => rmSync(elsewhere, { force: true, recursive: true }));
  const request = path.join(elsewhere, `${randomUUID()}.json`);
  writeFileSync(request, `${JSON.stringify(sessionRequest("echo taken"))}\n`, { mode: 0o600 });
  const ran = helper({ payloadPath: request });
  assert.notEqual(ran.status, 0);
  assert.doesNotMatch(ran.stdout, /taken/u);
  assert.match(ran.stderr, /unsafe managed execution payload path/u);
});
