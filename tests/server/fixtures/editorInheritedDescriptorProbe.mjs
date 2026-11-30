// An editor whose launcher left it a descriptor open across exec at 40, above those Node marks close-on-exec as it
// starts, for editorInheritedDescriptors.unit.test.js. It boots as the editor server does (createServer), then starts
// one of each child the editor starts itself: a terminal, a detached service with its reaper, the Git identity read
// and an SQLite worker. It sends what each one holds over its IPC channel, and exits. Each shell lists its descriptors
// with no redirection of its own, which would hold a saved copy of one while ls reads them.
// Usage: node editorInheritedDescriptorProbe.mjs <dir>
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

/** Whether a running process holds a descriptor onto what the editor inherited. */
function holds(pid, inherited) {
  return readdirSync(`/proc/${pid}/fd`).some((fd) => target(pid, fd) === inherited);
}

/** Whether a process is this editor's detached reaper. */
function isReaper(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1] === String(process.pid) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("detachedReaper.js");
  } catch {
    return false;
  }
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
const flags = /^flags:\s*([0-7]+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${INHERITED}`, "utf8"))[1];
const app = await createServer({
  managedSourceRoot: path.join(root, "managed"),
  projectsRoot: path.join(root, "projects"),
  systemRoot: path.join(root, "state")
});
const result = {
  inheritedOpenAcrossExec: inherited.startsWith("socket:") && (Number.parseInt(flags, 8) & O_CLOEXEC) === 0,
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
const reaper = await waitFor(() => readdirSync("/proc").find((pid) => /^\d+$/u.test(pid) && isReaper(pid)), "the detached reaper");
result.reaperHoldsIt = holds(reaper, inherited);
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

writeFileSync(path.join(root, "probe.sqlite"), "");
const database = knex({ client: SQLiteClient, connection: { filename: path.join(root, "probe.sqlite") }, useNullAsDefault: true });
const connection = await database.client.acquireConnection();
result.sqliteWorkerHoldsIt = holds(connection.child.pid, inherited);
await database.client.releaseConnection(connection);
await database.destroy();

await app.close();
process.send(result, () => process.exit(0));
