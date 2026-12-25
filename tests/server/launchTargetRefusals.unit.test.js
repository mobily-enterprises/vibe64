import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createVibe64WebLaunchTargetTerminalSpec,
  reserveAvailableWebLaunchTargetPort
} from "../../packages/vibe64-terminals/src/server/launchTargetTerminal.js";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "../../packages/vibe64-core/src/server/sessionSourcePath.js";

// What Preview Run tells a person when a launch target cannot start: which target, and what to correct.

async function specFor(t, launch, launchTarget = { id: "dev", label: "Run app" }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-refusal-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionId = "session-launch-refusal";
  const worktree = path.join(root, "managed-source", "sessions", "active", sessionId, "source");
  await mkdir(worktree, { recursive: true });
  const spec = await createVibe64WebLaunchTargetTerminalSpec({
    launchTarget,
    resolveLaunch: async () => launch,
    session: {
      completedSteps: ["source_created"],
      metadata: {
        source_kind: "session_clone",
        source_path: worktree,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      sessionId,
      sessionRoot: path.join(root, "state", "sessions", "active", sessionId),
      targetRoot: worktree
    },
    targetRoot: worktree
  });
  t.after(() => spec.releasePortReservation?.());
  return spec;
}

test("a launch target without a valid readiness predicate is refused by name, with the shape that is accepted", async (t) => {
  const spec = await specFor(t, { command: "npm run dev" });
  assert.equal(spec.ok, false);
  assert.equal(
    spec.message,
    "Launch target \"Run app\" must declare one valid HTTP readiness predicate: kind http, method GET, " +
      "a path that starts with / and a status from 200 to 399."
  );
});

test("a launch target without a command, or with a workdir outside the session, is refused by name", async (t) => {
  const noCommand = await specFor(t, { waitForReadiness: false }, { id: "dev" });
  assert.deepEqual(
    [noCommand.ok, noCommand.message],
    [false, "Launch target \"dev\" has no launch command configured. Add its command, then run it again."]
  );

  const outside = await specFor(t, { command: "npm run dev", waitForReadiness: false, workdir: "/outside-the-session" });
  assert.deepEqual(
    [outside.ok, outside.message],
    [false, "Launch target \"Run app\": the launch command workdir is outside the session source. Set it to a folder inside the session."]
  );
});

test("a Preview with no free local port is a 409 refusal in plain words, not a bare Error with the host's port ranges", async () => {
  await assert.rejects(reserveAvailableWebLaunchTargetPort(65535, {}, 2), {
    code: "vibe64_preview_port_unavailable",
    message: "The Preview could not find a free local port to run on. Stop another running Preview or app, then run it again.",
    statusCode: 409
  });
});
