import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { processUses } from "./processStarterUses.js";

// Every file of the editor (server.js, bin/, server/) and its packages (packages/; templates/, the files Vibe64 copies
// into a person's project, are not the editor and are skipped) that starts processes itself, with the number of times
// it uses what it takes from child_process, node-pty, execa or open (each reference to an imported name, and each
// dynamic import of one, or call naming one, as require and createRequire's functions take it), and why. The editor's
// finite commands start in commandExecutor.js, through commandSpawner.js; the rest of the editor starts only long-lived
// processes, once per owner, one finite command that cannot wait (the synchronous Git identity read) and the person's
// browser. Programs that are not the editor are listed too. Any other use, a new one in a listed file included, fails
// here, so a second way to start a command cannot grow unseen. Prose elsewhere points here instead of copying this list.
const LONG_LIVED = "long-lived, once per owner";
const FINITE_EXCEPTION = "the one finite exception";
const THE_BROWSER = "the person's browser";
const NOT_THE_EDITOR = "not the editor";
const PROCESS_STARTERS = new Map([
  ["packages/vibe64-execution/src/server/engines/commandExecutor.js", {
    kind: "where finite commands start",
    uses: 1,
    why: "The one spawn() of every finite command, in the editor's spawner or in a small process of its own."
  }],
  ["packages/vibe64-execution/src/server/engines/commandSpawner.js", {
    kind: LONG_LIVED,
    uses: 1,
    why: "Starts the command spawner itself, once per editor."
  }],
  ["packages/vibe64-execution/src/server/engines/terminalSessions.js", {
    kind: LONG_LIVED,
    uses: 1,
    why: "A runtime terminal needs a pseudo-terminal (node-pty), once per terminal."
  }],
  ["packages/vibe64-execution/src/server/engines/detached.js", {
    kind: LONG_LIVED,
    uses: 2,
    why: "A detached service writes its own log file and outlives its request, once per service; and the reaper that holds their process groups, once per editor."
  }],
  ["packages/vibe64-execution/src/server/env/gitIdentityEnv.js", {
    kind: FINITE_EXCEPTION,
    uses: 1,
    why: "A terminal's environment is built synchronously, so its Git identity read (spawnSync) cannot wait for the spawner's reply. Its asynchronous read goes through the spawner."
  }],
  ["packages/vibe64-database-tools/src/server/sqliteClient.js", {
    kind: LONG_LIVED,
    uses: 1,
    why: "A SQLite worker with its own IPC channel, once per connection, which keeps native queries off the editor's thread and lets them be cancelled."
  }],
  ["packages/vibe64-execution/src/server/engines/stdioBridge.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The stdio bridge program an AI engine's conversation runs in (conversationExecution.js starts it through the gateway), which starts the engine."
  }],
  ["packages/vibe64-terminals/src/server/opencodeSessionEnvironmentPlugin.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "A plugin OpenCode loads into its own server process, inside that execution's scope, which runs a fixed Node composer with bounded output and a timeout."
  }],
  ["packages/vibe64-terminals/src/server/gitPushCheck.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The pre-push hook Git runs on a push of the AI's that carries the session's GitHub token, its own program, which runs Git's fixed ls-remote, cat-file, fetch and log on the push's repository without a shell."
  }],
  ["packages/vibe64-packaging/bin/vibe64-publish.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The publishing command line, its own program, which runs Vibe64's fixed Git and tool commands without a shell."
  }],
  ["packages/vibe64-project/src/server/connectedAdapters/runStepCommand.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The command runner of bin/vibe64-connected, its own program (only it imports this file), which runs a connected adapter's step commands where the session's folders are, such as on a test machine, without a shell and with a time limit."
  }],
  ["bin/server.js", {
    kind: THE_BROWSER,
    uses: 3,
    why: "Opens the person's browser once, after the server has started (the open package runs the platform's opener, such as xdg-open, detached); the browser is the person's and outlives the editor."
  }],
  ["bin/run.js", {
    kind: NOT_THE_EDITOR,
    uses: 2,
    why: "The vibe64 launcher, its own program, which starts the editor server in this terminal or in a new terminal window."
  }],
  ["bin/dev.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The development launcher, its own program, which runs Vite's development server."
  }],
  ["packages/vibe64-core/src/server/accountGitIdentityFill.js", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The operator's one-time Account Git identity fill, which only the data fix programs import: run as root, it reads each person's Git config with git config as that person, in their own home, without a shell."
  }],
  ["packages/vibe64-usage-recording/runtime/php/build.mjs", {
    kind: NOT_THE_EDITOR,
    uses: 1,
    why: "The build script a person runs (node build.mjs) to compile the PHP usage recorder with php-config and a C compiler."
  }]
]);
const HOST_HELPER = "The execution helper, its own program, which the editor runs through sudo.";

