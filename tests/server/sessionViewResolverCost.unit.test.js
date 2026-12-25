import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createSessionViewResolver } from "../../packages/vibe64-terminals/src/server/sessionViewResolver.js";
import { IO_COUNTED, processIo } from "./processIo.js";

// The editor answers which sessions a unit of a session sees at every execution it starts there (sessionViewResolver.js).
// What each answer reads follows the person's own sessions and the sessions made since the last answer, never every
// catalog project's open sessions: a session's maker (created_by, its trusted record) is written once, when the session
// is made, so the resolver reads it once, while the listing of open sessions is read afresh at each answer.

/** A workspace of `projects` catalog projects with `sessions` open sessions each, all of one person but s0 of p0. */
async function workspace(t, { projects, sessions }) {
  const managedRoot = await mkdtemp(path.join(os.tmpdir(), "session-view-resolver-cost-"));
  t.after(() => rm(managedRoot, { force: true, recursive: true }));
  const projectsRoot = path.join(managedRoot, "ws", "projects");
  const systemRoot = path.join(managedRoot, "state");
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(managedRoot, "helpers"), VIBE64_WORKSPACE_OWNER: "olivia" };
  const session = async (project, id, createdBy) => {
    await mkdir(path.join(projectsRoot, project, "sessions", "active", id, "source"), { recursive: true });
    await mkdir(path.join(systemRoot, "projects", project, "sessions", "active", id, "metadata"), { recursive: true });
    const records = path.join(systemRoot, "editor-private", "projects", project, "sessions", id);
    await mkdir(records, { recursive: true });
    await writeFile(path.join(records, "created_by"), `${createdBy}\n`);
  };
  for (let project = 0; project < projects; project += 1) {
    await Promise.all(Array.from({ length: sessions }, (_, index) =>
      session(`p${project}`, `s${index}`, project === 0 && index === 0 ? "alice" : "bob")));
  }
  return { projectsRoot, resolve: createSessionViewResolver({ env, systemRoot, projectsRoot }), session, systemRoot };
}

/** The read calls one answer makes (syscr), once the resolver has answered before. */
async function warmReads(resolve, asked) {
  await resolve(asked);
  const before = processIo().syscr;
  const view = await resolve(asked);
  return { reads: processIo().syscr - before, view };
}

test("an answer reads no more at 20 projects of 50 open sessions than at 2 of 2, and still sees a session made since", IO_COUNTED, async (t) => {
  const asked = { projectSlug: "p0", sessionId: "s0" };
  const small = await workspace(t, { projects: 2, sessions: 2 });
  const large = await workspace(t, { projects: 20, sessions: 50 });
  const few = await warmReads(small.resolve, asked);
  const many = await warmReads(large.resolve, asked);
  assert.equal(many.view.sessions.length, 1, "alice's one session, and none of bob's 999");
  t.diagnostic(`read calls per answer: ${few.reads} at 4 open sessions, ${many.reads} at 1,000`);
  assert.ok(many.reads - few.reads < 20, `996 more open sessions added ${many.reads - few.reads} read calls to an answer`);

  // A session alice makes now is in her next answer's view, and a session that closes is in none.
  await large.session("p7", "s99", "alice");
  const after = await large.resolve(asked);
  assert.equal(after.sessions.length, 2);
  assert.equal(after.sessions[1].folder, path.join(large.projectsRoot, "p7", "sessions", "active", "s99"));
  await rm(path.join(large.systemRoot, "projects", "p7", "sessions", "active", "s99"), { recursive: true });
  assert.equal((await large.resolve(asked)).sessions.length, 1);
});
