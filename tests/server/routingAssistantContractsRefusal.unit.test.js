import assert from "node:assert/strict";
import test from "node:test";
import { modelRoutingTool } from "../../packages/vibe64-accounts/src/server/routingAssistantContracts.js";

const GENERIC = /^The AI setup could not be applied or read\./u;

for (const operation of ["read", "preview", "save"]) {
  test(`Colleague's ${operation} of the AI setup passes on the refusal's own words, bounded`, () => {
    const { transformResult } = modelRoutingTool(operation);
    const refused = transformResult({ ok: false, code: "vibe64_ai_not_manager", error: "Only whoever manages AI can change models." });
    assert.deepEqual([refused.ok, refused.code, refused.error], [false, "vibe64_ai_not_manager", "Only whoever manages AI can change models."]);
    assert.equal(transformResult({ ok: false, code: "x", error: "e".repeat(2_000) }).error.length, 512);
  });

  test(`Colleague's ${operation} of the AI setup keeps its generic words only when the refusal had none`, () => {
    const { transformResult } = modelRoutingTool(operation);
    assert.match(transformResult({ ok: false, code: "x" }).error, GENERIC);
    assert.match(transformResult({ ok: false, code: "x", error: "  " }).error, GENERIC);
  });
}