// Public's own root, whatever the working directory: each file is named relative to it, as PROCESS_STARTERS names them.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

async function editorFiles() {
  const files = ["server.js"];
  async function walk(folder) {
    for (const entry of await readdir(path.join(REPO_ROOT, folder), { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && !["node_modules", "templates"].includes(entry.name)) await walk(file);
      else if (entry.isFile() && /\.(?:c|m)?js$/u.test(entry.name)) files.push(file);
    }
  }
  await walk("bin");
  await walk("server");
  await walk("packages");
  return files;
}


test("every file that starts processes itself is listed with its number of uses and why: a new use anywhere fails", async () => {
  const found = new Map();
  for (const file of await editorFiles()) {
    const source = await readFile(path.join(REPO_ROOT, file), "utf8");
    if (!/child_process|node-pty|execa|["']open["']/u.test(source)) continue;
    const uses = processUses(source);
    if (uses > 0) found.set(file, uses);
  }
  const listed = (file) => PROCESS_STARTERS.get(file) ||
    (file.startsWith("packages/vibe64-execution/src/host/") ? { kind: NOT_THE_EDITOR, uses: found.get(file), why: HOST_HELPER } : null);
  const unlisted = [...found].filter(([file, uses]) => listed(file)?.uses !== uses)
    .map(([file, uses]) => `${file}: ${uses} use${uses === 1 ? "" : "s"}${listed(file) ? `, listed with ${listed(file).uses}` : ""}`);
  assert.deepEqual(unlisted, [], "start these commands with spawnCommand or execFileCommand, or list the file with its reason");
  const stale = [...PROCESS_STARTERS.keys()].filter((file) => !found.has(file));
  assert.deepEqual(stale, [], "these files no longer start processes: remove them from the list");
  for (const { kind, why } of PROCESS_STARTERS.values()) {
    assert.ok([LONG_LIVED, FINITE_EXCEPTION, THE_BROWSER, NOT_THE_EDITOR, "where finite commands start"].includes(kind));
    assert.ok(why.length > 20);
  }
});

test("the count follows the code: a dynamic import, a require, a createRequire function, an alias and a namespace member each count, a mention in text does not", () => {
  assert.equal(processUses(`import { spawn } from "node:child_process"; spawn("a"); const start = spawn;`), 2);
  assert.equal(processUses(`import * as cp from "child_process"; cp.execFile("a"); cp.spawn("b");`), 2);
  assert.equal(processUses(`const cp = await import("node:child_process");`), 1);
  assert.equal(processUses(`const cp = require("child_process");`), 1);
  assert.equal(processUses(`const load = createRequire(import.meta.url); load("node-pty").spawn("sh");`), 1);
  assert.equal(processUses(`import open, { apps } from "open"; open(url, { app: { name: apps.browser } });`), 2);
  assert.equal(processUses(`socket.on("open", () => {}); emitter.emit("open");`), 0);
  assert.equal(processUses(`const inState = (state) => state; const open = inState("open");`), 0);
  assert.equal(processUses(`// child_process spawn\nconst text = "spawn(child_process)"; const o = { spawn: 1 }; o.spawn;`), 0);
});

test("the rule reads public's own files whatever the working directory", async () => {
  const cwd = process.cwd();
  process.chdir(os.tmpdir());
  try {
    const files = await editorFiles();
    assert.ok(files.includes("server.js"));
    for (const file of PROCESS_STARTERS.keys()) assert.ok(files.includes(file), file);
  } finally {
    process.chdir(cwd);
  }
});
