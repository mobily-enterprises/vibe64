// One sweep of a session's plan-check copies at a time (F57): after an editor restart one session's 57 leftover copies
// were measured by six overlapping sweeps (its checks starting, the host's hourly sweep), 52 `du` in 20 s and a load of
// 26. A second caller joins the session's running sweep; another session's sweep runs beside it; a failed sweep never
// keeps the next one from running.
import assert from "node:assert/strict";
import fsPromises, { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { sweepPlanCheckCopies } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";

const run = promisify(execFile);
const exists = (folder) => stat(folder).then(() => true, () => false);

/** A session whose source holds two leftover plan-check copies (one with its `-connected` folder). */
async function sessionWithLeftovers(t, name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `v64-sweep-once-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Where Vibe64 makes a session's source, which is all it ever sweeps beside.
  const source = path.join(root, "sessions", "active", name, "source");
  await mkdir(source, { recursive: true });
  const git = (...args) => run("git", args, { cwd: source });
  await git("init", "--quiet");
  await writeFile(path.join(source, "form.js"), "export const form = {};\n");
  await git("add", "form.js");
  await git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "start");
  const checkCopies = path.join(path.dirname(source), "check-copies");
  const leftovers = [path.join(checkCopies, "plan-check-0badc0de"), path.join(checkCopies, "plan-check-1badc0de")];
  for (const folder of leftovers) await git("worktree", "add", "--quiet", "--detach", folder, "HEAD");
  const connected = `${leftovers[0]}-connected`;
  await mkdir(path.join(connected, "lib"), { recursive: true });
  await writeFile(path.join(connected, "lib", "lib.js"), "export const lib = {};\n");
  const metadata = { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" };
  return { session: { sessionId: name, projectSessionSourceRoot: root, metadata }, leftovers: [...leftovers, connected] };
}

/**
 * A `du` first on PATH that writes the folder it measures to a log, then waits for the gate before the real `du`
 * measures it, so a test sees which measures run at once. `measured()` is the log's folders.
 */
async function gatedDu(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "v64-sweep-once-du-"));
  const log = path.join(folder, "measured.log");
  const gate = path.join(folder, "open");
  const real = (await run("sh", ["-c", "command -v du"])).stdout.trim();
  await mkdir(path.join(folder, "bin"));
  const du = path.join(folder, "bin", "du");
  // Bounded: a gate never opened lets du go after 20 s rather than hang the test.
  await writeFile(du, [
    "#!/bin/sh",
    `for last; do :; done; printf '%s\\n' "$last" >> '${log}'`,
    "waited=0",
    `while [ ! -e '${gate}' ] && [ "$waited" -lt 1000 ]; do sleep 0.02; waited=$((waited + 1)); done`,
    `exec '${real}' "$@"`
  ].join("\n") + "\n");
  await chmod(du, 0o755);
  const path0 = process.env.PATH;
  process.env.PATH = `${path.join(folder, "bin")}${path.delimiter}${path0}`;
  t.after(async () => {
    process.env.PATH = path0;
    await rm(folder, { recursive: true, force: true });
  });
  const measured = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return {
    measured,
    open: () => writeFile(gate, ""),
    async until(done) {
      for (let at = 0; at < 1000; at++) {
        if (done(await measured())) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`du never measured as expected: ${JSON.stringify(await measured())}`);
    }
  };
}

const countsOf = (folders) => folders.reduce((counts, folder) => ({ ...counts, [folder]: (counts[folder] || 0) + 1 }), {});

test("two sweeps of one session at once measure and remove each copy once: the second joins the first", async (t) => {
  const du = await gatedDu(t);
  const { session, leftovers } = await sessionWithLeftovers(t, "one");
  const first = sweepPlanCheckCopies(session);
  // The first sweep is measuring its first copy, and has removed nothing yet.
  await du.until((measured) => measured.length === 1);
  const second = sweepPlanCheckCopies(session);
  // The second has either joined the first (the same answer) or reached a measure of its own.
  if (second !== first) await du.until((measured) => measured.length === 2);
  await du.open();
  const [one, two] = await Promise.all([first, second]);
  assert.deepEqual(countsOf(await du.measured()), Object.fromEntries(leftovers.map((folder) => [folder, 1])),
    "each copy is measured once");
  assert.deepEqual(one.errors, []);
  assert.deepEqual(one.removed.map((entry) => entry.path).sort(), [...leftovers].sort());
  for (const entry of one.removed) assert.ok(entry.bytes > 0, `${entry.path} says what it freed`);
  assert.deepEqual(two, one, "the second caller gets the sweep's answer, each copy removed once");
  for (const folder of leftovers) assert.equal(await exists(folder), false, `${folder} is removed`);
});

test("sweeps of two sessions run at once", async (t) => {
  const du = await gatedDu(t);
  const a = await sessionWithLeftovers(t, "a");
  const b = await sessionWithLeftovers(t, "b");
  const sweeps = [sweepPlanCheckCopies(a.session), sweepPlanCheckCopies(b.session)];
  // Both measure before either may finish: neither waits for the other.
  await du.until((measured) => measured.includes(a.leftovers[0]) && measured.includes(b.leftovers[0]));
  await du.open();
  const [sweptA, sweptB] = await Promise.all(sweeps);
  assert.deepEqual(sweptA.removed.map((entry) => entry.path).sort(), [...a.leftovers].sort());
  assert.deepEqual(sweptB.removed.map((entry) => entry.path).sort(), [...b.leftovers].sort());
});

test("a sweep that fails leaves the next sweep of the session to run", async (t) => {
  const { session, leftovers } = await sessionWithLeftovers(t, "fails");
  const checkCopies = path.dirname(leftovers[0]);
  const original = fsPromises.readdir;
  fsPromises.readdir = (target, ...rest) => {
    if (String(target) === checkCopies) throw new Error("the disk is gone");
    return original(target, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(sweepPlanCheckCopies(session), /the disk is gone/u);
  } finally {
    fsPromises.readdir = original;
    syncBuiltinESMExports();
  }
  const swept = await sweepPlanCheckCopies(session);
  assert.deepEqual(swept.errors, []);
  assert.deepEqual(swept.removed.map((entry) => entry.path).sort(), [...leftovers].sort());
});
