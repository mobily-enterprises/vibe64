import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import planReviewOnly from "../../packages/vibe64-core/src/server/stateUpgrades/20261205-plan-review-only.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { __testables, upgradePlanReviewOnly } from "../../packages/vibe64-terminals/src/server/planReviewOnlyUpgrade.js";

// 20261205-plan-review-only: a plan's one automatic step is its Review and Deslop. Saved chat preferences lose their
// after-plan passes, saved routing requests move to schema version 8, and the current active plan loses its Passes
// section. A step that no longer exists is never sent.

const { reviewOnlyChanges, reviewOnlyPlanChanges, reviewOnlyRequest, withoutPassesSection } = __testables;

const RETIRED_STEP = /a plan has no passes now, and its one automatic step is its Review and Deslop/u;
const RETIRED_PASS = "Vibe64 changed how plans finish: a plan's passes no longer run after it. Run a pass from Passes.";

const request = (fields) => JSON.stringify({ schemaVersion: 7, messageId: "m1", status: "waiting", delivery: "accepted", mode: "senior",
  stage: "implementation", workflow: true, input: { message: "Add validation." }, ...fields });
const converted = (fields) => JSON.parse(reviewOnlyRequest(request(fields)));
const followup = (fields) => ({ messageId: "f1", message: "Check the plan.", messages: [], ...fields });

test("saved chat preferences lose their after-plan passes; preferences without them are kept as saved", () => {
  const saved = JSON.stringify({ mode: "auto", afterPlan: ["review", "security-pass"], afterPlanDeep: true, override: { engineId: "codex" } });
  assert.deepEqual(JSON.parse(reviewOnlyChanges({ metadata: { assistant_routing: saved } }).metadata.assistant_routing),
    { mode: "auto", override: { engineId: "codex" } });
  // Kept byte for byte, so the upgrade writes nothing for it.
  const plain = "{ \"mode\": \"senior\" }";
  assert.equal(reviewOnlyChanges({ metadata: { assistant_routing: plain } }).metadata.assistant_routing, plain);
  assert.throws(() => reviewOnlyChanges({ metadata: { assistant_routing: "{\"mode\":\"pair\"}" } }), /mode is unsupported/u);
  assert.throws(() => reviewOnlyChanges({ metadata: { assistant_routing: "{" } }), /mode is unreadable/u);
});

test("routing requests move to version 8: a plan's request reviews the plan, and Senior's review of a plan is its Review and Deslop", () => {
  const { afterPlan: _afterPlan, ...kept } = JSON.parse(request({ afterPlan: { planAtAdmission: null } }));
  assert.deepEqual(converted({ afterPlan: { planAtAdmission: null } }), { ...kept, schemaVersion: 8, reviewsPlan: true });
  assert.equal(converted({}).reviewsPlan, false);
  const review = { stage: "review", planInvolved: true };
  assert.equal(converted({ ...review, mode: "auto" }).planReview, true, "auto");
  assert.equal(converted({ ...review, planReview: true }).planReview, true, "a plan review");
  assert.equal(converted({ ...review, reviewReply: true }).planReview, true, "a reply to a review");
  assert.equal(converted(review).planReview, undefined, "Senior's own review of a plan, with none of them");
  assert.equal(converted({ ...review, planInvolved: false, mode: "auto" }).planReview, undefined, "no plan involved");
  assert.equal(converted({ stage: "implementation", planInvolved: true, mode: "auto" }).planReview, undefined, "not a review");
  for (const field of ["pass", "reviewPass", "passReply", "planPassNote", "planCheck"]) {
    assert.equal(Object.hasOwn(converted({ [field]: { id: "x" } }), field), false, field);
  }
});

test("a request still at a plan's pass finishes, stopped, and its pass is never sent", () => {
  for (const status of ["working", "waiting"]) {
    const pass = converted({ stage: "pass", status, followup: followup({ message: "Security pass." }) });
    assert.deepEqual([pass.schemaVersion, pass.stage, pass.status, pass.stopped, pass.workflow, pass.followup, pass.error],
      [8, null, "complete", true, false, undefined, RETIRED_PASS], status);
  }
});

test("an unsent plan check or Review pass waits for Continue; one already sent keeps its followup, without the plan check", () => {
  for (const fields of [{ followup: followup({ planCheck: true }) }, { followup: followup(), reviewPass: { id: "review" } }]) {
    const waiting = converted({ status: "working", delivery: "accepted", ...fields });
    assert.deepEqual([waiting.status, waiting.delivery, waiting.followup], ["waiting", "accepted", undefined]);
    assert.match(waiting.error, RETIRED_STEP);
  }
  for (const sent of [{ attemptedMessageId: "f1" }, { delivery: "uncertain" }, { delivery: "sending" }]) {
    const kept = converted({ status: "working", followup: followup({ planCheck: true }), ...sent });
    assert.deepEqual(kept.followup, followup(), JSON.stringify(sent));
    assert.equal(kept.error, undefined, JSON.stringify(sent));
  }
  const finished = converted({ status: "complete", followup: followup({ planCheck: true }) });
  assert.deepEqual([finished.status, finished.followup, finished.error], ["complete", followup(), undefined], "a finished request stays finished");
});

