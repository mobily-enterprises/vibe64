import assert from "node:assert/strict";
import test from "node:test";

import { createCodexAssistantCatalog } from "../../packages/vibe64-terminals/src/server/codexAssistantCatalog.js";

// What a person reads when Codex's model list cannot be loaded: a refusal keeps its non-retryable mark, and a slow
// list says so in their words.
function catalog({ toolHome = { ok: true, toolHomeSource: "/unit/home" }, readModelCatalog } = {}) {
  return createCodexAssistantCatalog({
    accountPreparation: { codexToolHomeResult: async () => toolHome },
    runtimeHost: { codexAppServerRuntimeOptions: (options) => options },
    sessionRuntimeHost: {},
    conversationPreparation: {},
    helperPreparation: { restoration() {} },
    providerOwner: { readModelCatalog: readModelCatalog || (async ({ prepareProviderOptions }) => prepareProviderOptions()), readPlanUsage: async () => ({}) },
    runOwner: { runtimeLifecycle: { resources: () => ({}) } },
    providerFactory: () => ({})
  });
}

test("a model list asked for before Codex is connected is refused as one no retry repairs, keeping the refusal's words", async () => {
  const toolHome = { ok: false, error: "Connect Codex to choose a model.", retryable: false };
  await assert.rejects(catalog({ toolHome }).modelCatalog(), (error) => {
    assert.equal(error.message, "Connect Codex to choose a model.");
    assert.equal(error.retryable, false);
    assert.equal(error.status, 409);
    assert.equal(error.code, "vibe64_codex_account_unavailable");
    return true;
  });
});

test("a model list that takes too long says Codex was slow and that trying again helps", async () => {
  const slow = catalog({ readModelCatalog: () => new Promise(() => {}) });
  await assert.rejects(slow.modelCatalog({ timeoutMs: 5 }), (error) => {
    assert.equal(error.message, "Codex took too long to list its models. Try again in a moment.");
    assert.equal(error.code, "vibe64_codex_model_catalog_timeout");
    assert.equal(error.retryable, true);
    assert.equal(error.details.timeoutMs, 5);
    return true;
  });
});
