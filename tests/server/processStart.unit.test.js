import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import test from "node:test";

import {
  processGroupHasLiveMember,
  processStartIdentityPlatform,
  readProcessStart
} from "@local/vibe64-execution/server";

// The two tests of the ps-based identity run the machine's own `ps` (procps, with lstart): where there is none they skip,
// saying so, and the test machines (public's server tests, `npm --prefix online run verify:public`) prove them.
const NO_PS = (() => {
  try {
    execFileSync("ps", ["-o", "pgid=,stat=,lstart=", "-p", String(process.pid)], { stdio: "ignore" });
    return false;
  } catch {
    return "this machine has no `ps` that gives a start time (procps); the test machines' public server tests cover it";
  }
})();

const LINUX_STAT = "4242 (node (worker)) S 4200 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0";

test("Linux start identity comes from /proc stat, including command names with parentheses", async () => {
  const observed = await readProcessStart(4242, {
    platform: "linux",
    readFileFn: async (file) => {
      assert.equal(file, "/proc/4242/stat");
      return LINUX_STAT;
    }
  });
  assert.deepEqual(observed, {
    status: "exact",
    groupId: 4242,
    startTimeTicks: "987654",
    state: "S",
    threads: 1
  });
  const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
  assert.equal((await readProcessStart(4242, {
    platform: "linux",
    readFileFn: async () => { throw missing; }
  })).status, "absent");
  assert.equal((await readProcessStart(4242, {
    platform: "linux",
    readFileFn: async () => "garbage"
  })).status, "ambiguous");
  // A process in tracing stop reports lower-case "t"; it is still identified.
  const traced = await readProcessStart(4242, {
    platform: "linux",
    readFileFn: async () => LINUX_STAT.replace(") S ", ") t ")
  });
  assert.equal(traced.status, "exact");
  assert.equal(traced.state, "t");
});

// A process whose main thread called pthread_exit while another thread runs: Linux shows its leader as a zombie, with
// num_threads (field 20) 2. Its group was once read as having no live member, and a stop called it gone while it ran.
test("a zombie leader whose process still runs another thread is a live member of its group", async () => {
  const zombieLeader = LINUX_STAT.replace(") S ", ") Z ").replace(" 20 0 1 0 ", " 20 0 2 0 ");
  const table = (statText) => ({
    platform: "linux",
    readdirFn: async () => ["4242"],
    readFileFn: async (file) => {
      assert.equal(file, "/proc/4242/stat");
      return statText;
    }
  });
  assert.equal(await processGroupHasLiveMember(4242, table(zombieLeader)), true, "a zombie leader with another thread");
  assert.equal(await processGroupHasLiveMember(4242, table(zombieLeader.replace(" 20 0 2 0 ", " 20 0 1 0 "))), false,
    "a zombie on its last thread");
  const observed = await readProcessStart(4242, table(zombieLeader));
  assert.equal(observed.state, "Z");
  assert.equal(observed.threads, 2, "the start identity carries the threads the process still has");
});

test("macOS start identity comes from ps lstart as epoch seconds", async () => {
  const observed = await readProcessStart(4242, {
    platform: "darwin",
    async execFileFn(command, args, options) {
      assert.equal(command, "ps");
      assert.deepEqual(args, ["-o", "pgid=,stat=,lstart=", "-p", "4242"]);
      assert.equal(options.env.LC_ALL, "C");
      return { stdout: " 4242 Ss   Tue Oct 21 10:00:00 2026\n" };
    }
  });
  assert.equal(observed.status, "exact");
  assert.equal(observed.groupId, 4242);
  assert.equal(observed.state, "S");
  assert.equal(observed.startTimeTicks, String(Math.floor(Date.parse("Tue Oct 21 10:00:00 2026") / 1000)));

  const absent = Object.assign(new Error("exit 1"), { code: 1, stdout: "" });
  assert.equal((await readProcessStart(4242, {
    platform: "darwin",
    execFileFn: async () => { throw absent; }
  })).status, "absent");
  assert.equal((await readProcessStart(4242, {
    platform: "darwin",
    execFileFn: async () => { throw Object.assign(new Error("no ps"), { code: "ENOENT" }); }
  })).status, "ambiguous");
  assert.equal((await readProcessStart(4242, { platform: "win32" })).status, "ambiguous");
});

