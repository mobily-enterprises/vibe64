// The command spawner: the small process that starts the editor server's finite commands. commandSpawner.js starts it
// and explains why it exists; commandExecutor.js starts each command. This file only connects the two.
//
// It talks only through what the editor created when it started it, which nothing else holds: the IPC channel, and a
// pipe (fd 4) it writes each started command's id and pid to. Node marks both close-on-exec as it starts, so no command
// inherits them. It ends when the editor goes, however it goes: the channel's disconnect. It first ends every command
// still running, as the detached reaper ends a group (SIGTERM, then SIGKILL after END_GRACE_MS), so no command outlives
// the editor. Signals sent to the editor's whole process group (a terminal's Ctrl-C) or cgroup (a service manager's
// stop) do not end it, so the commands running while the editor stops are still reported until the editor exits. A
// message it does not know makes it say so on its stderr and exit, so the editor fails the commands it was running.
//
// A command gets no other descriptor either. Node marks close-on-exec, as it starts, only the descriptors from 0 to 15
// and those after them up to the first one not open (libuv's uv_disable_stdio_inheritance), so a descriptor the
// editor's own parent left it above a gap, as a CI runner's did, stays open across exec in the editor and in this
// process, and on Linux, where libuv starts a command with fork and exec, every command would get it. Before it reads
// its first message, the spawner closes each descriptor it holds beyond its stdio, channel and start records that is
// open across exec: Node and libuv open every one of their own close-on-exec, so each of those is one it inherited, and
// it uses none of them. On macOS libuv starts a command with posix_spawn and POSIX_SPAWN_CLOEXEC_DEFAULT, which passes
// it only its stdio. A spawner that cannot read its descriptors says so on its stderr and exits, so the editor's boot
// check fails instead of its commands holding what they should not.

import { closeSync, readFileSync, readdirSync, writeSync } from "node:fs";

import { START_RECORD_BYTES, createCommandExecutor, describeMessage } from "./commandExecutor.js";

const START_RECORDS_FD = 4;
// The detached reaper's grace: a command gets as long after SIGTERM as an ordinary stop gives it.
const END_GRACE_MS = 3_000;
// O_CLOEXEC as Linux shows it in the octal flags of /proc/<pid>/fdinfo/<fd>.
const O_CLOEXEC = 0o2000000;

/**
 * Closes every descriptor above the start records' that stays open across exec, on Linux. The one this spawner reads
 * /proc/self/fd through is closed by the time its flags are read, and is skipped.
 */
function closeInheritedDescriptors() {
  if (process.platform !== "linux") return;
  for (const name of readdirSync("/proc/self/fd")) {
    const fd = Number(name);
    if (fd <= START_RECORDS_FD) continue;
    let info;
    try {
      info = readFileSync(`/proc/self/fdinfo/${name}`, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    const flags = /^flags:\s*([0-7]+)$/mu.exec(info);
    if (!flags) throw new Error(`descriptor ${fd} shows no flags`);
    if ((Number.parseInt(flags[1], 8) & O_CLOEXEC) === 0) closeSync(fd);
  }
}

try {
  closeInheritedDescriptors();
} catch (error) {
  process.stderr.write(`Vibe64's command spawner could not close the descriptors it inherited (${error.message}) and stops.\n`);
  process.exit(70);
}

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(signal, () => {});

const { endAll, receive } = createCommandExecutor({
  send: (message, onWritten) => process.send(message, onWritten),
  refuse: (message) => {
    process.stderr.write(`Vibe64's command spawner refused a message it does not know (${describeMessage(message)}) and stops.\n`);
    process.exit(70);
  },
  // The copy of an editor's socket a spawn came with, once its command has its own.
  releaseHandle: (handle) => handle.close(),
  // A blocking write of one small record, which the executor's cap keeps from ever waiting.
  recordStart: (id, pid) => {
    const record = Buffer.alloc(START_RECORD_BYTES);
    record.writeBigUInt64LE(BigInt(id), 0);
    record.writeUInt32LE(pid, 8);
    const written = writeSync(START_RECORDS_FD, record);
    if (written !== START_RECORD_BYTES) throw new Error(`Vibe64's command spawner wrote ${written} bytes of a start record.`);
  }
});
process.on("message", receive);
process.on("disconnect", () => {
  void endAll(END_GRACE_MS).finally(() => process.exit(0));
});
