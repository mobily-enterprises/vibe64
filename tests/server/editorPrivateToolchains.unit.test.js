import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { privateStatePath } from "../../packages/vibe64-core/src/server/privateStores.js";
import { projectCommandRequest } from "../../packages/vibe64-packaging/src/server/projectCommands.js";
import {
  editorPrivateStateLines,
  editorPrivateStateRoot,
  editorPrivateStateUnitLines,
  PUBLISHING_TOOLCHAINS_FOLDER
} from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";

// The unit lines that keep the daemon's private state from a unit (editorPrivateState.js): a job sees the publishing
// toolchains alone of it, read-only. The real host proof of the same lines is tests/server/sessionEscapesHost.unit.test.js.

/** A daemon of this test's own: its home a private folder of this process's account. */
function daemon(t) {
  const parent = mkdtempSync(path.join(os.tmpdir(), "editor-private-toolchains-"));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const home = path.join(parent, "home");
  mkdirSync(home, { mode: 0o700 });
  const own = (relative, file = false) => {
    const target = path.join(home, relative);
    mkdirSync(file ? path.dirname(target) : target, { recursive: true, mode: 0o700 });
    if (file) writeFileSync(target, "");
    return target;
  };
  return { home, own, owner: { home, uid: process.getuid(), username: `${DAEMON_USERNAME_PREFIX}toolchains` } };
}

test("a job unit sees the publishing toolchains alone of the private state, read-only, and no other unit sees them", (t) => {
  const { home, own, owner } = daemon(t);
  const pinsAndHide = editorPrivateStateLines(owner);
  const lines = (unit) => editorPrivateStateUnitLines(owner, unit);
  own(".local/state/vibe64/editor-private");
  // Before the editor installs any, every unit hides the private state whole.
  assert.deepEqual(lines({ job: true }), pinsAndHide);
  const toolchains = own(`.local/state/vibe64/editor-private/${PUBLISHING_TOOLCHAINS_FOLDER}`);
  assert.deepEqual(lines({ job: true }), [
    ...pinsAndHide.slice(0, -1),
    `TemporaryFileSystem=${editorPrivateStateRoot(owner)}:ro`,
    `BindReadOnlyPaths=${toolchains}`
  ]);
  assert.deepEqual(lines({}), pinsAndHide);
  // A link at the toolchains' name starts no job.
  rmSync(toolchains, { recursive: true });
  symlinkSync(home, toolchains);
  assert.throws(() => lines({ job: true }), /refused the publishing toolchains/u);
  // The folder is the one the publishing service installs them in by default, and a Stage 1 build runs as a job.
  assert.equal(privateStatePath(path.join(home, ".local", "state", "vibe64"), "publishing-toolchains"), toolchains);
  assert.equal(projectCommandRequest({ command: "gradle", cwd: "/build", env: { HOME: "/build-home" }, operationId: "publish-build" })
    .execution.kind, "job");
});