test("a request already at version 8 is left as saved; other versions and unreadable requests stop the upgrade", () => {
  const current = JSON.stringify({ ...JSON.parse(request({})), schemaVersion: 8, reviewsPlan: false });
  assert.equal(reviewOnlyRequest(current), current);
  assert.throws(() => reviewOnlyRequest(request({ schemaVersion: 6 })), /Finish earlier routing upgrades first/u);
  assert.throws(() => reviewOnlyRequest("{"), /unreadable/u);
  assert.throws(() => reviewOnlyRequest("[]"), /must be an object/u);
});

test("Main chat's, each temporary chat's and a renewal successor's saved state change; a chat without routing is untouched", () => {
  const plain = { conversationId: "plain" };
  const changes = reviewOnlyChanges({
    metadata: { assistant_routing_request: request({ afterPlan: {} }), unrelated: "not touched" },
    conversations: [
      { conversationId: "helper", routingMetadata: { assistant_routing: "{\"mode\":\"junior\",\"afterPlan\":[]}",
        assistant_routing_request: request({ stage: "pass" }), other: "keep" } },
      plain
    ],
    renewal: { reason: "context", successor: { sessionId: "next", assistantRouting: { mode: "fix", afterPlanDeep: false } } }
  });
  assert.deepEqual(Object.keys(changes.metadata), ["assistant_routing_request"], "only routing values are returned");
  assert.equal(JSON.parse(changes.metadata.assistant_routing_request).reviewsPlan, true);
  const helper = changes.conversations[0].routingMetadata;
  assert.deepEqual(JSON.parse(helper.assistant_routing), { mode: "junior" });
  assert.equal(JSON.parse(helper.assistant_routing_request).status, "complete");
  assert.equal(helper.other, "keep");
  assert.equal(changes.conversations[1], plain);
  assert.deepEqual(changes.renewal, { reason: "context", successor: { sessionId: "next", assistantRouting: { mode: "fix" } } });
  const unchanged = reviewOnlyChanges({ renewal: { successor: { assistantRouting: { mode: "auto" } } } });
  assert.equal(Object.hasOwn(unchanged, "renewal"), false, "a successor without after-plan passes is left alone");
  assert.throws(() => reviewOnlyChanges({ renewal: { successor: { assistantRouting: { mode: "pair" } } } }), /unsupported/u);
});

const PLAN = "# Add validation\n\nStatus: active\n\n## Items\n\n- [ ] Validate the form.\n\n## Passes\n\n- Review\n- Security pass\n\n## Notes\n\nKeep it small.\n";

test("a plan's Passes section goes, up to the next section or the end, but never from inside fenced code", () => {
  assert.equal(withoutPassesSection(PLAN),
    "# Add validation\n\nStatus: active\n\n## Items\n\n- [ ] Validate the form.\n\n## Notes\n\nKeep it small.\n");
  assert.equal(withoutPassesSection("# Plan\n\n## Items\n\n- One\n\n## Passes\n\n- Review\n- Deslop\n"),
    "# Plan\n\n## Items\n\n- One\n");
  const fenced = "# Plan\n\n## Items\n\n```md\n## Passes\n- Review\n```\n\n## Notes\n";
  assert.equal(withoutPassesSection(fenced), fenced, "a heading inside a fence is the plan's text, not its section");
  const none = "# Plan\n\n## Items\n\n- One\n";
  assert.equal(withoutPassesSection(none), none);
});

const planFiles = (text, record = {}) => [
  { name: "current.json", text: JSON.stringify({ planRevision: sha256Hex(text), progressRevision: "p1", ...record }) + "\n" },
  { name: `plan/${sha256Hex(text)}.md`, text },
  { name: "progress/p1.json", text: "{}\n" }
];

test("the current active plan gets a new document without its Passes section and a current record naming it", () => {
  const next = withoutPassesSection(PLAN);
  const changes = reviewOnlyPlanChanges(planFiles(PLAN));
  assert.deepEqual(changes, [
    { name: `plan/${sha256Hex(next)}.md`, text: next },
    { name: "current.json", text: JSON.stringify({ planRevision: sha256Hex(next), progressRevision: "p1" }) + "\n" }
  ]);
  // A document already saved under that revision is not written again.
  assert.deepEqual(reviewOnlyPlanChanges([...planFiles(PLAN), changes[0]]).map(({ name }) => name), ["current.json"]);
});