test("ps-based identity tracks this real process and its process group", { skip: NO_PS }, async () => {
  const observed = await readProcessStart(process.pid, { platform: "darwin" });
  assert.equal(observed.status, "exact");
  assert.match(observed.startTimeTicks, /^\d+$/u);
  assert.equal(await processGroupHasLiveMember(observed.groupId, { platform: "darwin" }), true);
  if (process.platform === "linux") {
    const linux = await readProcessStart(process.pid);
    const stat = await readFile(`/proc/${process.pid}/stat`, "utf8");
    assert.equal(linux.startTimeTicks, stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/u)[19]);
    assert.equal(linux.groupId, observed.groupId);
    assert.equal(await processGroupHasLiveMember(linux.groupId), true);
  }
});

test("a finished process group has no live member", { skip: NO_PS }, async () => {
  const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(await processGroupHasLiveMember(child.pid, { platform: "darwin" }), false);
  assert.equal((await readProcessStart(child.pid, { platform: "darwin" })).status, "absent");
  if (process.platform === "linux") {
    assert.equal(await processGroupHasLiveMember(child.pid), false);
    assert.equal((await readProcessStart(child.pid)).status, "absent");
  }
});

test("a process table that cannot be read whole never hides a group's live member", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux /proc and process groups are required.");
    return;
  }
  const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await new Promise((resolve, reject) => { live.once("spawn", resolve); live.once("error", reject); });
  t.after(() => {
    try {
      process.kill(-live.pid, "SIGKILL");
    } catch {
      // The group has already gone.
    }
  });
  const finished = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
  await new Promise((resolve) => finished.once("exit", resolve));
  // /proc lists a process being reaped mid-listing without an entry type. A listing asked for entry types then
  // lstat's that entry itself, and with the process gone the lstat's ENOENT rejects the whole listing.
  const racingReaddir = async (target, options) => {
    if (options?.withFileTypes) {
      await lstat(`/proc/${finished.pid}`);
    }
    return readdir(target, options);
  };
  assert.equal(await processGroupHasLiveMember(live.pid, { readdirFn: racingReaddir }), true);
  const tooManyFiles = async () => { throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }); };
  // A table that cannot be read proves nothing: the kernel's answer for the group decides, zombies included.
  assert.equal(await processGroupHasLiveMember(live.pid, { readdirFn: tooManyFiles }), true);
  assert.equal(await processGroupHasLiveMember(live.pid, { readFileFn: tooManyFiles }), true);
  assert.equal(await processGroupHasLiveMember(live.pid, { platform: "darwin", execFileFn: tooManyFiles }), true);
  assert.equal(await processGroupHasLiveMember(finished.pid, { readdirFn: tooManyFiles }), false);
  // A stat read for a process that has gone or that hidepid hides is still just left out.
  for (const code of ["ENOENT", "ESRCH", "EACCES", "EPERM"]) {
    const unreadable = async (file, encoding) => {
      if (file === `/proc/${process.pid}/stat`) {
        throw Object.assign(new Error(code), { code });
      }
      return readFile(file, encoding);
    };
    assert.equal(await processGroupHasLiveMember(live.pid, { readFileFn: unreadable }), true, code);
    assert.equal(await processGroupHasLiveMember(finished.pid, { readFileFn: unreadable }), false, code);
  }
});

test("identity tags name the reader that produced them", () => {
  assert.equal(processStartIdentityPlatform("linux"), "linux-proc");
  assert.equal(processStartIdentityPlatform("darwin"), "darwin-ps");
  assert.equal(processStartIdentityPlatform("win32"), "");
});
