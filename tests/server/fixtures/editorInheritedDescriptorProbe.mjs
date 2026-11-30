// An editor whose launcher left it a descriptor open across exec at 40, above those Node marks close-on-exec as it
// starts, for editorInheritedDescriptors.unit.test.js. It boots as the editor server does (createServer), then starts
// one of each child the editor starts itself: a terminal, a detached service, the Git identity read, and then, with a
// terminal open, whose pty master node-pty leaves open across exec in the editor, a detached reaper and an SQLite
// worker. It sends what each one holds over its IPC channel, and exits. Each shell lists its descriptors with no
// redirection of its own, which would hold a saved copy of one while ls reads them.
// Usage: node editorInheritedDescriptorProbe.mjs <dir>
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import knex from "knex";

import { createServer } from "../../../server.js";
import { SQLiteClient } from "../../../packages/vibe64-database-tools/src/server/sqliteClient.js";
import { runDetachedCommand, stopDetachedExecution } from "../../../packages/vibe64-execution/src/server/engines/detached.js";
import {
  closeTerminalSessionsForNamespace,
  startTerminalSession
} from "../../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { gitIdentityEnvSync } from "../../../packages/vibe64-execution/src/server/env/gitIdentityEnv.js";

const INHERITED = 40;
const O_CLOEXEC = 0o2000000;
const PTY_MASTER = /^\/dev\/(?:pts\/)?ptmx$/u;
const HELPER = new URL("../../../packages/vibe64-execution/src/server/runtime/inheritedDescriptors.js", import.meta.url).href;
const root = process.argv[2];
const env = { HOME: root, PATH: process.env.PATH };

/** What a descriptor of a process points at, or "" once it is gone. */
function target(pid, fd) {
  try {
    return readlinkSync(`/proc/${pid}/fd/${fd}`);
  } catch {
    return "";
  }
}

/** Each "<fd> -> <target>" line of `ls -l /proc/<pid>/fd` above stdio, as "<fd>=<target>". */
function listed(text) {
  return [...text.matchAll(/ (\d+) -> (\S+)/gu)].filter(([, fd]) => Number(fd) > 2).map(([, fd, to]) => `${fd}=${to}`);
}

/** Whether one of this editor's descriptors stays open across exec. */
function openAcrossExec(fd) {
  const flags = /^flags:\s*([0-7]+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))[1];
  return (Number.parseInt(flags, 8) & O_CLOEXEC) === 0;
}

/** What a running process holds of what the editor inherited and of a terminal's pty master. */
function held(pid) {
  const targets = readdirSync(`/proc/${pid}/fd`).map((fd) => target(pid, fd));
  return [...new Set(targets.filter((to) => to === inherited || PTY_MASTER.test(to)))].sort();
}

/** Whether a process is one of this editor's detached reapers. */
function isReaper(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1] === String(process.pid) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("detachedReaper.js");
  } catch {
    return false;
  }
}

/**
 * What a Node child the editor just started holds once it has started, which it may not have yet when it is first
 * listed: what it held last if it still holds something after as long as waitFor waits.
 */
async function heldOnceStarted(pid) {
  let holding = held(pid);
  for (let tries = 0; holding.length > 0 && tries < 200; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    holding = held(pid);
  }
  return holding;
}

async function waitFor(check, what) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`gave up waiting for ${what}`);
}

const inherited = target(process.pid, INHERITED);
const inheritedOpenAcrossExec = inherited.startsWith("socket:") && openAcrossExec(INHERITED);
const app = await createServer({
  managedSourceRoot: path.join(root, "managed"),
  projectsRoot: path.join(root, "projects"),
  systemRoot: path.join(root, "state")
});
const result = {
  inheritedOpenAcrossExec,
  editorStillHoldsIt: target(process.pid, INHERITED) === inherited
};

let terminalOutput = "";
startTerminalSession({
  args: ["-c", "ls -l /proc/$$/fd; echo END"],
  command: "sh",
  cwd: root,
  env,
  namespace: "inherited-descriptors",
  onOutput: ({ output }) => {
    terminalOutput = output;
  }
});
await waitFor(() => terminalOutput.includes("END"), "the terminal's listing");
result.terminal = listed(terminalOutput);
await closeTerminalSessionsForNamespace("inherited-descriptors");