test("completed plans, plans without Passes and folders without a current plan change nothing; a broken current plan stops the upgrade", () => {
  assert.deepEqual(reviewOnlyPlanChanges(planFiles(PLAN.replace("Status: active", "Status: completed"))), []);
  assert.deepEqual(reviewOnlyPlanChanges(planFiles(withoutPassesSection(PLAN))), []);
  assert.deepEqual(reviewOnlyPlanChanges([]), []);
  const [current, document] = planFiles(PLAN);
  assert.throws(() => reviewOnlyPlanChanges([current]), /missing or changed/u);
  assert.throws(() => reviewOnlyPlanChanges([current, { ...document, text: `${PLAN}\nEdited.\n` }]), /missing or changed/u);
  assert.throws(() => reviewOnlyPlanChanges([{ name: "current.json", text: "{" }]), /unreadable/u);
});

async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of await readdir(root, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(path.join(root, entry.name), name));
    else result[name] = await readFile(path.join(root, entry.name), "utf8");
  }
  return result;
}

/** A plan folder as Vibe64 keeps it: the current pair, its document and Progress, and the plan's mark when the AI kept one. */
async function writePlan(root, text, { mark = false } = {}) {
  const planRevision = sha256Hex(text);
  await mkdir(path.join(root, "plans", "plan"), { recursive: true });
  await writeFile(path.join(root, "plans", "plan", `${planRevision}.md`), text);
  await writeFile(path.join(root, "plans", "current.json"), JSON.stringify({ schemaVersion: 1, planRevision, progressRevision: null }) + "\n");
  if (mark) {
    await writeFile(path.join(root, "plans", "updated.json"),
      JSON.stringify({ schemaVersion: 1, at: "2026-12-04T10:00:00.000Z", how: "updated", source: null }) + "\n");
  }
}

