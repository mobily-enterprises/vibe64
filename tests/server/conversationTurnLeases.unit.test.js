import assert from "node:assert/strict";
import test from "node:test";
import { combinedMissingTurnLeaseMethods } from "@local/vibe64-core/server/conversationTurnLeases";

test("combinedMissingTurnLeaseMethods is the frozen, deduplicated union of what the owners report", () => {
  const combined = combinedMissingTurnLeaseMethods([
    { missingTurnLeaseMethods: ["readTurnLease", "writeTurnLease"] },
    { missingTurnLeaseMethods: ["writeTurnLease"] },
    { missingTurnLeaseMethods: [] }
  ]);
  assert.deepEqual(combined, ["readTurnLease", "writeTurnLease"]);
  assert.equal(Object.isFrozen(combined), true);
  assert.deepEqual(combinedMissingTurnLeaseMethods([{ missingTurnLeaseMethods: [] }, { missingTurnLeaseMethods: [] }]), []);
});

test("combinedMissingTurnLeaseMethods leaves the whole unknown when one owner does not say", () => {
  assert.equal(combinedMissingTurnLeaseMethods([
    { missingTurnLeaseMethods: ["readTurnLease"] },
    {}
  ]), undefined);
  assert.equal(combinedMissingTurnLeaseMethods([{ missingTurnLeaseMethods: "readTurnLease" }]), undefined);
});