const detachedLog = path.join(root, "detached.log");
const detached = await runDetachedCommand({
  args: ["-c", "ls -l /proc/$$/fd; echo END; exec sleep 30"],
  command: "sh",
  execution: { id: "inherited-descriptors" },
  logPath: detachedLog
}, { cwd: root, env });
if (!detached.ok) throw new Error(`the detached service did not start: ${detached.error || detached.output}`);
const detachedOutput = () => existsSync(detachedLog) ? readFileSync(detachedLog, "utf8") : "";
await waitFor(() => detachedOutput().includes("END"), "the detached service's listing");
result.detachedService = listed(detachedOutput());
await stopDetachedExecution("inherited-descriptors");

const bin = path.join(root, "bin");
const gitListing = path.join(root, "git.txt");
mkdirSync(bin);
// Bash, which redirects an external command's output in that command's own process.
writeFileSync(path.join(bin, "git"), `#!/bin/bash\nls -l /proc/$$/fd > ${gitListing}.tmp && mv ${gitListing}.tmp ${gitListing}\nexit 1\n`);
chmodSync(path.join(bin, "git"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
gitIdentityEnvSync({ env: {}, gitConfig: { cwd: root, env } });
// The shell holds the script it runs, which is its own.
result.gitIdentityRead = listed(readFileSync(gitListing, "utf8")).filter((entry) => !entry.endsWith(`=${path.join(bin, "git")}`));

const reaper = () => readdirSync("/proc").find((pid) => /^\d+$/u.test(pid) && isReaper(pid));
await waitFor(() => !reaper(), "the first detached service's reaper's end");
startTerminalSession({ args: ["-c", "exec sleep 30"], command: "sh", cwd: root, env, namespace: "inherited-descriptors-open" });
result.editorHoldsPtyMasterOpenAcrossExec = await waitFor(() => readdirSync("/proc/self/fd")
  .some((fd) => PTY_MASTER.test(target(process.pid, fd)) && openAcrossExec(fd)), "the open terminal's pty master");
// A Node child that gets the master below 16, where Node marks it close-on-exec as the child starts, drops it too.
const master = readdirSync("/proc/self/fd").find((fd) => PTY_MASTER.test(target(process.pid, fd)));
const lowMasterChild = spawn(process.execPath, ["--input-type=module", "-e", `
  import { readdirSync, readlinkSync } from "node:fs";
  import { closeInheritedDescriptors } from ${JSON.stringify(HELPER)};
  closeInheritedDescriptors();
  const targets = readdirSync("/proc/self/fd").map((fd) => { try { return readlinkSync("/proc/self/fd/" + fd); } catch { return ""; } });
  process.stdout.write(JSON.stringify([...new Set(targets.filter((to) => ${PTY_MASTER}.test(to)))]));
`], { stdio: ["ignore", "pipe", "inherit", "ignore", "ignore", Number(master)] });
let lowMasterOutput = "";
lowMasterChild.stdout.on("data", (chunk) => {
  lowMasterOutput += chunk;
});
await new Promise((resolve) => lowMasterChild.stdout.once("end", resolve));
result.nodeChildGivenMasterAtFd5Holds = JSON.parse(lowMasterOutput);
const held2 = await runDetachedCommand({
  args: ["30"],
  command: "sleep",
  execution: { id: "inherited-descriptors-open" }
}, { cwd: root, env });
if (!held2.ok) throw new Error(`the second detached service did not start: ${held2.error || held2.output}`);
result.reaperHolds = await heldOnceStarted(await waitFor(reaper, "the detached reaper"));
await stopDetachedExecution("inherited-descriptors-open");

writeFileSync(path.join(root, "probe.sqlite"), "");
const database = knex({ client: SQLiteClient, connection: { filename: path.join(root, "probe.sqlite") }, useNullAsDefault: true });
const connection = await database.client.acquireConnection();
result.sqliteWorkerHolds = await heldOnceStarted(connection.child.pid);
await database.client.releaseConnection(connection);
await database.destroy();
await closeTerminalSessionsForNamespace("inherited-descriptors-open");

await app.close();
process.send(result, () => process.exit(0));
