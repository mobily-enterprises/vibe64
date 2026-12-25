import assert from "node:assert/strict";
import test from "node:test";

import { projectSessionKey, runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createOutputTargetLaunchCoordination } from "../../packages/vibe64-terminals/src/server/outputTargetLaunchCoordination.js";
import { createOutputTargetTerminalState } from "../../packages/vibe64-terminals/src/server/outputTargetTerminalState.js";
import { createOutputTargetTerminalController } from "../../packages/vibe64-terminals/src/server/outputTargetTerminal.js";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

// 24 Dec 2026 (security pass, G24): one editor serves every project, and a session's id (its start time) is unique only
// within its project. Editor-wide maps kept by session id alone let one project's session wait for, interrupt or lose
// the state of another project's session of the same id. Each test acts in project-a's session and expects project-b's
// session of the same id to be left alone.
const SAME_ID = "2026-12-24_10-00-00";
const inA = (operation) => runWithProjectRequestContext({ slug: "project-a" }, operation);
const inB = (operation) => runWithProjectRequestContext({ slug: "project-b" }, operation);

test("a project session's key names its project: the one given, else the request's", async () => {
  assert.notEqual(await inA(() => projectSessionKey(SAME_ID)), await inB(() => projectSessionKey(SAME_ID)));
  assert.equal(await inB(() => projectSessionKey(SAME_ID, "project-a")), await inA(() => projectSessionKey(SAME_ID)));
  assert.equal(projectSessionKey(SAME_ID), `global\0${SAME_ID}`);
});

test("a Stop or start in one project's session never interrupts or holds up another project's session of the same id", async () => {
  const coordination = createOutputTargetLaunchCoordination({ state: {} });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const startInA = inA(() => coordination.withStartLock(SAME_ID, () => held));
  await inA(() => coordination.interruptLaunches(SAME_ID, "stopped"));

  assert.equal(await inA(() => coordination.launchStartBusy(SAME_ID)), true);
  assert.equal(await inB(() => coordination.launchStartBusy(SAME_ID)), false, "project-b's session has no start in its lock");
  assert.equal(await inB(() => coordination.launchInterruptions(SAME_ID)), 0, "project-a's Stop is not project-b's");
  assert.equal(await inB(() => coordination.launchInterruptedSince(SAME_ID, 0)), null);
  assert.equal((await inA(() => coordination.launchInterruptedSince(SAME_ID, 0)))?.code, "vibe64_preview_stopped");
  const ranInB = await inB(() => coordination.withLaunchStartLock(SAME_ID, async () => "ran"));
  assert.equal(ranInB, "ran", "project-b's start never queues behind project-a's lock");
  release();
  await startInA;
});

test("a browser test run of one project's session is never another project's session's of the same id", async () => {
  const state = createOutputTargetTerminalState({ env: {}, logger: console });
  const testRun = { targetId: "test-app" };
  await inA(() => state.previewTestRuns.set(SAME_ID, testRun));

  assert.equal(await inA(() => state.previewTestRuns.get(SAME_ID)), testRun);
  assert.equal(await inB(() => state.previewTestRuns.has(SAME_ID)), false, "project-b's Preview status never shows project-a's run");
  assert.equal(await inB(() => state.previewTestRuns.delete(SAME_ID)), false);
  assert.equal(await inA(() => state.previewTestRuns.has(SAME_ID)), true, "project-b's close leaves project-a's run");
  assert.deepEqual([...state.previewTestRuns.values()], [testRun]);
});

test("a Preview start the page names in one project's session is never joined or listed by another project's session of the same id",
  async (t) => {
    const preparation = Promise.withResolvers();
    let preparations = 0;
    const metadata = {};
    const store = {
      async mutateSession(_id, update) { return update(); },
      async readMetadataValue(_id, key) { return metadata[key] || ""; },
      async writeMetadataValue(_id, key, value) { metadata[key] = value; }
    };
    const controller = createOutputTargetTerminalController({
      env: process.env,
      ensureProjectServices: async () => {},
      openProjectForStart: async () => ({ ok: true }),
      async ensureWorkspacePrepared() {
        preparations += 1;
        return { completion: preparation.promise };
      },
      project: {
        currentProjectSlug: () => "",
        async createRuntime() {
          return {
            store,
            async getSession() { return { sessionId: SAME_ID, metadata }; },
            getSessionWithoutSource(id) { return this.getSession(id); }
          };
        },
        createRuntimeWithoutSource(options) { return this.createRuntime(options); }
      },
      publishSessionChanged: async () => null,
      runCommand: async () => ({ ok: false, error: "This test never launches a Preview." }),
      sessionAdmissionFailure: () => null,
      stopPreviewBrowsers: async () => ({ ok: true })
    });
    t.after(async () => {
      preparation.resolve({ status: "succeeded" });
      await controller.close();
    });
    const startId = "start_tab_same";
    const answerA = await inA(() => controller.startTerminal(SAME_ID, { outputTargetId: "app", startId }));
    assert.equal(answerA.starting, true, JSON.stringify(answerA));
    assert.equal((await inA(() => controller.launchStarts(SAME_ID))).length, 1);
    assert.deepEqual(await inB(() => controller.launchStarts(SAME_ID)), [], "project-b's outputs read never lists project-a's start");
    const answerB = await inB(() => controller.startTerminal(SAME_ID, { outputTargetId: "app", startId }));
    assert.equal(answerB.starting, true, JSON.stringify(answerB));
    assert.equal(preparations, 2, "project-b's start is its own, never a join of project-a's");
  });
