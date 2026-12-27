import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";
import { ACTION_START_SESSION_PULL_REQUEST, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createSessionPullRequests } from "../../packages/vibe64-sessions/src/server/sessionPullRequests.js";

// The held answer window is shortened to HELD_MS, so the test never sleeps the editor's real two seconds; a request
// still waiting ANSWER_MS after it arrived waited for the work, never for the window.
const HELD_MS = 20;
const ANSWER_MS = 1_000;

async function within(promise, ms, message) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One session whose pull request is created once the test lets it finish, served by the sessions service, or by
 * the pull requests alone with a shortened held answer window (`answerMs`).
 * @param {{ answerMs?: number }} [options]
 */
function creatingWorld({ answerMs } = {}) {
  const session = { agentRuns: [], sessionId: "session-1", status: "active", metadata: {} };
  const runtime = {
    async getSessionWithoutSource() { return session; },
    async getSessionChange() { return session; },
    store: {}
  };
  const finish = Promise.withResolvers();
  const state = { creations: 0, inputs: [] };
  const project = {
    async readCurrentProject() { return { slug: "test-project" }; },
    async createRuntime() { return runtime; },
    createRuntimeWithoutSource() { return runtime; }
  };
  const terminals = {
    async createSessionPullRequest(_sessionId, input) {
      state.creations += 1;
      state.inputs.push(input);
      await input.onRepositoryWriteAcquired?.();
      await finish.promise;
      return { ok: true, pullRequest: { number: 12, title: input.title } };
    }
  };
  const service = answerMs === undefined
    ? createSessionsService({ project, terminals })
    : createSessionPullRequests({
      // No pass run open: Save's refusal of unproven findings has nothing to refuse (service.js passes the real one).
      answerMs, logger: silentLogger, passUnproven: async () => null, project, publishSessionChanged: async () => null, terminals
    });
  return { finish: () => finish.resolve(), service, state };
}

const CREATE = Object.freeze({
  destinationReview: { sessionId: "session-1", mode: "github", repository: "example/project", branch: "main" },
  requestId: "11111111-1111-4111-8111-111111111111",
  title: "A requested change",
  vibe64User: { username: "owner", role: "owner" }
});

test("a pull request the dialog names answers within its held window while it is created, and its repeat joins it, then reads its outcome",
  async () => {
    const world = creatingWorld({ answerMs: HELD_MS });
    const first = await within(world.service.startSessionPullRequest("session-1", CREATE), ANSWER_MS,
      "Create pull request waited for its Save and GitHub");
    assert.deepEqual(first, { ok: true, creating: true, requestId: CREATE.requestId, waitingFor: "creating" });
    const repeated = await within(world.service.startSessionPullRequest("session-1", { ...CREATE, repeat: true }), ANSWER_MS,
      "The repeat waited for the creation");
    assert.equal(repeated.creating, true, JSON.stringify(repeated));
    assert.equal(world.state.creations, 1, "a repeat never creates a second time");
    world.finish();
    const created = await within(world.service.startSessionPullRequest("session-1", { ...CREATE, repeat: true }), ANSWER_MS,
      "The repeat after the creation ended waited");
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.pullRequest.number, 12);
    assert.equal(world.state.creations, 1);
    assert.equal(world.state.inputs[0].title, CREATE.title);
    assert.equal(world.state.inputs[0].vibe64User.username, "owner");
  });

test("a pull request created within two seconds answers with its result, as before", async () => {
  const world = creatingWorld();
  world.finish();
  const created = await world.service.startSessionPullRequest("session-1", {
    ...CREATE,
    requestId: "22222222-2222-4222-8222-222222222222"
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.pullRequest.number, 12);
});

// GitHub mutations are never retried automatically: a repeat the editor no longer holds (it restarted, or the first
// request never arrived) creates nothing, and the dialog says to check the session's pull request.
test("a repeat this editor does not hold creates nothing and says to check the session's pull request", async () => {
  const world = creatingWorld();
  world.finish();
  const repeated = await world.service.startSessionPullRequest("session-1", {
    ...CREATE,
    repeat: true,
    requestId: "33333333-3333-4333-8333-333333333333"
  });
  assert.equal(repeated.ok, false, JSON.stringify(repeated));
  assert.equal(repeated.code, "vibe64_session_pull_request_not_followed");
  assert.match(repeated.error, /Check the session's pull request/u);
  assert.doesNotMatch(repeated.error, /\d{3}/u);
  assert.equal(world.state.creations, 0);
});

test("the dialog's create is its own action, which the assistant's tools do not offer", () => {
  const start = createSessionActions({ sessions: {} }).find(action => action.id === ACTION_START_SESSION_PULL_REQUEST);
  assert.ok(start, ACTION_START_SESSION_PULL_REQUEST);
  assert.equal(start.extensions.assistant.exclude, true);
});
