import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import requestsNeverWait from "../../packages/vibe64-core/src/server/stateUpgrades/20261211-requests-never-wait.js";
import { assistantRoutingRequestForMessage } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { __testables, upgradeRequestsNeverWait } from "../../packages/vibe64-terminals/src/server/requestsNeverWaitUpgrade.js";

// 20261211-requests-never-wait: a chat's request never waits (a plan waits in its own record). Every saved request a
// release before it left waiting for the person's Continue ends, complete, with everything else it saved.

const { endedRequest, requestsNeverWaitChanges } = __testables;

const request = (fields) => JSON.stringify({ schemaVersion: 8, messageId: "m1", status: "waiting", delivery: "accepted", mode: "senior",
  stage: "implementation", workflow: true, reviewsPlan: false, input: { message: "Add validation." }, ...fields });

test("a waiting request ends, complete, keeping why it stopped, its question and its uncertain delivery; any other is left as saved", () => {
  const stopped = JSON.parse(endedRequest(request({ stopped: true, error: "Paused at your request.", resumeAt: "2026-12-10T10:00:00.000Z" })));
  assert.deepEqual(stopped, { ...JSON.parse(request({ stopped: true, error: "Paused at your request.", resumeAt: "2026-12-10T10:00:00.000Z" })),
    status: "complete" });
  assert.deepEqual([JSON.parse(endedRequest(request({ awaitingAnswer: true }))).status, JSON.parse(endedRequest(request({ awaitingAnswer: true }))).awaitingAnswer],
    ["complete", true]);
  const uncertain = JSON.parse(endedRequest(request({ delivery: "uncertain", attemptedMessageId: "f1", followup: { messageId: "f1", message: "Go on." } })));
  assert.deepEqual([uncertain.status, uncertain.delivery, uncertain.followup.messageId], ["complete", "uncertain", "f1"], "Check delivery still finds it");
  for (const status of ["working", "complete"]) {
    const saved = request({ status });
    assert.equal(endedRequest(saved), saved, `a ${status} request is left byte for byte`);
  }
  assert.equal(endedRequest(""), "");
  assert.throws(() => endedRequest(request({ schemaVersion: 7 })), /Finish earlier routing upgrades first/u);
  assert.throws(() => endedRequest("{"), /unreadable/u);
  assert.throws(() => endedRequest("[]"), /must be an object/u);
});

test("Main chat's and each temporary chat's request change; a chat without one, and other values, are untouched", () => {
  const changes = requestsNeverWaitChanges({
    metadata: { assistant_routing_request: request({}), assistant_routing: "{\"mode\":\"auto\"}" },
    conversations: [
      { conversationId: "helper", routingMetadata: { assistant_routing_request: request({ messageId: "h1" }) } },
      { conversationId: "plain", title: "No routing" }
    ]
  });
  assert.equal(JSON.parse(changes.metadata.assistant_routing_request).status, "complete");
  assert.equal(Object.hasOwn(changes.metadata, "assistant_routing"), false, "only the request is a change");
  assert.equal(JSON.parse(changes.conversations[0].routingMetadata.assistant_routing_request).status, "complete");
  assert.deepEqual(changes.conversations[1], { conversationId: "plain", title: "No routing" });
  assert.deepEqual(requestsNeverWaitChanges({}), { metadata: {}, conversations: [] });
});

/** Every file under `root`, by its path from `root`, with its text. */
async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of await readdir(root, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(path.join(root, entry.name), name));
    else result[name] = await readFile(path.join(root, entry.name), "utf8");
  }
  return result;
}

test("the numbered upgrade refuses without its owner, checks without writing, ends real saved requests with a backup, and changes nothing on retry", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-requests-never-wait-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  await store.createSession({ sessionId: "main", runtimeKind: "genesis" });
  const waiting = request({ stopped: true, error: "The implementation turn interrupted." });
  await store.writeMetadataValue("main", "assistant_routing_request", waiting);
  await store.writeMetadataValue("main", "unrelated", "keep");
  await store.writeSessionConversation("main", "helper", { title: "Helper",
    routingMetadata: { assistant_routing_request: request({ messageId: "h1", awaitingAnswer: true }) } });
  await store.writeSessionConversation("main", "done", { title: "Done",
    routingMetadata: { assistant_routing_request: request({ messageId: "d1", status: "complete" }) } });
  // Before the upgrade, the runtime refuses the waiting request, never reads it as something else.
  assert.throws(() => assistantRoutingRequestForMessage({ assistant_routing_request: waiting }, () => true),
    (error) => error.code === "vibe64_assistant_workflow_invalid");
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261211-requests-never-wait");
  const context = { systemRoot, backupRoot, report: () => {}, upgradeRequestsNeverWait };
  assert.equal(requestsNeverWait.id, "20261211-requests-never-wait");
  await assert.rejects(requestsNeverWait.run({ systemRoot, backupRoot, report: () => {} }), /candidate upgrade-state command/u);
  const before = await snapshot(systemRoot);
  await requestsNeverWait.run({ ...context, apply: false });
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes nothing");

  await requestsNeverWait.run({ ...context, apply: true });
  const saved = await store.readMetadataValue("main", "assistant_routing_request");
  assert.deepEqual(JSON.parse(saved), { ...JSON.parse(waiting), status: "complete" });
  assert.equal(assistantRoutingRequestForMessage({ assistant_routing_request: saved }, (id) => id === "m1").messageId, "m1",
    "the ended request reads back at runtime");
  assert.equal(await store.readMetadataValue("main", "unrelated"), "keep");
  const helper = JSON.parse((await store.readSessionConversation("main", "helper")).routingMetadata.assistant_routing_request);
  assert.deepEqual([helper.status, helper.awaitingAnswer], ["complete", true]);
  const done = (await store.readSessionConversation("main", "done")).routingMetadata.assistant_routing_request;
  assert.equal(done, request({ messageId: "d1", status: "complete" }), "a complete request is left byte for byte");
  const backups = await snapshot(backupRoot);
  assert.ok(Object.keys(backups).some((name) => name.includes("before") && name.includes("assistant_routing_request")),
    Object.keys(backups).join(", "));
  const after = await snapshot(systemRoot);
  await requestsNeverWait.run({ ...context, apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a retry changes nothing");
});

// 20261205-plan-review-only, which converted a version 7 request, is retired (28 Dec 2026): a check through the runner,
// with it pending, refuses a version 7 request as the apply does, naming the session, and records nothing.
test("a check through the runner refuses a version 7 request though the retired upgrade before it is pending, and records nothing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-requests-never-wait-v7-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex((entry) => entry.id === "20261203-trusted-records") + 1);
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  await store.createSession({ sessionId: "open", runtimeKind: "genesis" });
  await store.writeMetadataValue("open", "assistant_routing_request", request({ schemaVersion: 7, reviewsPlan: undefined }));
  const stub = async () => {};
  const owners = { upgradeRequestsNeverWait, upgradePlanOnFlag: stub,
    upgradePassAndCheckRecords: stub, moveColleagueArchivedChats: stub };
  const before = await snapshot(systemRoot);
  await assert.rejects(stateUpgrades.runStateUpgrades({ systemRoot, report() {}, ...owners }),
    /Finish earlier routing upgrades first\. It is in session open, Main chat\./u);
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes and records nothing");
});