test("the numbered upgrade refuses without its owner, checks without writing, converts real session records with a backup, and changes nothing on retry", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-review-only-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  await store.createSession({ sessionId: "auto", runtimeKind: "genesis" });
  await store.writeMetadataValue("auto", "assistant_routing", JSON.stringify({ mode: "auto", afterPlan: ["review"], afterPlanDeep: [], autoSave: true }));
  await store.writeMetadataValue("auto", "assistant_routing_request", request({ stage: "pass", status: "working", followup: followup() }));
  await store.writeMetadataValue("auto", "unrelated", "keep");
  await store.writeSessionConversation("auto", "helper", { title: "Helper",
    routingMetadata: { assistant_routing_request: request({ mode: "senior", status: "complete" }) } });
  // Main chat's active plan, with the mark the AI kept, loses its Passes; the helper's completed plan stays as it is.
  await writePlan(store.paths("auto").sessionRoot, PLAN, { mark: true });
  const completed = PLAN.replace("Status: active", "Status: completed");
  const helperRoot = path.join(store.paths("auto").conversationsRoot, "helper");
  await writePlan(helperRoot, completed);
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261205-plan-review-only");
  const context = { systemRoot, backupRoot, report: () => {}, upgradePlanReviewOnly };
  assert.equal(planReviewOnly.id, "20261205-plan-review-only");
  await assert.rejects(planReviewOnly.run({ systemRoot, backupRoot, report: () => {} }), /candidate upgrade-state command/u);
  const before = await snapshot(systemRoot);
  await planReviewOnly.run({ ...context, apply: false });
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes nothing");

  await planReviewOnly.run({ ...context, apply: true });
  assert.deepEqual(JSON.parse(await store.readMetadataValue("auto", "assistant_routing")), { mode: "auto", autoSave: true });
  const saved = JSON.parse(await store.readMetadataValue("auto", "assistant_routing_request"));
  assert.deepEqual([saved.schemaVersion, saved.status, saved.stopped, saved.followup], [8, "complete", true, undefined]);
  assert.equal(await store.readMetadataValue("auto", "unrelated"), "keep");
  assert.equal(JSON.parse((await store.readSessionConversation("auto", "helper")).routingMetadata.assistant_routing_request).schemaVersion, 8);
  const plan = await readWorkPlan({ runtime: { store }, session: { sessionId: "auto" } });
  assert.equal(plan.text, withoutPassesSection(PLAN), "the active plan reads back without its Passes");
  assert.equal(plan.status, "active");
  const after = await snapshot(systemRoot);
  const sessionFiles = path.relative(systemRoot, store.paths("auto").sessionRoot);
  assert.equal(after[path.join(sessionFiles, "plans", "updated.json")], before[path.join(sessionFiles, "plans", "updated.json")],
    "the plan's mark is kept");
  assert.equal(after[path.join(sessionFiles, "plans", "plan", `${sha256Hex(PLAN)}.md`)], PLAN, "the old document stays for history");
  const helperFiles = path.relative(systemRoot, helperRoot);
  for (const name of Object.keys(before).filter((file) => file.startsWith(path.join(helperFiles, "plans")))) {
    assert.equal(after[name], before[name], `${name}: a completed plan stays exactly as it is`);
  }
  const backups = await snapshot(backupRoot);
  assert.ok(Object.keys(backups).some((name) => name.includes("before") && name.endsWith("current.json")), Object.keys(backups).join(", "));
  await planReviewOnly.run({ ...context, apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a retry changes nothing");
});

test("each chat's saved request follows its active plan to the new revision, so Continue finds the plan it left; other revisions stay", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-review-only-revisions-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  await store.createSession({ sessionId: "auto", runtimeKind: "genesis" });
  const old = sha256Hex(PLAN);
  const other = sha256Hex("another plan\n");
  // Main chat paused at its plan's step: every place a request names the plan's revision.
  await store.writeMetadataValue("auto", "assistant_routing_request", request({
    mode: "auto", status: "waiting", input: { message: "Implement the plan.", planRevision: old },
    workPlan: { status: "active", revision: old, text: PLAN }, followup: followup({ planRevision: old }),
    outcome: { planRevision: old, progressRevision: null }, planAwaitsApproval: { revision: old }, unrelated: other
  }));
  await writePlan(store.paths("auto").sessionRoot, PLAN);
  // A temporary chat with its own active plan, and its own request naming it.
  const helperPlan = PLAN.replace("Add validation", "Add a helper");
  await store.writeSessionConversation("auto", "helper", { title: "Helper",
    routingMetadata: { assistant_routing_request: request({ followup: followup({ planRevision: sha256Hex(helperPlan) }) }) } });
  await writePlan(path.join(store.paths("auto").conversationsRoot, "helper"), helperPlan);
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261205-plan-review-only");
  await planReviewOnly.run({ systemRoot, backupRoot, report: () => {}, upgradePlanReviewOnly, apply: true });

  const plan = await readWorkPlan({ runtime: { store }, session: { sessionId: "auto" } });
  assert.equal(plan.revision, sha256Hex(withoutPassesSection(PLAN)));
  const saved = JSON.parse(await store.readMetadataValue("auto", "assistant_routing_request"));
  assert.deepEqual([saved.input.planRevision, saved.workPlan.revision, saved.followup.planRevision, saved.outcome.planRevision,
    saved.planAwaitsApproval.revision], Array(5).fill(plan.revision), "every revision the request names is the plan's new one");
  assert.equal(saved.unrelated, other, "a revision of another plan stays");
  const helper = JSON.parse((await store.readSessionConversation("auto", "helper")).routingMetadata.assistant_routing_request);
  assert.equal(helper.followup.planRevision, sha256Hex(withoutPassesSection(helperPlan)), "a temporary chat's request follows its own plan");
  const backups = await snapshot(backupRoot);
  assert.ok(Object.keys(backups).some((name) => name.includes("before") && name.includes("assistant_routing_request")),
    Object.keys(backups).join(", "));
});

test("a saved record the upgrade refuses names the session, or the plan folder, it is in", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-review-only-where-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261205-plan-review-only");
  const check = () => planReviewOnly.run({ systemRoot, backupRoot, report: () => {}, upgradePlanReviewOnly, apply: false });
  await store.createSession({ sessionId: "fine", runtimeKind: "genesis" });
  await store.writeMetadataValue("fine", "assistant_routing_request", request({}));
  await store.createSession({ sessionId: "broken", runtimeKind: "genesis" });
  await store.writeMetadataValue("broken", "assistant_routing_request", "{");
  await assert.rejects(check(), (error) => {
    assert.equal(error.message, "Saved routing request is unreadable. Inspect it before upgrading. It is in session broken.");
    return true;
  });
  await store.writeMetadataValue("broken", "assistant_routing_request", request({}));
  const helperRoot = path.join(store.paths("broken").conversationsRoot, "helper");
  await store.writeSessionConversation("broken", "helper", { title: "Helper" });
  await writePlan(helperRoot, PLAN);
  await writeFile(path.join(helperRoot, "plans", "current.json"), "{");
  await assert.rejects(check(), (error) => {
    assert.equal(error.message,
      `The current plan record is unreadable. Inspect it before upgrading. The upgrade read ${path.join(helperRoot, "plans")}.`);
    return true;
  });
});
