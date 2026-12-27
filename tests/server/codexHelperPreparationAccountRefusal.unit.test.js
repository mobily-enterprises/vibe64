import assert from "node:assert/strict";
import test from "node:test";
import { createCodexHelperPreparation } from "../../packages/vibe64-terminals/src/server/codexHelperPreparation.js";

const REFUSAL = "Codex account storage is not available. Connect Codex to continue.";

// Like JSKIT's helper ownership error: `retryable` comes from the details, true unless they say false.
function ownershipError(message, details = {}) {
  return Object.assign(new Error(message), { details, retryable: details.retryable !== false });
}

function helperPreparation(toolHome) {
  return createCodexHelperPreparation({
    runtimeHost: { codexAppServerProviderKey() {}, codexAppServerProviderKeyFields() {} },
    sessionRuntimeHost: {
      createRuntimeForSession: async () => assert.fail("the runtime is supplied"),
      codexAppServerHelperRuntimeOptionsForSession: async () => assert.fail("a refused account prepares no runtime")
    },
    accountPreparation: { codexToolHomeResult: async () => toolHome },
    providerHost: {},
    runOwner: {
      runtimeLifecycle: { assertOpen() {}, resources() {} },
      helperThreads: { ownershipError }
    }
  });
}

const runtime = { stateRoot: "/project/runtime", getSessionWithoutSource: async () => assert.fail("the session is supplied") };
const session = { sessionId: "session-1", metadata: {} };

test("a helper cleanup or inventory refused because Codex is not connected keeps the refusal's words and that no retry repairs it", async () => {
  const preparation = helperPreparation({ ok: false, error: REFUSAL, retryable: false });
  const { context } = await preparation.restoration({ runtime, session });
  const record = { sessionId: "session-1", threadId: "thread-1", projectRuntimeRoot: "/project/runtime", projectContextRoot: "", workdir: "" };
  const restore = await context.prepareRecord(record, null);
  const inventory = preparation.inventory({ runtime, session });
  for (const [name, preparing] of [["restore", restore.prepareProvider()], ["inventory", inventory.prepareProvider()]]) {
    await assert.rejects(preparing, (error) => {
      assert.equal(error.message, REFUSAL, name);
      assert.equal(error.details.retryable, false, `${name} says no retry repairs it`);
      assert.equal(error.retryable, false, name);
      assert.equal(error.details.sessionId, "session-1", name);
      return true;
    });
  }
});

test("a helper account failure that does not say it is permanent stays retryable", async () => {
  const preparation = helperPreparation({ ok: false, error: "Codex is busy." });
  await assert.rejects(preparation.inventory({ runtime, session }).prepareProvider(), (error) => {
    assert.equal(error.retryable, true);
    assert.equal(error.details.retryable, true);
    return true;
  });
});

// A whole-project restoration prepares each persisted helper record: the records of one session read that session once
// in the restoration, however many records it holds, not once per record.
test("a helper restoration reads each session once, however many helper records it holds", async () => {
  async function sessionReads(recordsPerSession) {
    let reads = 0;
    const counted = {
      stateRoot: "/project/runtime",
      getSessionWithoutSource: async (sessionId) => {
        reads += 1;
        return { sessionId, metadata: {} };
      }
    };
    const { context } = await helperPreparation({ ok: true }).restoration({ runtime: counted });
    for (const sessionId of ["session-1", "session-2"]) {
      for (let index = 0; index < recordsPerSession; index += 1) {
        const record = { sessionId, threadId: `thread-${index}`, projectRuntimeRoot: "/project/runtime", projectContextRoot: "", workdir: "" };
        assert.equal((await context.prepareRecord(record, null)).ledger, null);
      }
    }
    return reads;
  }
  assert.deepEqual({ few: await sessionReads(2), many: await sessionReads(40) }, { few: 2, many: 2 });
});
