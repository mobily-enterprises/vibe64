import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  __testables,
  clearProjectRuntimeOpenState,
  publicProjectRuntimeOpenState,
  readProjectRuntimeOpenState,
  writeProjectRuntimeOpenState
} from "@local/vibe64-core/server/projectRuntimeOpenState";
import {
  projectRuntimeRoot,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";

const { projectRuntimeOpenStatePath } = __testables;

test("project runtime open state lives under the explicit runtime root", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtimeRoot = projectRuntimeRoot(targetRoot);
    const expectedPath = path.join(runtimeRoot, "runtime", "open.json");

    assert.equal(projectRuntimeOpenStatePath(runtimeRoot), expectedPath);
    assert.equal((await readProjectRuntimeOpenState({
      projectRuntimeRoot: runtimeRoot
    })).open, false);

    const written = await writeProjectRuntimeOpenState({
      projectRuntimeRoot: runtimeRoot,
      projectSlug: "alpha",
      reason: "project-open"
    });

    assert.equal(written.open, true);
    assert.equal(written.projectSlug, "alpha");
    assert.equal(JSON.parse(await readFile(expectedPath, "utf8")).open, true);
    assert.equal((await readProjectRuntimeOpenState({
      projectRuntimeRoot: runtimeRoot
    })).open, true);

    const cleared = await clearProjectRuntimeOpenState({
      projectRuntimeRoot: runtimeRoot
    });

    assert.equal(cleared.open, false);
    assert.equal(Object.hasOwn(cleared, "filePath"), false);
    await assert.rejects(access(expectedPath), {
      code: "ENOENT"
    });
  });
});

function closedStatePath(runtimeRoot) {
  return path.join(runtimeRoot, "runtime", "closed.json");
}

async function readPublicState(runtimeRoot) {
  return publicProjectRuntimeOpenState(await readProjectRuntimeOpenState({
    projectRuntimeRoot: runtimeRoot
  }));
}

test("a closed project remembers why it closed until it opens again", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtimeRoot = projectRuntimeRoot(targetRoot);
    await writeProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot, projectSlug: "alpha" });

    const cleared = await clearProjectRuntimeOpenState({
      projectRuntimeRoot: runtimeRoot,
      reason: "idle-timeout"
    });

    assert.equal(cleared.open, false);
    assert.equal(cleared.closeReason, "idle-timeout");
    assert.ok(Date.parse(cleared.closedAt));
    const listed = await readPublicState(runtimeRoot);
    assert.deepEqual(listed, { open: false, closeReason: "idle-timeout", closedAt: cleared.closedAt });
    assert.equal(JSON.parse(await readFile(closedStatePath(runtimeRoot), "utf8")).reason, "idle-timeout");

    const opened = await writeProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot, projectSlug: "alpha" });

    assert.equal(opened.open, true);
    assert.equal(Object.hasOwn(opened, "closeReason"), false);
    assert.equal(Object.hasOwn(await readPublicState(runtimeRoot), "closeReason"), false);
    await assert.rejects(access(closedStatePath(runtimeRoot)), { code: "ENOENT" });
  });
});

test("a later close of an already closed project keeps the recorded reason", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtimeRoot = projectRuntimeRoot(targetRoot);
    await writeProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot });
    await clearProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot, reason: "idle-timeout" });

    const markerMissing = await clearProjectRuntimeOpenState({
      keepRecordedReason: true,
      projectRuntimeRoot: runtimeRoot,
      reason: "project-runtime-marker-missing"
    });

    assert.equal(markerMissing.closeReason, "idle-timeout");
    assert.equal((await readPublicState(runtimeRoot)).closeReason, "idle-timeout");

    await clearProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot, reason: "user-close-project" });

    assert.equal((await readPublicState(runtimeRoot)).closeReason, "user-close-project");
  });
});

test("a closed project with no readable close record has no close reason", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtimeRoot = projectRuntimeRoot(targetRoot);
    assert.deepEqual(await readPublicState(runtimeRoot), { open: false, closeReason: "" });

    const warn = t.mock.method(console, "warn", () => {});
    await mkdir(path.dirname(closedStatePath(runtimeRoot)), { recursive: true });
    await writeFile(closedStatePath(runtimeRoot), "{ not json");

    assert.deepEqual(await readPublicState(runtimeRoot), { open: false, closeReason: "" });
    assert.equal(warn.mock.callCount(), 1);

    const opened = await writeProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot });
    assert.equal(opened.open, true);
  });
});
