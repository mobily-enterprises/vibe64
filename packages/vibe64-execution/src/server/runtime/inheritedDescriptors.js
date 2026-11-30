// What a process's launcher left it open across exec. Node marks close-on-exec, as it starts, only the descriptors from
// 0 to 15 and those after them up to the first one not open (libuv's uv_disable_stdio_inheritance), so a descriptor a
// launcher leaves a process above a gap, as a CI runner's did, stays open across exec in it. On Linux, where libuv and
// node-pty start a child with fork and exec and close nothing, every child the process starts gets it. On macOS libuv and
// node-pty start one with posix_spawn and POSIX_SPAWN_CLOEXEC_DEFAULT, which passes it only its stdio.
//
// The editor closes them first thing as it boots (createServer in server.js), where every launcher reaches it: the
// command line, a service and a development preview, none of which passes it a descriptor on purpose. The command
// spawner closes them as it starts, for an editor that starts it without booting. The detached reaper and each SQLite
// worker close them as they start too, which drops the pty master of every terminal open in the editor: node-pty 1.1.0
// leaves each one open across exec, and the editor cannot mark it.
import { closeSync, readFileSync, readdirSync, readlinkSync } from "node:fs";

// O_CLOEXEC as Linux shows it in the octal flags of /proc/<pid>/fdinfo/<fd>.
const O_CLOEXEC = 0o2000000;
// A pseudo-terminal's master, as /proc/<pid>/fd shows it.
const PTY_MASTER = /^\/dev\/(?:pts\/)?ptmx$/u;
let inheritedClosed = false;

/**
 * Closes, on Linux, every descriptor above stderr that stays open across exec, except Node's IPC channel: Node and libuv
 * open each of their own close-on-exec, so each of those is one the process inherited. It closes every pty master too,
 * which Node never opens itself: one a child gets below 16 is marked close-on-exec as the child starts, but still held.
 * Only a process's first call closes anything, since what it opens itself afterwards, such as a terminal's pty master,
 * is its own. The descriptor /proc/self/fd is read through is gone by the time it is looked at, and is skipped. A
 * descriptor whose flags cannot be read throws.
 */
function closeInheritedDescriptors() {
  if (inheritedClosed || process.platform !== "linux") return;
  inheritedClosed = true;
  const channel = process.channel?.fd;
  for (const name of readdirSync("/proc/self/fd")) {
    const fd = Number(name);
    if (fd <= 2 || fd === channel) continue;
    let info;
    let target;
    try {
      info = readFileSync(`/proc/self/fdinfo/${name}`, "utf8");
      target = readlinkSync(`/proc/self/fd/${name}`);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    const flags = /^flags:\s*([0-7]+)$/mu.exec(info);
    if (!flags) throw new Error(`descriptor ${fd} shows no flags`);
    if ((Number.parseInt(flags[1], 8) & O_CLOEXEC) === 0 || PTY_MASTER.test(target)) closeSync(fd);
  }
}

export { closeInheritedDescriptors };
