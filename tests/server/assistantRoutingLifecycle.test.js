import assert from "node:assert/strict";

import { lstat, mkdir, writeFile } from "node:fs/promises";

import path from "node:path";

import test from "node:test";

import { __testables, readPlanState, readWorkPlan, readWorkPlanPage, manageWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PAGE_LIMIT } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";

import { codexAuthMarkerPath } from "@local/vibe64-core/server/codexAuthState";

import { readCodexSelectedAccountAccess } from "@local/vibe64-runtime/server/codexAppServerAgent";

import { assistantRoutingStatusLabel, assistantModePrompt, assistantGoalObjective, assistantRoutingPreferences,
  assistantRoutingRequestIsUnresolved } from "@local/vibe64-runtime/shared/assistantRouting";
import { createCodexSessionAgentProvider } from "../fixtures/codexProviderAdapter.js";
import { createWritesWhileAssistantWorks } from "../../packages/vibe64-terminals/src/server/writesWhileAssistantWorks.js";
import { fixture, planDocument, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { GENESIS_MASTER_PASS, deepPassRuns } from "../fixtures/genesisPasses.js";
import { eventually } from "./eventually.js";
import { recordCodexSignInKind } from "../../packages/vibe64-core/src/server/codexAuthState.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV, withUploadedAgentAttachment } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import os from "node:os";
import { configureEditor } from "./editorOwnerContext.js";

// Only named, never created. A caller with no person here is the standalone editor's one person (actsAsWorkspaceOwner),
// as these tests mean it.
configureEditor(path.join(os.tmpdir(), "vibe64-assistant-routing-lifecycle-editor"), { standalone: true });

const request = { messageId: "request-1", message: "Yes, implement it.", submissionKind: "send" };
const fields = (record, names) => Object.fromEntries(names.map((name) => [name, record?.[name]]));
// Automatic save on: nothing runs after a turn that completes no plan, and no pass ever runs by itself.
const AUTO_SAVE_ON = { autoSave: true };

const completion = (turnId = "turn-1", state = "completed") => ({ payload: { agentRun: { active: false, state, providerTurnId: turnId } } });
/**
 * A lesson's main chat: a pass the person asks for runs as its own turn, as it does in every chat.
 */
async function lessonFixture(t, ...args) {
  const f = await fixture(t, ...args);
  f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
  return f;
}

test("project message attribution survives routing into native delivery", async t => {
  const f = await fixture(t, { mode: "senior" });
  const projectMessage = { sourceProject: "online", sourceSession: "source", direction: "received", body: "Check the fixture." };
  await f.service.send("session-1", { ...request, turnMetadata: { projectMessage } }, f.context);
  assert.deepEqual(f.state().input.turnMetadata.projectMessage, projectMessage);
  assert.deepEqual(f.sends[0].input.turnMetadata.projectMessage, projectMessage);
});

test("a lesson-sent message keeps its source through routing into native delivery", async t => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", { ...request, turnMetadata: { source: "lesson" } }, f.context);
  assert.equal(f.state().input.turnMetadata.source, "lesson");
  assert.equal(f.sends[0].input.turnMetadata.source, "lesson");
});

function sharedOpenCode(f, modelProviderId = "opencode", modelId = "big-pickle") {
  const catalog = { ...structuredClone(f.catalog), engineId: "opencode", transportId: "opencode_server", label: "OpenCode",
    agents: [{ id: "build", mode: "primary" }], defaults: { agentId: "build", modelProviderId, modelId, variantId: "" },
    modelProviders: [{ id: modelProviderId, label: modelProviderId, connected: true,
      models: [{ id: modelId, label: modelId, status: "available", variants: [] }] }] };
  f.catalogs.push(catalog);
  return { schema: "vibe64.assistant-selection.v1", engineId: "opencode", agentId: "build", modelProviderId, modelId,
    variantId: "", catalogRevision: catalog.revision, selectionSource: "explicit" };
}

// The owner's Senior and Junior moved to OpenCode, with the same models.
function openCodePair(f) {
  sharedOpenCode(f);
  f.catalogs.at(-1).modelProviders.push(...structuredClone(f.catalog.modelProviders));
  const moved = (role) => ({ ...f.assignments[role], engineId: "opencode", agentId: "build" });
  return { senior: moved("senior"), junior: moved("junior") };
}

const { workPlanPath } = __testables;

test("working plan pages preserve full Unicode text and reject mixing revisions", async (t) => {
  const f = await fixture(t, undefined, { readyPlan: false });
  assert.deepEqual(await readWorkPlanPage(f.context), { available: false, current: null, history: [], queue: { entries: [], paused: false, reason: "" } });
  const text = `${planDocument()}\n${"🙂 quoted \"text\" ".repeat(2300)}\n  `;
  await mkdir(path.dirname(workPlanPath(f.context)), { recursive: true });
  await publishPlanFixture(f.context, text);
  let page = await readWorkPlanPage(f.context);
  assert.equal(page.status, "active");
  const revision = page.revision;
  const parts = [];
  while (true) {
    assert.equal(page.revision, revision);
    // A default page is at most the page limit, a plan read's 20 KiB.
    assert.ok(Array.from(page.text).length <= PAGE_LIMIT, `a page of ${Array.from(page.text).length} characters`);
    parts.push(page.text);
    if (!page.hasMore) break;
    page = await readWorkPlanPage(f.context, { offset: page.nextOffset, expectedRevision: revision });
  }
  assert.equal(parts.join(""), text);
  assert.equal(page.nextOffset, Array.from(text).length);
  await assert.rejects(readWorkPlanPage(f.context, { offset: 1 }), { code: "vibe64_work_plan_revision_required" });
  await assert.rejects(readWorkPlanPage(f.context, { offset: page.totalCharacters + 1, expectedRevision: revision }),
    { code: "vibe64_work_plan_offset_invalid" });
  await publishPlanFixture(f.context, `${text}\nchanged`);
  await assert.rejects(readWorkPlanPage(f.context, { offset: 16000, expectedRevision: revision }), { code: "vibe64_work_plan_read_changed" });
  assert.notEqual((await readWorkPlanPage(f.context)).revision, revision);
  assert.equal(f.sends.length, 0);
});

for (const mode of ["senior", "junior"]) {
  // An unreadable plan refuses a direct request as Auto's (assistantRoutingPolicy.unit.test.js, the owner, 23 Dec 2026).
  for (const planState of ["absent", "active"]) {
    test(`direct ${mode} ignores a ${planState} working plan and never starts automatic review`, async (t) => {
      const f = await fixture(t, { mode }, { readyPlan: false });
      const file = workPlanPath(f.context);
      if (planState === "active") {
        await mkdir(path.dirname(file), { recursive: true });
        await publishPlanFixture(f.context, planDocument("active"));
        delete f.metadata.assistant_routing_request;
      }
      const message = "What is the relation between Staff roster and /admin/contacts/1404572?";
      await f.service.send("session-1", { ...request, message }, f.context);
      assert.equal(f.helperCalls(), 0);
      assert.equal(f.sends[0].selection.modelId, f.assignments[mode].modelId);
      assert.equal(f.sends[0].input.displayMessage, message);
      assert.equal(f.state().workPlan, null);
      assert.equal(f.state().review, false, "a saved review preference only applies in Auto");
      const prompt = f.sends[0].input.message;
      assert.ok(!prompt.includes(file), "do not supply the plan path");
      assert.doesNotMatch(prompt, /Read the plan|Read the working plan|Progress and blockers|Status: blocked|Do not change application files/);
      assert.match(prompt, /Unrelated requests do not need a plan/);
      assert.match(prompt, /means save a Vibe64 checklist through vibe64-helper plan/);
      assert.match(prompt, /Writes require expectedRevision and expectedProgressRevision from the latest paired read/);
      assert.match(prompt, /Only report a plan created or updated after the helper succeeds/);
      // The owner, 22 Dec 2026: every level hears the same plan guidance, with nothing it may not do.
      assert.doesNotMatch(prompt, /You cannot create, archive, reopen or complete the plan/);
      await f.service.afterTurn("session-1", completion(), f.context);
      await f.restart().afterTurn("session-1", completion(), f.context, { recovered: true });
      assert.equal(f.sends.length, 1, "no automatic planning or review turn");
      assert.equal(f.state().status, "complete");
      assert.equal(f.state().workPlan, null);
      assert.equal(f.state().error, undefined);
      if (planState === "absent") await assert.rejects(lstat(path.dirname(file)), { code: "ENOENT" });
      else assert.equal((await readWorkPlan(f.context)).text, planDocument("active"));
    });
  }
  // 21 Dec 2026, mobilynet: a plan saved in a direct chat read "Plan ready: approve it" with no way to approve it.
  // Implement plan starts it on the chat's own role, as Resume carries a plan on there, never through Auto's Router.
  test(`Implement plan starts the plan's implementation in direct ${mode}, on its own role`, async (t) => {
    const f = await fixture(t, { mode });
    const plan = await readWorkPlan(f.context);
    await f.service.send("session-1", { ...request, planRevision: plan.revision }, f.context);
    assert.equal(f.helperCalls(), 0, "no Router");
    assert.equal(f.sends.length, 1);
    assert.deepEqual([f.state().stage, f.state().planInvolved, f.state().resolvedMode, f.sends[0].selection.modelId],
      ["implementation", true, mode, f.assignments[mode].modelId]);
    // The person's words go to the chat's own role, as the plan's implementation stage.
    assert.match(f.sends[0].input.message, /Workflow stage: implementation\./u);
    assert.match(f.sends[0].input.message, /Yes, implement it\./u);
    assert.deepEqual(fields(await readPlanState(f.context), ["on", "phase"]), { on: true, phase: "building" });
  });
}

// 23 Dec 2026: a request asked only to add an item reported "continue", then "complete", in two turns.
test("a small request's outcome guidance says finished work reports complete or handoff at once, never continue first", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { ...request, message: "Add an item to the list." }, f.context);
  const message = f.sends[0].input.message;
  assert.match(message, /Workflow stage: implementation\./u);
  assert.match(message, /Work finished in this turn, with no plan or in the plan's Review and Deslop that completed it, reports at once: complete, or handoff when it changed files outside a Review and Deslop; never continue first, which is only for work that remains\./u);
});

for (const mode of ["senior", "junior"]) {
  test(`retrying direct ${mode} ignores a retained plan snapshot and review flag`, async t => {
    const f = await fixture(t, { mode }, { readyPlan: false });
    const file = workPlanPath(f.context);
    await assert.rejects(f.service.send("session-1", request, { ...f.context,
      onPromptSending: async () => { throw new Error("Interrupted before admission"); }
    }), /Interrupted before admission/);
    const saved = f.state();
    assert.equal(saved.status, "complete");
    assert.equal(saved.delivery, "failed");
    f.metadata.assistant_routing_request = JSON.stringify({ ...saved, review: true,
      workPlan: { status: "active", text: "An old plan", approvedRevision: "old-revision" },
      input: { ...saved.input, planRevision: "old-revision" }
    });
    const restarted = f.restart();
    assert.equal((await restarted.send("session-1", request, f.context)).delivered, true);
    assert.equal(f.sends[0].selection.modelId, f.assignments[mode].modelId);
    assert.ok(!f.sends[0].input.message.includes(file));
    await restarted.afterTurn("session-1", completion(), f.context);
    assert.equal(f.state().status, "complete");
    assert.equal(f.sends.length, 1, "direct completion cannot start a reviewer");
  });
}

for (const planStatus of ["absent", "active", "completed"]) {
  for (const outcome of ["completed", "failed", "stopped"]) {
    test(`discussion preserves ${planStatus} plan after ${outcome}`, async t => {
      const f = await fixture(t, undefined, { readyPlan: false });
      if (planStatus !== "absent") {
        await mkdir(path.dirname(workPlanPath(f.context)), { recursive: true });
        await publishPlanFixture(f.context, planDocument(planStatus));
      }
      const before = await readWorkPlan(f.context);
      f.router.respond = async () => ({ ok: true, text: '{"mode":"senior"}' });
      await f.service.send("session-1", { ...request, message: "Is this finished?" }, f.context);
      if (outcome === "stopped") await f.service.cancel("session-1", f.context);
      await f.restart().afterTurn("session-1", completion("turn-1", outcome === "stopped" ? "completed" : outcome), f.context, { recovered: true });
      assert.deepEqual(await readWorkPlan(f.context), before);
      assert.equal(f.sends.length, 1);
      // A request never waits: it ends, saying why where it failed, and the person's next message goes on.
      assert.equal(f.state().status, "complete");
      assert.equal(f.state().error, outcome === "failed" ? "The AI stopped with an error. Send a message to go on." : undefined);
      assert.equal(f.state().stopped, outcome === "stopped" ? true : undefined);
    });
  }
}

test("new planning leaves a completed document intact until Senior explicitly replaces it", async (t) => {
  const f = await fixture(t);
  await publishPlanFixture(f.context, planDocument("completed"));
  delete f.metadata.assistant_routing_request;
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior"}' });
  await f.service.send("session-1", { ...request, message: "How does this work?" }, f.context);
  await f.service.afterTurn("session-1", completion(), f.context);
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior"}' });
  await f.service.send("session-1", { ...request, messageId: "new-plan", message: "Plan an additional feature." }, f.context);
  assert.equal(f.state().workPlan.status, "completed");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  assert.match(f.sends[1].input.message, /checklists/);
});

for (const mode of ["senior", "auto"]) {
  test(`${mode} plan creation receives the saved-plan contract without changing a plan on admission`, async (t) => {
    const f = await fixture(t, { mode }, { readyPlan: false });
    f.router.respond = async () => ({ ok: true, text: '{"mode":"senior"}' });
    const message = "Make a plan to complete issue 53.";
    await f.service.send("session-1", { ...request, message }, f.context);
    const prompt = f.sends[0].input.message;
    assert.match(prompt, /means save a Vibe64 checklist through vibe64-helper plan/);
    assert.match(prompt, /Read the whole current Plan and Progress first \(vibe64-helper plan read --all and both its files\)/);
    assert.match(prompt, /ask whether to update it or archive it and start a new plan/);
    assert.match(prompt, /wait for their answer before replacing it/);
    assert.match(prompt, /explicit instruction to archive and replace already counts/);
    assert.match(prompt, /Only report a plan created or updated after the helper succeeds/);
    assert.equal(f.sends[0].input.displayMessage, message);
    assert.equal(await readWorkPlan(f.context), null, "sending a request cannot create a plan on its own");
    assert.equal(f.helperCalls(), mode === "auto" ? 1 : 0, "direct Senior needs no classification call");

    const saved = await manageWorkPlan(f.context, {
      operation: "new", text: "# Complete issue 53\n- [ ] Implement the agreed outcome\n- [ ] Verify acceptance"
    }, f.state().resolvedMode);
    assert.equal(saved.available, true);
    assert.equal(saved.current.revision, (await readWorkPlan(f.context)).revision);
    assert.equal(saved.total, 2);
    assert.equal(saved.status, "active");
  });
}

test("generated Junior preserves chat preferences and reports its destination before inference without routing or review", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const preferences = f.metadata.assistant_routing;
  const admitted = [];
  const options = { ...f.context, purpose: "junior", onPromptSending: async (destination) => {
    assert.equal(f.sends.length, 0);
    assert.equal(f.state().attemptedMessageId, undefined);
    admitted.push(destination);
  } };
  assert.equal((await f.service.send("session-1", request, options)).delivered, true);
  assert.equal(f.helperCalls(), 0);
  assert.equal(f.sends[0].selection.modelId, "deepseek-flash");
  assert.deepEqual(admitted, [{ threadId: "native-thread", assistantSelection: f.sends[0].selection }]);
  assert.equal(f.state().resolvedMode, "junior");
  assert.equal(f.state().review, false);
  assert.equal(f.state().workPlan, null);
  assert.ok(!f.sends[0].input.message.includes(workPlanPath(f.context)));
  assert.equal(f.metadata.assistant_routing, preferences);
  await f.service.afterTurn("session-1", completion(), f.context);
  assert.equal(f.sends.length, 1);
  assert.equal((await f.service.send("session-1", request, options)).duplicate, true);
  assert.equal(admitted.length, 1);
});

test("generated Junior stops before inference when its domain receipt cannot be claimed", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.send("session-1", request, { ...f.context, purpose: "junior",
    onPromptSending: async () => { throw new Error("Configuration changed before admission."); }
  }), /Configuration changed/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
  assert.equal(f.state().status, "complete");
});

test("generated Junior cannot change the mode of an unfinished Senior goal", async (t) => {
  const f = await fixture(t);
  f.metadata.assistant_routing_goal = JSON.stringify({ status: "active", mode: "senior", selection: f.assignments.senior });
  await assert.rejects(f.service.send("session-1", request, { ...f.context, purpose: "junior" }), /Finish or cancel/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
});

for (const mode of ["senior", "junior"]) {
  test(`an API-key Codex account is workspace use; members wait for approval and the owner's Auto routes to ${mode}`, async (t) => {
    const f = await fixture(t);
    const root = f.context.runtime.stateRoot;
    const authPath = path.join(root, ".codex", "auth.json");
    const markerPath = codexAuthMarkerPath(root);
    await mkdir(path.dirname(authPath), { recursive: true });
    await mkdir(path.dirname(markerPath), { recursive: true });
    await writeFile(authPath, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture-key-not-sent" }));
    await writeFile(markerPath, JSON.stringify({ connected: true, version: 1,
      loginId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", updatedAt: "2026-09-25T00:00:00.000Z" }));
    // The editor recorded an API key sign-in when the owner signed in.
    await recordCodexSignInKind(root, "api-key");
    const access = await readCodexSelectedAccountAccess({ toolHomeSource: root, systemRoot: root });
    assert.equal(access.ownerOnly, false);
    assert.equal(access.endpointCode, "openai_api");
    assert.ok(access.connectionIdentity);
    f.connections.set("codex:openai", access);
    const owner = f.context.vibe64User;
    f.context.vibe64User = { role: "member", username: "collaborator" };
    await assert.rejects(f.service.send("session-1", request, f.context), { code: "vibe64_main_chat_approval_required" });
    assert.deepEqual([f.sends.length, f.helperCalls()], [0, 0]);
    f.context.vibe64User = owner;
    f.router.respond = async () => ({ ok: true,
      text: JSON.stringify({ mode }) });

    await f.service.send("session-1", request, f.context);
    assert.equal(f.helperCalls(), 1);
    assert.equal(f.cleanupCalls(), 1);
    assert.equal(f.sends[0].selection.modelId, mode === "senior" ? "gpt-6-astra" : "deepseek-flash");
    assert.equal(f.state().submittedBy.username, "owner");
    assert.equal(f.state().decision.seniorJuniorPair.senior.connectionIdentity, access.connectionIdentity);
    // Junior's handoff of work on the active plan brings Senior's check of it, on the same account's pair.
    await reportOutcome(f, mode === "junior" ? "handoff" : "wait", { involved: mode === "junior" });
    await f.service.afterTurn("session-1", completion(), f.context);
    if (mode === "junior") {
      assert.equal(f.sends[1].selection.modelId, "gpt-6-astra");
      await reportOutcome(f, "wait", { involved: true });
      await f.service.afterTurn("session-1", completion("turn-2"), f.context);
      assert.equal(f.state().stage, "review");
    }
    assert.equal(f.sends.length, mode === "junior" ? 2 : 1);
    // Senior's planning ends at its wait: its reply says what it needs, and the person's next message goes on. The plan's
    // Review and Deslop that waits leaves the plan on, waiting for the person, its request ended (shared/planState.js),
    // and the person's next message carries it on.
    assert.equal(f.state().status, "complete");
    assert.equal(f.state().error, undefined, "a wait is no error");
  });
}

test("interrupted Router results retain the provider error and never dispatch partial decisions", async (t) => {
  const f = await fixture(t);
  f.router.respond = async () => ({ ok: true, status: "interrupted",
    text: '{"mode":"junior"}', error: "Claude output exceeded its size limit." });
  await assert.rejects(f.service.send("session-1", request, f.context), /Claude output exceeded its size limit/u);
  assert.equal(f.state().status, "complete");
  assert.equal(f.state().error, "Claude output exceeded its size limit.");
  assert.equal(f.state().helper, null);
  assert.equal(f.cleanupCalls(), 1);
  assert.equal(f.sends.length, 0);
});

test("changing routing settings while classifying does not retarget this request", async (t) => {
  const f = await fixture(t);
  const classify = f.router.respond;
  f.router.respond = async (...args) => {
    await f.configuration.write({ owner: { ...f.assignments, junior: f.assignments.senior }, nonOwner: {} }, 1);
    return classify(...args);
  };
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends[0].selection.modelId, "deepseek-flash");
});

test("uncertain native admission is inspected on retry without resending", async (t) => {
  const f = await fixture(t);
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  assert.equal(f.state().delivery, "uncertain");
  await assert.rejects(f.service.send("session-1", request, f.context), /Delivery is uncertain/);
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted" });
  assert.equal((await f.service.send("session-1", request, f.context)).delivered, true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.helperCalls(), 1);
  assert.equal(f.state().error, undefined);
});

test("a request the AI proved it never received is not sent, and Retry sends it once", async (t) => {
  for (const inspectFirst of [true, false]) {
    const f = await fixture(t);
    f.failAdmission();
    await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
    assert.equal(f.state().delivery, "uncertain");
    f.agent.inspectMessageAdmission = async () => ({ admission: "unknown" });
    assert.deepEqual(await f.service.inspectDelivery("session-1", { messageId: request.messageId }, f.context),
      { ok: false, delivered: false, messageId: request.messageId }, "An unknown receipt stays uncertain");
    f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
    if (inspectFirst) {
      const receipt = await f.service.inspectDelivery("session-1", { messageId: request.messageId }, f.context);
      assert.equal(receipt.status, "not-sent");
      assert.equal(receipt.messageId, request.messageId);
      assert.equal(f.state().delivery, "failed");
      assert.equal(f.state().attemptedMessageId, undefined);
      assert.equal(f.sends.length, 1, "Inspection never dispatches");
    }
    f.failAdmission(false);
    assert.equal((await f.service.send("session-1", request, f.context)).delivered, true);
    assert.equal(f.sends.length, 2);
    assert.equal(f.state().delivery, "accepted");
  }
});

// Production incident: a message whose delivery could not be confirmed held
// its chat, so every later message to it was refused.
test("an unconfirmed request blocks only its own retry: a failing check stays uncertain, and Cancel frees the chat", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  f.failAdmission(false);
  f.agent.inspectMessageAdmission = async () => { throw new Error("Native history unavailable."); };
  await assert.rejects(f.service.send("session-1", request, f.context),
    { code: "vibe64_assistant_routing_delivery_uncertain", message: /Cancel this request/ });
  assert.equal(f.state().delivery, "uncertain");
  const next = { ...request, messageId: "request-2", message: "Do this instead." };
  await assert.rejects(f.service.send("session-1", next, f.context), { code: "vibe64_assistant_routing_request_unresolved" });
  await f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context);
  assert.equal((await f.service.send("session-1", next, f.context)).delivered, true);
  assert.deepEqual(f.sends.map(({ input }) => input.messageId), [request.messageId, next.messageId]);
  assert.deepEqual(f.discards, [request.messageId]);
  assert.equal(f.state().messageId, next.messageId);
});

test("a finished turn whose receipt check fails ends its request saying why, never working", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  await f.context.runtime.store.writeConversationUserMessage("session-1", { messageId: request.messageId });
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().status, "working");
  assert.equal(f.state().turnId || "", "");
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.inspectMessageAdmission = async () => { throw new Error("Native history unavailable."); };
  await f.service.afterTurn("session-1", completion("turn-1"), f.context);
  assert.equal(f.state().status, "complete");
  assert.equal(f.state().error, "The AI's turn for this request could not be confirmed. Send a message to go on.");
  assert.equal(f.sends.length, 1);
  // Its way out is the person's next message, a request of its own.
  f.failAdmission(false);
  assert.equal((await f.service.send("session-1", { ...request, messageId: "request-2", message: "Go on." }, f.context)).delivered, true);
  assert.deepEqual([f.state().messageId, f.sends.length], ["request-2", 2]);
});

test("successful direct and automatic sends never publish uncertain delivery", async (t) => {
  for (const mode of ["senior", "junior", "auto"]) {
    const f = await fixture(t, { mode });
    await f.service.send("session-1", request, f.context);
    if (mode === "auto") await f.service.afterTurn("session-1", completion(), f.context);
    // Every request the send published; its switch of the session's assistant announces no request.
    const states = f.events.map((event) => event.payload.assistantRoutingRequest).filter(Boolean);
    assert.equal(states.some((state) => state.delivery.includes("uncertain")), false);
    const sending = states.find((state) => state.delivery === "sending" && state.attemptedMessageId);
    assert.equal(sending.attemptedMessageId, request.messageId);
    assert.match(assistantRoutingStatusLabel(sending), /awaiting receipt/);
    assert.equal(f.helperCalls(), mode === "auto" ? 1 : 0);
  }
});

test("a late saved receipt clears interrupted delivery without dispatching again", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  await f.context.runtime.store.writeConversationUserMessage("session-1", { messageId: request.messageId });
  // Its native turn survived the lost response and is still running.
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().delivery, "accepted");
  assert.equal(f.state().status, "working");
  assert.equal(f.state().error, undefined);
  assert.equal(f.sends.length, 1);
});

// Production incident: a restart during dispatch, after native admission saved
// the message, left the request working with no turn to ever report its end.
test("accepted work settles on reconciliation when its native turn is no longer running", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  await f.context.runtime.store.writeConversationUserMessage("session-1", { messageId: request.messageId });
  f.context.session.agentRuns = [{ id: "claude_stream_json", state: "interrupted", turnId: "turn-restarted" }];
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().delivery, "accepted");
  assert.equal(f.state().status, "complete");
  assert.match(f.state().error, /stopped before this request finished/);
  assert.equal(f.sends.length, 1);
  // A request already stuck as working with no turn ID settles the same way.
  const stuck = { ...f.state(), status: "working" };
  delete stuck.error;
  f.metadata.assistant_routing_request = JSON.stringify(stuck);
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().status, "complete");
  // An unavailable native state is not proof that the turn ended.
  f.metadata.assistant_routing_request = JSON.stringify(stuck);
  f.agent.sessionState = async () => { throw new Error("Native state unavailable."); };
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().status, "working");
});

test("a stopped request stays ended when its late saved receipt confirms delivery", async t => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  await f.service.cancel("session-1", f.context, { waitForCleanup: true });
  await f.context.runtime.store.writeConversationUserMessage("session-1", { messageId: request.messageId });
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().delivery, "accepted");
  assert.equal(f.state().stopped, true);
  assert.equal(f.state().status, "complete");
  assert.equal(f.sends.length, 1);
});

test("a plain message sent while the previous request starts its turn steers that turn, including Retry", async (t) => {
  // Production: the second message was written during the first request's Auto
  // routing, dispatched just after that request started its native turn, and
  // every Retry repeated the stale "send" expectation.
  const f = await fixture(t);
  const { submissionKind: _kind, ...plain } = request;
  await f.service.send("session-1", { ...plain, messageId: "first" }, f.context);
  assert.equal(f.sends.length, 1);
  const helpers = f.helperCalls();
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  const second = { messageId: "second", message: "But wait let me save first I forgot" };
  // A caller that explicitly requires a new turn keeps that contract.
  await assert.rejects(f.service.send("session-1", { ...second, submissionKind: "send" }, f.context), /started another turn/);
  assert.equal(f.sends.length, 1);
  const delivered = await f.service.send("session-1", second, f.context);
  assert.equal(delivered.delivered, true);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].input.messageId, "second");
  assert.equal(f.sends[1].input.message, second.message, "steering is delivered verbatim, not reclassified");
  assert.equal(f.helperCalls(), helpers);
  const retried = await f.service.send("session-1", second, f.context);
  assert.equal(retried.duplicate, true);
  assert.equal(f.sends.length, 2, "Retry of a delivered message never sends it twice");
});

test("a Chat mode change never refuses steering: the message joins the running turn on its old mode", async (t) => {
  // Production: switching Custom model while a turn was still running made the
  // next message fail with "The running turn still uses Senior". Steering must
  // keep the running turn's model instead of refusing.
  const f = await fixture(t, { mode: "auto" });
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.senior });
  await f.service.send("session-1", { ...request, messageId: "custom-turn" }, f.context);
  assert.equal(f.state().mode, "custom");
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  const { submissionKind: _kind, ...plain } = request;
  f.metadata.assistant_routing = JSON.stringify({ mode: "auto" });
  const steered = await f.service.send("session-1", { ...plain, messageId: "plan", message: "Create a plan" }, f.context);
  assert.equal(steered.delivered, true);
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.junior });
  await f.service.send("session-1", { ...plain, messageId: "other-model" }, f.context);
  assert.equal(f.sends.length, 3);
  assert.equal(f.sends[2].input.message, plain.message, "steering is delivered verbatim");
  assert.equal(f.helperCalls(), 0, "steering never classifies");
  assert.equal(f.state().mode, "custom", "the running request keeps its mode");
  // Once the turn ends, the next message is routed by the new Chat mode.
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.metadata.assistant_routing = JSON.stringify({ mode: "auto" });
  await f.service.send("session-1", { ...plain, messageId: "next", message: "Create a plan" }, f.context);
  assert.equal(f.sends.length, 4);
  assert.equal(f.state().mode, "auto");
  assert.equal(f.helperCalls(), 1);
});

test("steering does not classify, and an unfinished goal rejects Auto", async (t) => {
  const f = await fixture(t);
  f.agent.sessionState = async () => ({ turn: { active: true } });
  await f.service.send("session-1", { ...request, submissionKind: "steer" }, f.context);
  assert.equal(f.helperCalls(), 0);
  // The steer reaches the AI with its reply line; the chat keeps the typed words.
  assert.ok(f.sends[0].input.message.startsWith(`${request.message}\n\n[Vibe64: answer this message now with \`vibe64-helper reply --to request-1`));
  assert.equal(f.sends[0].input.displayMessage, request.message);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.readGoal = async () => ({ goal: { status: "active" } });
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "next" }, f.context), /before working on a goal/);
});

test("unavailable goal observation retains the saved goal when Auto is selected for later", async (t) => {
  const f = await fixture(t);
  f.metadata.assistant_routing_goal = JSON.stringify({ mode: "junior", status: "active", selection: f.assignments.junior });
  for (const status of ["unsupported", "unavailable"]) {
    f.agent.readGoal = async () => ({ status, goal: null });
    await f.service.send("session-1", request, f.context);
    assert.equal(f.helperCalls(), 0, "the deferred Auto preference must not classify this goal's request");
    assert.equal(f.sends.length, 1, "retrying the same request does not submit again");
    assert.equal(f.sends[0].selection.modelId, f.assignments.junior.modelId);
  }
  assert.equal(JSON.parse(f.metadata.assistant_routing_goal).status, "active");
  f.agent.readGoal = async () => ({ status: "available", goal: null });
  await f.service.send("session-1", { ...request, messageId: "after-goal" }, f.context);
  assert.equal(f.sends.length, 2);
  assert.equal(f.helperCalls(), 1, "Auto starts only after the native goal has finished");
});

test("Stop cancels routing while helper cleanup finishes and prevents delivery", async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, text: '{"mode":"junior"}' };
  };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  const sending = f.service.send("session-1", request, f.context);
  void sending.catch(() => {});
  await started.promise;
  assert.equal(await f.service.cancel("session-1", f.context), true);
  await assert.rejects(sending, /cancelled/);
  assert.equal(f.state().status, "complete");
  assert.equal(f.sends.length, 0);
  assert.equal(f.cleanupCalls(), 1);
});

test("Stop after classification finishes still prevents delivery while its helper closes", async (t) => {
  const f = await fixture(t);
  const plan = await readWorkPlan(f.context);
  const closing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const remove = f.agent.deleteEphemeralConversation;
  f.agent.deleteEphemeralConversation = async (...args) => {
    closing.resolve();
    await release.promise;
    return remove(...args);
  };
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, { code: "vibe64_assistant_routing_cancelled" });
  await closing.promise;
  try {
    assert.equal(f.helperCalls(), 1);
    assert.equal(await f.service.cancel("session-1", f.context), true);
    assert.equal(f.state().status, "complete");
    assert.equal(f.sends.length, 0);
  } finally {
    release.resolve();
  }
  await rejected;
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().status, "complete");
  assert.equal(f.state().helper, null);
  assert.equal(f.state().input.message, request.message);
  assert.equal(f.cleanupCalls(), 1);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.state().workPlan, plan);
  assert.deepEqual(await readWorkPlan(f.context), plan);
});

test("Stop reports a clean routing cancellation instead of the provider's AbortError", async (t) => {
  const f = await fixture(t, undefined, { beforeExclusive() {
    if (f.state()?.stopped && !f.state().helper) {
      throw Object.assign(new Error("Another conversation is starting."), { code: "vibe64_agent_write_mode_busy" });
    }
  } });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    throw new DOMException("This operation was aborted", "AbortError");
  };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  const sending = f.service.send("session-1", request, f.context);
  void sending.catch(() => {});
  await started.promise;
  await f.service.cancel("session-1", f.context);
  await assert.rejects(sending, { code: "vibe64_assistant_routing_cancelled", statusCode: 409 });
  assert.equal(f.state().helper, null);
  assert.equal(f.state().status, "complete");
  assert.equal(f.sends.length, 0);
  assert.equal(f.state().stopped, true);
});

test("Stop still reports a helper cleanup failure and retains the helper for retry", async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    throw new DOMException("This operation was aborted", "AbortError");
  };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  f.agent.deleteEphemeralConversation = async () => ({ ok: false });
  const sending = f.service.send("session-1", request, f.context);
  void sending.catch(() => {});
  await started.promise;
  await f.service.cancel("session-1", f.context);
  await assert.rejects(sending, /helper could not be closed/);
  assert.equal(f.state().helper.conversationId, "helper-1");
  assert.match(f.state().error, /helper could not be closed/);
  assert.equal(f.sends.length, 0);
});

test("shutdown cancels routing and waits for helper cleanup before native providers can close", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof f.service.close, "function");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const cleaning = Promise.withResolvers();
  const releaseCleanup = Promise.withResolvers();
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, text: '{"mode":"junior"}' };
  };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  f.agent.deleteEphemeralConversation = async () => {
    cleaning.resolve();
    await releaseCleanup.promise;
    return { ok: true };
  };
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, /cancelled/);
  await started.promise;
  let closed = false;
  const shutdown = f.service.close().then(() => { closed = true; });
  await cleaning.promise;
  assert.equal(closed, false);
  assert.equal(f.state().status, "complete");
  assert.ok(f.state().helper);
  releaseCleanup.resolve();
  await shutdown;
  await rejected;
  assert.equal(f.state().helper, null);
  assert.equal(f.sends.length, 0);
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "late" }, f.context), /shutting down/);
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().status, "complete");
  assert.equal(f.sends.length, 0);
});

test("shutdown reports unconfirmed Router cleanup instead of claiming completion", async (t) => {
  const f = await fixture(t);
  assert.equal(typeof f.service.close, "function");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: false };
  };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  f.agent.deleteEphemeralConversation = async () => ({ ok: false });
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, /helper could not be closed/);
  await started.promise;
  await assert.rejects(f.service.close(), /routing shutdown/i);
  await rejected;
  assert.ok(f.state().helper);
  assert.equal(f.sends.length, 0);
});

test("an orchestrator change during classification refuses delivery", async (t) => {
  const f = await fixture(t);
  const classify = f.router.respond;
  f.router.respond = async (...args) => {
    const result = await classify(...args);
    f.metadata.assistant_selection = JSON.stringify({ ...f.assignments.senior, engineId: "claude" });
    return result;
  };
  await assert.rejects(f.service.send("session-1", request, f.context), /orchestrator changed/);
  assert.equal(f.sends.length, 0);
});

test("goal preparation pins an explicit route only for the caller to commit after native acceptance", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  const prepared = await f.service.prepareGoal("session-1", { action: "set", objective: "Implement agreed validation" }, f.context);
  assert.equal(prepared.pinned.selection.modelId, "deepseek-flash");
  assert.equal(prepared.input.objective, "Implement agreed validation");
  assert.equal(prepared.pinned.mode, "junior");
  assert.equal(f.metadata.assistant_routing_goal, undefined);
});

for (const status of ["active", "paused", "blocked", "budget_limited"]) {
  test(`a ${status} goal admits a new message and Resume after its account changes`, async (t) => {
    const f = await fixture(t, { mode: "senior" });
    const original = await f.service.prepareGoal("session-1", { action: "set", objective: "Finish validation" }, f.context);
    const pinned = JSON.parse(JSON.stringify({ ...original.pinned, status }));
    f.metadata.assistant_routing_goal = JSON.stringify(pinned);
    f.agent.readGoal = async () => ({ status: "available", goal: { status, objective: pinned.objective } });
    f.connections.set("codex:openai", { connectionIdentity: "replacement-account" });

    const restarted = f.restart();
    assert.equal((await restarted.send("session-1", request, f.context)).delivered, true);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].selection.modelId, pinned.selection.modelId);
    assert.equal(f.state().decision.connectionIdentity, "replacement-account");
    assert.deepEqual(JSON.parse(f.metadata.assistant_routing_goal), pinned, "Send does not rewrite or clear the native goal's pin");
    const resumed = await restarted.prepareGoal("session-1", { action: "resume" }, f.context);
    assert.equal(resumed.context.expectedConnectionIdentity, "replacement-account");
    assert.equal(resumed.pinned.connectionIdentity, "replacement-account");
    assert.deepEqual(resumed.pinned.selection, pinned.selection);
    assert.equal(resumed.pinned.objective, pinned.objective);
    assert.deepEqual(JSON.parse(f.metadata.assistant_routing_goal), pinned, "only native acceptance commits Resume");
  });
}

test("an account change cannot bypass a goal's model pin or current account access", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const original = await f.service.prepareGoal("session-1", { action: "set", objective: "Finish validation" }, f.context);
  const pinned = JSON.parse(JSON.stringify({ ...original.pinned, status: "blocked" }));
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  f.agent.readGoal = async () => ({ status: "available", goal: { status: "blocked" } });
  f.connections.set("codex:openai", { connectionIdentity: "replacement-account" });
  for (const operation of [
    () => f.service.send("session-1", request, f.context),
    () => f.service.prepareGoal("session-1", { action: "resume" }, f.context)
  ]) {
    f.metadata.assistant_routing_goal = JSON.stringify({ ...pinned, selection: f.assignments.junior });
    await assert.rejects(operation(), /pinned AI/);
    f.metadata.assistant_routing_goal = JSON.stringify(pinned);
    f.connections.set("codex:openai", { available: false, connectionIdentity: "replacement-account" });
    await assert.rejects(operation(), { code: "vibe64_assistant_connection_unavailable" });
    f.connections.set("codex:openai", { connectionIdentity: "replacement-account" });
    f.context.vibe64User = { role: "member", username: "member" };
    await assert.rejects(operation(), { code: "vibe64_main_chat_approval_required" });
    f.context.vibe64User = { role: "owner", username: "owner" };
  }
  assert.equal(f.sends.length, 0);
  assert.deepEqual(JSON.parse(f.metadata.assistant_routing_goal), pinned);
});

test("Auto uses a foreign Router and does not require Helper", async (t) => {
  const f = await fixture(t);
  const router = sharedOpenCode(f, "deepseek", "deepseek-chat");
  await f.configuration.write({ owner: { ...f.assignments, router, quickHelper: null }, nonOwner: {} }, 1);
  const start = f.agent.startEphemeralConversationTurn;
  f.agent.startEphemeralConversationTurn = async (scope, input, options) => {
    assert.equal(options.assistantSelection.engineId, "opencode");
    assert.equal(JSON.parse(f.metadata.assistant_selection).engineId, "codex");
    assert.deepEqual(scope.environment, {});
    return start(scope, input, options);
  };
  await f.service.send("session-1", request, f.context);
  assert.equal(f.state().assignments.router.modelId, "deepseek-chat");
  assert.equal(f.state().assignments.quickHelper, undefined);
  assert.equal(f.sends[0].selection.engineId, "codex");
  assert.equal(f.state().helper, null);
});

test("an OpenCode main AI keeps its pair through completion and restart", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  await f.configuration.write({ owner: { ...f.assignments, ...openCodePair(f) }, nonOwner: {} }, 1);
  const configuration = await f.configuration.read();
  await f.service.send("session-1", request, f.context);
  assert.deepEqual([f.sends[0].selection.engineId, f.sends[0].selection.modelId], ["opencode", "deepseek-flash"]);
  assert.equal(f.state().assignments.senior.engineId, "opencode");
  await f.service.afterTurn("session-1", completion(), f.context);
  assert.equal(f.state().review, false, "direct Junior ignores Auto review preferences");
  assert.equal(f.sends.length, 1);
  f.metadata.assistant_routing = JSON.stringify({ mode: "senior" });
  await f.restart().send("session-1", { ...request, messageId: "next-plan" }, f.context);
  assert.deepEqual([f.sends.at(-1).selection.engineId, f.sends.at(-1).selection.modelId], ["opencode", "gpt-6-astra"]);
  assert.equal(f.state().workflowEngineId, "opencode", "the main AI's tool runs the workflow");
  assert.equal(f.helperCalls(), 0);
  assert.deepEqual(await f.configuration.read(), configuration);
});

test("a saved Code override survives restart", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  const override = { ...f.assignments.junior, variantId: "low", selectionSource: "explicit" };
  const preferences = JSON.stringify({ mode: "junior", autoSave: true, override });
  f.metadata.assistant_routing = preferences;
  await f.service.send("session-1", request, f.context);
  assert.deepEqual([f.sends[0].selection.engineId, f.sends[0].selection.modelId, f.sends[0].selection.variantId], ["codex", "deepseek-flash", "low"]);
  const restarted = f.restart();
  await restarted.afterTurn("session-1", completion(), f.context);
  assert.equal(f.state().review, false, "direct Junior ignores Auto review preferences");
  assert.equal(f.sends.length, 1);
  assert.equal(f.metadata.assistant_routing, preferences);
});

test("a main AI without tool calls refuses Senior and Junior before delivery", async (t) => {
  const f = await fixture(t);
  for (const provider of f.catalog.modelProviders) for (const model of provider.models) model.capabilities = { toolcall: false };
  const originalSelection = f.metadata.assistant_selection;
  for (const mode of ["senior", "junior"]) {
    f.metadata.assistant_routing = JSON.stringify({ mode });
    await assert.rejects(f.service.send("session-1", request, f.context), {
      code: "vibe64_assistant_capability_unavailable"
    });
    assert.equal(f.metadata.assistant_selection, originalSelection);
    assert.equal(f.sends.length, 0);
    assert.equal(f.helperCalls(), 0);
  }
});

// The owner, 22 Dec 2026: Senior, Junior and Custom each do whatever the request asks, so each needs a model that calls
// tools, even when Junior's does.
test("a Senior or Custom model without tool calls is refused before delivery while Junior's can call tools", async (t) => {
  const f = await fixture(t);
  f.catalog.modelProviders[0].models[0].capabilities = { toolcall: false };
  const originalSelection = f.metadata.assistant_selection;
  for (const preferences of [{ mode: "senior" }, { mode: "custom", override: f.assignments.senior }]) {
    f.metadata.assistant_routing = JSON.stringify(preferences);
    await assert.rejects(f.service.send("session-1", request, f.context), {
      code: "vibe64_assistant_capability_unavailable"
    }, preferences.mode);
    assert.equal(f.metadata.assistant_selection, originalSelection);
    assert.equal(f.sends.length, 0);
    assert.equal(f.helperCalls(), 0);
  }
});

for (const key of ["engineId", "modelId", "command"]) {
  test(`Router-supplied ${key} is rejected before delivery and its helper is removed`, async (t) => {
    const f = await fixture(t);
    const originalSelection = f.metadata.assistant_selection;
    f.router.respond = async () => ({ ok: true, text: JSON.stringify({
      mode: "junior", [key]: "untrusted-router-value"
    }) });
    await assert.rejects(f.service.send("session-1", request, f.context), /Routing returned an invalid decision/);
    assert.equal(f.state().status, "complete");
    assert.equal(f.state().helper, null);
    assert.equal(f.cleanupCalls(), 1);
    assert.equal(f.sends.length, 0);
    assert.equal(f.metadata.assistant_selection, originalSelection);
  });
}

test("replacing a captured connection while Router works refuses delivery", async (t) => {
  const f = await fixture(t);
  f.router.respond = async () => {
    f.connections.set("codex:deepseek", { connectionIdentity: "codex:deepseek:replacement" });
    return { ok: true, text: '{"mode":"junior"}' };
  };
  await assert.rejects(f.service.send("session-1", request, f.context), /connection changed/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.cleanupCalls(), 1);
});

test("failed Router cleanup retains ownership across restart and blocks a new request", async (t) => {
  const f = await fixture(t);
  const cleanup = f.agent.deleteEphemeralConversation;
  f.agent.deleteEphemeralConversation = async () => ({ ok: false });
  await assert.rejects(f.service.send("session-1", request, f.context), /could not be closed/);
  assert.equal(f.state().helper.conversationId, "helper-1");
  assert.equal(f.sends.length, 0);
  await f.restart().reconcile("session-1", f.context);
  assert.equal(f.state().helper.conversationId, "helper-1");
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "next" }, f.context), /cleanup/);
  f.agent.deleteEphemeralConversation = async (scope, input, options) => {
    assert.equal(scope.id, f.state().helper.scope.id);
    assert.equal(input.conversationId, "helper-1");
    return cleanup(scope, input, options);
  };
  assert.equal(await f.restart().cancel("session-1", f.context), true);
  assert.equal(f.state().helper, null);
  assert.equal(f.state().status, "complete");
  assert.equal(f.sends.length, 0);
});

test("Stop during native helper startup stops the late turn before delivery", async (t) => {
  const f = await fixture(t);
  const starting = Promise.withResolvers();
  const finishStart = Promise.withResolvers();
  let stops = 0;
  f.agent.startEphemeralConversationTurn = async () => {
    starting.resolve();
    await finishStart.promise;
    return { ok: true, runId: "late-turn" };
  };
  f.agent.stopEphemeralConversation = async (_scope, input) => {
    stops++;
    if (stops === 1) assert.equal(input.runId, "");
    else assert.equal(input.runId, "late-turn");
    return { ok: true };
  };
  const sending = f.service.send("session-1", request, f.context);
  void sending.catch(() => {});
  await starting.promise;
  await f.service.cancel("session-1", f.context);
  finishStart.resolve();
  await assert.rejects(sending, /cancelled/);
  assert.equal(stops, 2);
  assert.equal(f.state().status, "complete");
  assert.equal(f.state().helper, null);
  assert.equal(f.sends.length, 0);
});

test("Helper cannot be selected for direct chat or sent as a chat mode", async (t) => {
  const f = await fixture(t, { mode: "helper" });
  await assert.rejects(f.service.send("session-1", request, f.context), /Choose Custom, Senior, Junior, or Auto/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
});

test("a goal switching tools requires ordinary Send before native goal admission", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  await f.configuration.write({ owner: { ...f.assignments, ...openCodePair(f) }, nonOwner: {} }, 1);
  await assert.rejects(f.service.prepareGoal("session-1", { action: "set", objective: "Implement agreed validation" }, f.context),
    { code: "vibe64_changeover_message_required" });
  assert.equal(f.metadata.assistant_routing_goal, undefined);
  assert.equal(JSON.parse(f.metadata.assistant_selection).engineId, "opencode");
});

for (const [role, refusal] of [["owner", null], ["member", "vibe64_main_chat_approval_required"]]) {
  test(`a migrated unsent ${role} request goes through fresh admission as its original actor`, async (t) => {
    const f = await fixture(t, { mode: "junior" });
    const original = JSON.stringify({ schemaVersion: 8, delivery: "failed", stage: null, workflow: false, admissionRequired: true, workflowEngineId: "codex",
      messageId: request.messageId, input: { message: request.message }, mode: "junior", resolvedMode: "junior", status: "complete", review: false,
      assignments: { junior: f.assignments.junior }, settingsRevision: 1, submittedBy: { role, username: `original-${role}` } });
    f.metadata.assistant_routing_request = original;
    if (refusal) {
      await assert.rejects(f.service.send("session-1", request, f.context), { code: refusal });
      assert.equal(f.metadata.assistant_routing_request, original, "a team member's old request is never sent on the owner's AI");
      assert.equal(f.sends.length, 0);
      return;
    }
    await f.service.send("session-1", request, f.context);
    assert.equal(f.sends[0].selection.engineId, "codex");
    assert.equal(f.state().submittedBy.username, "original-owner");
    assert.equal(f.state().admissionRequired, undefined);
  });
}

for (const actorFields of [{}, { submittedBy: null }]) {
  test(`a migrated request with ${Object.hasOwn(actorFields, "submittedBy") ? "null" : "missing"} actor cannot borrow the signed-in retry user's identity`, async (t) => {
    const actors = [];
    const f = await fixture(t, { mode: "junior" }, {
      resolveAssistantUser: async (actor) => {
        actors.push(actor);
        if (!actor?.username) throw Object.assign(new Error("The submitting user is unavailable. Cancel and send a new request."), {
          code: "vibe64_assistant_actor_unavailable"
        });
        return actor;
      }
    });
    const original = JSON.stringify({ schemaVersion: 8, delivery: "failed", stage: null, workflow: false, admissionRequired: true, workflowEngineId: "codex",
      messageId: request.messageId, input: { message: request.message }, mode: "junior", resolvedMode: "junior", status: "complete", review: false,
      assignments: { junior: f.assignments.junior }, settingsRevision: 1, ...actorFields });
    f.metadata.assistant_routing_request = original;
    await assert.rejects(f.restart().send("session-1", request, f.context), { code: "vibe64_assistant_actor_unavailable" });
    assert.equal(actors.length, 1);
    assert.equal(actors[0]?.username, undefined);
    assert.equal(f.metadata.assistant_routing_request, original, "Refusal preserves the old request evidence");
    assert.equal(f.sends.length, 0);
    assert.equal(f.helperCalls(), 0);

    await f.service.cancel("session-1", f.context);
    await f.service.send("session-1", { ...request, messageId: "new-owner-request" }, f.context);
    assert.equal(f.sends.length, 1, "An explicit new request can use its authenticated sender");
    assert.equal(f.state().submittedBy.username, "owner");
  });
}

test("standalone admission can retry a migrated request without a signed-in actor", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.context.vibe64User = null;
  f.metadata.assistant_routing_request = JSON.stringify({ schemaVersion: 8, delivery: "failed", stage: null, workflow: false, admissionRequired: true, workflowEngineId: "codex",
    messageId: request.messageId, input: { message: request.message }, mode: "junior", resolvedMode: "junior", status: "complete", review: false,
    assignments: { junior: f.assignments.junior }, settingsRevision: 1, submittedBy: null });
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().submittedBy, null);
  assert.equal(f.state().admissionRequired, undefined);
});

test("a migrated uncertain request can inspect admission without authorizing fresh inference", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.metadata.assistant_routing_request = JSON.stringify({ schemaVersion: 8, delivery: "uncertain", stage: null, workflow: false, admissionRequired: true, workflowEngineId: "codex",
    messageId: request.messageId, input: { message: request.message }, mode: "junior", resolvedMode: "junior", status: "complete", review: false,
    assignments: { junior: f.assignments.junior }, attemptedMessageId: request.messageId, threadId: "retained-thread", settingsRevision: 1 });
  f.agent.resolveAssistantPurpose = async () => { throw new Error("No inference admission should run for receipt inspection"); };
  f.agent.inspectMessageAdmission = async (_id, input) => {
    assert.equal(input.threadId, "retained-thread");
    return { admission: "accepted", turnId: "original-turn" };
  };
  assert.equal((await f.service.send("session-1", request, f.context)).delivered, true);
  assert.equal(f.sends.length, 0);
  assert.equal(f.state().turnId, "original-turn");
  assert.equal(f.state().admissionRequired, true);
});

test("a legacy explicit goal retains its model when the current configured coder differs", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.metadata.assistant_routing_goal = JSON.stringify({ mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
    objective: "Implement validation", status: "active" });
  await f.configuration.write({ owner: { ...f.assignments, junior: f.assignments.senior }, nonOwner: {} }, 1);
  const prepared = await f.service.prepareGoal("session-1", { action: "resume" }, f.context);
  assert.equal(prepared.pinned.selection.modelId, "deepseek-flash");
});

test("an uncertain request inspects its receipt while native work is still active", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission/);
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted", turnId: "turn-1" });
  assert.equal((await f.service.send("session-1", request, f.context)).delivered, true);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().status, "working");
});

test("malformed plan status is an actionable error, never inferred completion", async t => {
  const f = await fixture(t);
  await writeFile(workPlanPath(f.context), "# Missing status\n- [x] Work");
  await assert.rejects(readWorkPlan(f.context), /state upgrade/);
});

for (const mode of ["auto", "senior", "junior"]) {
  test(`outside a chat whose plans run passes, explicit Deslop uses the configured Plan model directly from ${mode} without review`, async (t) => {
    const f = await lessonFixture(t, { mode });
    const preferences = f.metadata.assistant_routing;
    await f.service.send("session-1", { ...request, message: "  DESLOP! " }, f.context);
    assert.equal(f.helperCalls(), 0);
    assert.equal(f.state().task, "deslop");
    assert.equal(f.state().review, false);
    assert.equal(f.sends[0].selection.modelId, "gpt-6-astra");
    assert.equal(f.sends[0].input.genesisTask, "deslop");
    assert.equal(f.sends[0].input.automaticGenesisTask, undefined, "the person asked for Deslop");
    assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "deslop");
    assert.match(f.sends[0].input.message, /You may edit code for behavior-preserving cleanup/);
    assert.doesNotMatch(f.sends[0].input.message, /Only the designated working plan file may be written|VERY DETAILED/);
    assert.equal((await readWorkPlan(f.context)).status, "active", "independent cleanup does not reopen planning");
    assert.equal(f.metadata.assistant_routing, preferences);
    // A pass request (passes out of plans, 26 Dec 2026): it drives its own Genesis run and works no plan of the chat's.
    assert.equal(f.state().passRun.pass, "deslop");
    assert.deepEqual([f.state().workPlan, f.state().planInvolved], [null, false]);
  });
}

test("the Deslop button uses the configured planner despite a conversation's Junior override", async (t) => {
  const f = await lessonFixture(t, { mode: "junior" });
  const saved = await f.configuration.read();
  await f.configuration.write({ ...saved, owner: { ...saved.owner, senior: { ...f.assignments.senior, modelId: "gpt-6-sol" } } }, saved.revision);
  f.metadata.assistant_routing = JSON.stringify({ mode: "junior", override: f.assignments.junior });
  await f.service.send("session-1", { ...request, genesisTask: "deslop", message: "Deslop commit abc123." }, f.context);
  assert.equal(f.sends[0].selection.modelId, "gpt-6-sol", "Deslop follows the saved Plan assignment, not a hard-coded model");
  assert.equal(f.helperCalls(), 0);
});

test("Deslop refuses an unavailable or tool-less Senior model instead of falling back to Junior", async (t) => {
  const f = await lessonFixture(t, { mode: "junior" });
  f.connections.set("codex:openai", { available: false, current: null, history: [] });
  await assert.rejects(f.service.send("session-1", { ...request, message: "Deslop" }, f.context), /unavailable/);
  assert.equal(f.sends.length, 0);
  f.connections.delete("codex:openai");
  f.catalog.modelProviders[0].models[0].capabilities = { toolcall: false };
  await assert.rejects(f.service.send("session-1", { ...request, message: "Deslop" }, f.context), /cannot perform/);
  assert.equal(f.sends.length, 0);
});

test("Deslop is never steered into a running coder or an unfinished goal", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.agent.sessionState = async () => ({ turn: { active: true } });
  await assert.rejects(f.service.send("session-1", { ...request, message: "Deslop", submissionKind: "steer" }, f.context), /own turn/);
  assert.equal(f.sends.length, 0);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.readGoal = async () => ({ goal: { status: "active" } });
  await assert.rejects(f.service.send("session-1", { ...request, message: "Deslop" }, f.context), /current goal/);
  assert.equal(f.sends.length, 0);
});

test("a new message refused before admission is a definite not-sent rejection that names the Goal controls", async (t) => {
  let busy = false;
  const f = await fixture(t, { mode: "junior" }, { beforeExclusive() {
    if (busy) throw Object.assign(new Error("Another assistant operation is starting. Try again in a moment."),
      { code: "vibe64_agent_write_mode_busy", statusCode: 409, retryable: true });
  } });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.readGoal = async () => ({ status: "available", goal: { status: "paused" } });
  const metadata = structuredClone(f.metadata);
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "deslop-during-goal", message: "deslop" }, f.context), {
    code: "vibe64_assistant_goal_deslop_blocked", statusCode: 409, delivery: "not-sent",
    message: "Deslop can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send Deslop again."
  });
  assert.deepEqual(f.metadata, metadata, "the refusal records no routing request");
  f.agent.readGoal = async () => ({ status: "available", goal: null });
  busy = true;
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "while-busy" }, f.context), {
    code: "vibe64_agent_write_mode_busy", statusCode: 409, delivery: "not-sent"
  });
  busy = false;
  assert.equal(f.sends.length, 0);
  // A failure after a delivery attempt stays uncertain: it may have reached the AI.
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "attempted" }, f.context), (error) => {
    assert.match(error.message, /Lost admission/);
    assert.equal(error.delivery, undefined);
    return true;
  });
});

for (const [message, scope] of [
  ["UI pass", "Run the UI pass on the changes the current task made."],
  ["UI pass: the bookings pages", "Run the UI pass on this section of the app: the bookings pages."],
  ["UI pass: the whole app", "Run the UI pass on the whole app."]
]) {
  for (const mode of ["auto", "senior", "junior"]) {
    test(`in a lesson, "${message}" from ${mode} runs Genesis's ui-pass task on the configured Senior model with its scope as the request`, async (t) => {
      // With automatic save on, an explicit UI pass still runs alone, with no pass after it.
      const f = await lessonFixture(t, { mode, ...AUTO_SAVE_ON });
      const preferences = f.metadata.assistant_routing;
      await f.service.send("session-1", { ...request, message }, f.context);
      assert.equal(f.helperCalls(), 0);
      assert.equal(f.state().task, "ui-pass");
      assert.equal(f.state().review, false);
      assert.equal(f.sends[0].selection.modelId, "gpt-6-astra");
      assert.equal(f.sends[0].input.genesisTask, "ui-pass");
      assert.equal(f.sends[0].input.displayMessage, message);
      assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "ui_pass");
      assert.match(f.sends[0].input.message, /Perform the UI pass directly using the project's UI pass guidance/);
      assert.ok(f.sends[0].input.message.endsWith(`\n\n${scope}`), f.sends[0].input.message);
      assert.doesNotMatch(f.sends[0].input.message, /Only the designated working plan file may be written|VERY DETAILED/);
      assert.equal((await readWorkPlan(f.context)).status, "active", "a UI pass does not reopen planning");
      assert.equal(f.metadata.assistant_routing, preferences);
      // A pass request (passes out of plans, 26 Dec 2026): its Genesis run's request is its scope, and it has no plan.
      assert.deepEqual(f.passRun.calls.filter(([name]) => name === "start").map(([, input]) => input.request), [scope]);
      assert.equal(f.state().passRun.pass, "ui-pass");
      assert.deepEqual([f.state().workPlan, f.state().planInvolved], [null, false]);
    });
  }
}

test("a UI pass from Custom runs Genesis's ui-pass task on the Custom model", async (t) => {
  const f = await lessonFixture(t, null);
  const selection = { ...f.assignments.senior, modelId: "gpt-6-sol", variantId: "low" };
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: selection, ...AUTO_SAVE_ON });
  await f.service.send("session-1", { ...request, message: "UI pass: the bookings pages" }, f.context);
  assert.equal(f.helperCalls(), 0);
  assert.equal(f.state().task, "ui-pass");
  assert.equal(f.sends[0].selection.modelId, "gpt-6-sol");
  assert.equal(f.sends[0].input.genesisTask, "ui-pass");
  assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "custom");
  assert.ok(f.sends[0].input.message.endsWith("Run the UI pass on this section of the app: the bookings pages."), f.sends[0].input.message);
  await f.service.afterTurn("session-1", completion(), f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.notices.size, 0);
});

test("a UI pass refuses an unavailable or tool-less Senior model instead of falling back to Junior", async (t) => {
  const f = await lessonFixture(t, { mode: "junior", ...AUTO_SAVE_ON });
  f.connections.set("codex:openai", { available: false, current: null, history: [] });
  await assert.rejects(f.service.send("session-1", { ...request, message: "UI pass" }, f.context), /unavailable/);
  assert.equal(f.sends.length, 0);
  f.connections.delete("codex:openai");
  f.catalog.modelProviders[0].models[0].capabilities = { toolcall: false };
  await assert.rejects(f.service.send("session-1", { ...request, message: "UI pass" }, f.context), /cannot perform/);
  assert.equal(f.sends.length, 0);
});

test("a UI pass with uncertain admission retains its task and checks the receipt without resending", async (t) => {
  const f = await lessonFixture(t);
  f.failAdmission();
  const input = { ...request, message: "UI pass: the whole app" };
  await assert.rejects(f.service.send("session-1", input, f.context), /Lost admission/);
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted", turnId: "turn-1" });
  await f.restart().send("session-1", input, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().task, "ui-pass");
  assert.equal(f.state().status, "working");
});

test("a UI pass sent as genesisTask goes to Genesis verbatim with the configured planner despite a Junior override", async (t) => {
  const f = await lessonFixture(t, { mode: "junior" });
  const saved = await f.configuration.read();
  await f.configuration.write({ ...saved, owner: { ...saved.owner, senior: { ...f.assignments.senior, modelId: "gpt-6-sol" } } }, saved.revision);
  f.metadata.assistant_routing = JSON.stringify({ mode: "junior", override: f.assignments.junior });
  // Run in Passes sends the run's request as Genesis wrote it; Genesis recognises only its own requests as the pass.
  for (const message of ["UI pass the whole app.", "UI pass: the changes since commit abc1234, judged against the whole app."]) {
    await f.service.send("session-1", { ...request, messageId: `ui-${f.sends.length}`, genesisTask: "ui-pass", message }, f.context);
    const sent = f.sends.at(-1);
    assert.equal(sent.selection.modelId, "gpt-6-sol");
    assert.equal(sent.input.genesisTask, "ui-pass");
    assert.ok(sent.input.message.endsWith(`\n\n${message}`), sent.input.message);
    await f.service.afterTurn("session-1", completion(`turn-${f.sends.length}`), f.context);
    // Each run is Genesis's pass run, open until it ends: the person abandons this one before the next.
    await f.passRun.abandon(f.context, { pass: "ui-pass", reason: "The next run." });
  }
  assert.equal(f.sends.length, 2);
  assert.equal(f.helperCalls(), 0);
});

test("a UI pass is never steered into a running coder or an unfinished goal", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  f.agent.sessionState = async () => ({ turn: { active: true } });
  await assert.rejects(f.service.send("session-1", { ...request, message: "UI pass", submissionKind: "steer" }, f.context), {
    code: "vibe64_assistant_routing_ui_pass_turn_active",
    message: "UI pass uses the Senior model in its own turn. Finish or stop the current turn, then send UI pass again."
  });
  assert.equal(f.sends.length, 0);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.readGoal = async () => ({ goal: { status: "active" } });
  await assert.rejects(f.service.send("session-1", { ...request, message: "UI pass: the whole app" }, f.context), {
    code: "vibe64_assistant_goal_ui_pass_blocked", delivery: "not-sent",
    message: "UI pass can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send UI pass again."
  });
  assert.equal(f.sends.length, 0);
});

test("in a lesson, Run in the Passes list sends Genesis's pass in its own Senior turn, as the person's message", async (t) => {
  // With automatic save on, a pass still runs alone, with no pass after it.
  const f = await lessonFixture(t, { mode: "junior", ...AUTO_SAVE_ON });
  const message = "Quality pass the whole app.";
  await f.service.send("session-1", { ...request, genesisTask: "quality-pass", message }, f.context);
  assert.equal(f.helperCalls(), 0);
  assert.equal(f.state().task, "quality-pass");
  assert.equal(f.state().review, false);
  assert.equal(f.sends[0].selection.modelId, "gpt-6-astra", "the configured Senior model, not the Junior chat's");
  assert.equal(f.sends[0].input.genesisTask, "quality-pass");
  assert.equal(f.sends[0].input.automaticGenesisTask, undefined, "the person asked for the pass");
  assert.equal(f.sends[0].input.displayMessage, message);
  assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "pass");
  assert.match(f.sends[0].input.message, /^\[Vibe64 role: Senior\.[^]*\nPerform the pass this request names directly/u);
  assert.ok(f.sends[0].input.message.endsWith(`\n\n${message}`), f.sends[0].input.message);
  await f.service.afterTurn("session-1", completion(), f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.notices.size, 0, "no pass starts after a pass");
});

test("in a lesson, Genesis's Master pass request runs in its own Senior turn, or Genesis's reason when it cannot run", async (t) => {
  const f = await lessonFixture(t, { mode: "junior", ...AUTO_SAVE_ON });
  const reason = "This Genesis source (genesis-compiler 1.10.21) has no Master pass.";
  const master = f.genesis.master;
  f.genesis.master = { ...master, unavailable: reason, passes: [], runs: [] };
  const message = "Master pass (Security pass, Deslop) the whole app.";
  await assert.rejects(f.service.send("session-1", { ...request, genesisTask: "master-pass", message }, f.context), {
    code: "vibe64_assistant_routing_pass_unavailable", delivery: "not-sent", message: reason
  });
  assert.equal(f.sends.length, 0);
  f.genesis.master = master;
  await f.service.send("session-1", { ...request, genesisTask: "master-pass", message }, f.context);
  // Genesis's queue of the passes it names; its first pass is the request (passes out of plans, 26 Dec 2026).
  assert.equal(f.state().task, "security-pass");
  assert.equal(f.state().passRun.master, true);
  assert.equal(f.sends[0].input.genesisTask, "security-pass");
  assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "pass");
  assert.ok(f.sends[0].input.message.endsWith(`\n\n${message}`), f.sends[0].input.message);
});

// The operator, 23 Dec 2026: the person starts a Master pass from the screen. Passes' Run of every pass, or its Master
// pass, sends Genesis's Master pass request with genesisTask master-pass, as Colleague does; typing "Master pass" in the
// chat is the same request, with Genesis's own run request (since its last completed run when it has one). Any other
// message that mentions "master" stays an ordinary request.
test("Passes' Master pass and a typed Master pass are both Genesis's Master pass request, followed as one; other words about master are not", async (t) => {
  const sinceRun = { id: "since-last", label: "Since last completed (abc1234, 2 commits)", commit: "abc1234", commitsSince: 2,
    request: "Master pass: the changes since commit abc1234, judged against the whole app." };
  const sent = async (input, setup = () => {}) => {
    const f = await fixture(t, { mode: "senior" });
    setup(f);
    await f.service.send("session-1", { ...request, ...input }, f.context);
    return f;
  };
  // Passes' Run, as Colleague sends it.
  // Both are Genesis's queue of the Master pass's passes, verified at its end, whose first pass is the request (passes out
  // of plans, 26 Dec 2026); Genesis's whole run reads every file, so the message adds nothing.
  const fromPasses = await sent({ genesisTask: "master-pass", passRun: "whole", message: "Master pass the whole app." });
  const first = GENESIS_MASTER_PASS.passes[0];
  assert.equal(fromPasses.state().task, first);
  assert.equal(fromPasses.state().passRun.master, true);
  assert.equal(fromPasses.sends[0].input.genesisTask, first);
  assert.ok(fromPasses.sends[0].input.message.endsWith("\n\nMaster pass the whole app."), fromPasses.sends[0].input.message);
  // Typed: the same request, the chat showing the person's own words.
  for (const [message, expected, since] of [
    ["Master pass", "Master pass the whole app.", false],
    ["run a master pass.", "Master pass the whole app.", false],
    ["/master-pass", "Master pass the whole app.", false],
    ["Master pass", sinceRun.request, true],
    ["Run the Master pass on the whole app", "Master pass the whole app.", true],
    ["Master pass the whole app.", "Master pass the whole app.", true]
  ]) {
    const f = await sent({ message }, (fx) => {
      if (since) fx.genesis.master = { ...fx.genesis.master, lastRun: "2026-12-20T10:00:00.000Z", runs: [...fx.genesis.master.runs, sinceRun] };
    });
    assert.equal(f.state().task, first, message);
    assert.equal(f.state().passRun.master, true, message);
    assert.equal(f.passRun.calls.find(([name]) => name === "queueAdd")[1].scope, expected === sinceRun.request ? "since-last" : "whole", message);
    assert.equal(f.state().input.genesisTask, first, message);
    assert.equal(f.state().input.message, expected, message);
    assert.equal(f.sends[0].input.genesisTask, first, message);
    assert.equal(f.sends[0].input.displayMessage, message, message);
    assert.ok(f.sends[0].input.message.endsWith(`\n\n${expected}`), f.sends[0].input.message);
  }
  // A typed Master pass the Genesis serving the project can't run is refused with Genesis's reason, unsent.
  const reason = "This Genesis source (genesis-compiler 1.10.21) has no Master pass.";
  const unavailable = await fixture(t, { mode: "senior" });
  unavailable.genesis.master = { ...unavailable.genesis.master, unavailable: reason, passes: [], runs: [] };
  await assert.rejects(unavailable.service.send("session-1", { ...request, message: "Master pass" }, unavailable.context), {
    code: "vibe64_assistant_routing_pass_unavailable", delivery: "not-sent", message: reason
  });
  // Other words about master are an ordinary request.
  for (const message of ["Is the master branch up to date?", "Explain the Master pass", "What does a master pass do?",
    "Merge master pass fixes into the docs", "Master pass ideas for later: speed first"]) {
    const f = await sent({ message });
    assert.equal(f.state()?.task, undefined, message);
    assert.equal(f.state()?.passRun, undefined, message);
    assert.equal(f.sends[0]?.input.genesisTask, undefined, message);
  }
});

// A pass commits its own work as Genesis's deep run says (pass-deep.txt, the Master pass's SKILL.md), never pushing or
// deploying; Deslop and the UI pass keep their own rule.
test("a pass's Senior turn commits its own work, never pushing or deploying, and Deslop still does not commit", async (t) => {
  const f = await lessonFixture(t, { mode: "junior", ...AUTO_SAVE_ON });
  await f.service.send("session-1", { ...request, genesisTask: "master-pass", message: "Master pass (Security pass, Deslop) the whole app." }, f.context);
  const commits = "Commit your own work as this pass's deep run says, in small commits of one item or concern each, and leave none of it uncommitted. Never push or deploy.";
  assert.ok(f.sends[0].input.message.includes(commits), f.sends[0].input.message);
  assert.doesNotMatch(f.sends[0].input.message, /Do not commit/u);
  const deslop = await lessonFixture(t, { mode: "junior" });
  await deslop.service.send("session-1", { ...request, genesisTask: "deslop", message: "Deslop the whole app." }, deslop.context);
  assert.match(deslop.sends[0].input.message, /Do not commit, push or deploy\./u);
});

test("a pass is refused politely while a turn or goal runs, and a task Genesis does not list as a pass is never sent", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const input = { ...request, genesisTask: "quality-pass", message: "Quality pass the whole app." };
  f.agent.sessionState = async () => ({ turn: { active: true } });
  await assert.rejects(f.service.send("session-1", input, f.context), {
    code: "vibe64_assistant_routing_pass_turn_active", delivery: "not-sent",
    message: "Quality pass uses the Senior model in its own turn. Finish or stop the current turn, then send Quality pass again."
  });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.agent.readGoal = async () => ({ goal: { status: "active" } });
  await assert.rejects(f.service.send("session-1", input, f.context), { code: "vibe64_assistant_goal_pass_blocked", delivery: "not-sent" });
  f.agent.readGoal = async () => ({ goal: null });
  // Review is a pass now; program and work are Genesis tasks that are not.
  for (const genesisTask of ["program", "work", "no-such-pass"]) {
    await assert.rejects(f.service.send("session-1", { ...input, genesisTask }, f.context), {
      code: "vibe64_assistant_routing_pass_unknown", delivery: "not-sent"
    }, genesisTask);
  }
  assert.equal(f.sends.length, 0);
});

// Genesis offers each pass two runs, both reading every file: the whole app, and the changes since it last completed.
// Several passes take one of them each (the whole app for a pass never completed); no run is called deep any more.
test("several passes run over the whole app or since each last completed, in Genesis's order; deep is refused, unsent", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.genesis.passes = f.genesis.passes.map((pass) => pass.id === "security-pass"
    ? { ...pass, lastRun: "2026-12-01T10:00:00Z", runs: deepPassRuns(pass, { commit: "abc1234", commitsSince: 4 }) }
    : { ...pass, runs: deepPassRuns(pass) });
  const several = { ...request, passes: ["deslop", "security-pass"], message: "Run Security pass and Deslop since their last completed run." };
  await assert.rejects(f.service.send("session-1", { ...several, passRun: "deep" }, f.context), {
    code: "vibe64_assistant_routing_pass_run_invalid", delivery: "not-sent", message: "Choose Whole app or Since last completed."
  });
  assert.equal(f.sends.length, 0);
  // Each pass is a request of its own (passes out of plans, 26 Dec 2026): Genesis's queue, in its order, starts the first,
  // each since it last ran (Genesis reads the whole app for one never completed).
  await f.service.send("session-1", { ...several, passRun: "since-last" }, f.context);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.passRun.calls.find(([name]) => name === "queueAdd")[1],
    { passes: ["security-pass", "deslop"], scope: "since-last", verify: "end", request: several.message });
  assert.equal(f.state().task, "security-pass");
  assert.doesNotMatch(f.sends[0].input.message, /one after another/u);
});

// Passes' "Read every file again" (the whole run) is Genesis's whole run, which reads every file even where the pass was
// done before; Since it last ran is Genesis's since-last run (passes out of plans, 26 Dec 2026). The message adds nothing.
test("Read every file again starts Genesis's whole run, one pass or several; Since it last ran its since-last run", async (t) => {
  const runs = (f) => { f.genesis.passes = f.genesis.passes.map((pass) => ({ ...pass,
    runs: deepPassRuns(pass, pass.id === "deslop" ? { commit: "abc1234", commitsSince: 2 } : null) })); };
  const scopes = (f) => f.passRun.calls.filter(([name]) => ["start", "queueAdd"].includes(name)).map(([, input]) => input.scope);
  const several = await fixture(t, { mode: "senior" });
  runs(several);
  await several.service.send("session-1", { ...request, passes: ["deslop", "security-pass"], passRun: "whole",
    message: "Run Security pass and Deslop on the whole app." }, several.context);
  assert.deepEqual(scopes(several), ["whole"]);
  const one = await fixture(t, { mode: "senior" });
  runs(one);
  await one.service.send("session-1", { ...request, genesisTask: "deslop", passRun: "whole", message: "Deslop the whole app." }, one.context);
  assert.deepEqual(scopes(one), [{ kind: "whole" }]);
  assert.doesNotMatch(one.sends[0].input.message, /--every-file/u);
  const since = await fixture(t, { mode: "senior" });
  runs(since);
  await since.service.send("session-1", { ...request, genesisTask: "deslop", passRun: "since-last", message: "Deslop the whole app." }, since.context);
  assert.deepEqual(scopes(since), [{ kind: "since-last" }]);
});

test("a pass the Genesis serving the project cannot run is refused by name with Genesis's reason, a typed Deslop too", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const reason = "This Genesis source (genesis-compiler 1.10.15) cannot run passes.";
  f.genesis.unavailable = reason;
  f.genesis.passes = f.genesis.passes.map((pass) => ({ ...pass, unavailable: reason, runs: [] }));
  await assert.rejects(f.service.send("session-1", { ...request, genesisTask: "deslop", message: "Deslop the whole app." }, f.context), {
    code: "vibe64_assistant_routing_pass_unavailable", delivery: "not-sent", message: reason
  });
  // A typed Deslop starts Genesis's pass run too (passes out of plans, 26 Dec 2026), so it is refused the same way.
  await assert.rejects(f.service.send("session-1", { ...request, message: "Deslop" }, f.context), {
    code: "vibe64_assistant_routing_pass_unavailable", delivery: "not-sent", message: reason
  });
  assert.equal(f.sends.length, 0);
});

test("a question about the UI pass is ordinary chat, not a UI pass", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", { ...request, message: "What does the UI pass change?" }, f.context);
  assert.equal(f.state().task, undefined);
  assert.equal(f.sends[0].input.genesisTask, undefined);
  assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "senior");
});

test("Deslop with uncertain admission retains its task and checks the receipt without resending", async (t) => {
  const f = await lessonFixture(t);
  f.failAdmission();
  const input = { ...request, message: "Deslop" };
  await assert.rejects(f.service.send("session-1", input, f.context), /Lost admission/);
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted", turnId: "turn-1" });
  await f.restart().send("session-1", input, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().task, "deslop");
  assert.equal(f.state().status, "working");
});

test("Deslop with uncertain admission keeps its task, checks the receipt without resending, and makes no plan", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  f.failAdmission();
  const input = { ...request, message: "Deslop" };
  await assert.rejects(f.service.send("session-1", input, f.context), /Lost admission/);
  f.agent.inspectMessageAdmission = async () => ({ admission: "accepted", turnId: "turn-1" });
  await f.restart().send("session-1", input, f.context);
  assert.equal(f.sends.length, 1);
  assert.deepEqual([f.state().task, f.state().status], ["deslop", "working"]);
  assert.equal(await readWorkPlan(f.context), null, "a pass never makes a plan");
});

test("a finished turn identifies steering rejected before admission for same-message send recovery", async t => {
  const f = await fixture(t, { mode: "junior" });
  f.agent.sessionState = async () => ({ turn: { active: false, state: "completed" } });
  const input = { ...request, messageId: "finished-turn-steer", submissionKind: "steer" };
  const originalInput = structuredClone(input);
  const originalMetadata = structuredClone(f.metadata);
  await assert.rejects(f.service.send("session-1", input, f.context), {
    code: "conversation_steer_turn_finished", statusCode: 409, delivery: "not-sent",
    message: "That turn has finished. Send this as a new request."
  });
  assert.deepEqual(input, originalInput);
  assert.deepEqual(f.metadata, originalMetadata, "a definite rejection creates no routing request or native receipt");
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
  assert.equal(await f.service.inspectDelivery("session-1", { messageId: input.messageId }, f.context), null);
  await f.service.send("session-1", { ...input, submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].input.messageId, input.messageId);
});

test("stopped or unverified inactive turns do not authorize automatic steering recovery", async t => {
  const f = await fixture(t, { mode: "junior" });
  for (const state of ["cancelled", "interrupted", "failed", undefined]) {
    f.agent.sessionState = async () => ({ turn: { active: false, state } });
    await assert.rejects(f.service.send("session-1", { ...request, submissionKind: "steer" }, f.context), {
      code: "conversation_not_steerable", delivery: "not-sent"
    });
  }
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
});

test("Codex result projection preserves the completion reason for steering recovery", async t => {
  const f = await fixture(t, { mode: "junior" });
  const provider = createCodexSessionAgentProvider({ controller: {} });
  for (const runState of ["completed", "cancelled", "interrupted", "failed", "timed_out", ""]) {
    // Native Codex uses idle for every terminal state. Only runState proves
    // successful completion; a retained provider status must not override Stop.
    f.agent.sessionState = () => provider.projectConversationResult("sessionState", async () => ({
      ok: true,
      codexAgentTurn: { active: false, turnId: "turn-1", threadId: "thread-1",
        state: "idle", status: "completed", runState }
    }));
    const input = { ...request, messageId: `codex-terminal-${runState || "unknown"}`, submissionKind: "steer" };
    await assert.rejects(f.service.send("session-1", input, f.context), {
      code: runState === "completed" ? "conversation_steer_turn_finished" : "conversation_not_steerable",
      delivery: "not-sent"
    });
    assert.equal(f.sends.length, 0);
    assert.equal(await f.service.inspectDelivery("session-1", { messageId: input.messageId }, f.context), null);
  }
  await f.service.send("session-1", { ...request, messageId: "codex-terminal-completed" }, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].input.messageId, "codex-terminal-completed");
});

test("a member cannot steer or send to an active main chat turn", async (t) => {
  const f = await fixture(t, { mode: "auto" });
  f.agent.sessionState = async () => ({ turn: { active: true } });
  f.context.vibe64User = { role: "member", username: "collaborator" };
  for (const submissionKind of ["steer", undefined]) {
    await assert.rejects(f.service.send("session-1", { ...request, submissionKind }, f.context),
      { code: "vibe64_assistant_owner_required" });
  }
  assert.equal(f.helperCalls(), 0);
  assert.equal(f.sends.length, 0);
  f.context.vibe64User = { role: "owner", username: "owner" };
  await f.service.send("session-1", { ...request, submissionKind: "steer" }, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.helperCalls(), 0);
});

for (const message of ["Explain the current design.", "deslop", "UI pass"]) {
  test(`Custom keeps the exact selection without configured roles: ${message}`, async (t) => {
    const f = await fixture(t, null);
    const selection = { ...f.assignments.senior, modelId: "gpt-6-sol", variantId: "low" };
    f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: selection });
    await f.configuration.write({ owner: { senior: null, junior: null, router: null, quickHelper: null }, nonOwner: {} }, 1);
    const result = await f.service.send("session-1", { ...request, message }, f.context);
    assert.equal(result.delivered, true, JSON.stringify(result));
    assert.equal(f.helperCalls(), 0);
    assert.equal(f.sends[0].selection.modelId, "gpt-6-sol");
    assert.equal(f.sends[0].selection.variantId, "low");
    assert.equal(f.sends[0].input.turnMetadata.assistantRouting.resolvedMode, "custom");
    assert.equal(f.state().review, false);
    await f.service.afterTurn("session-1", completion(), f.context);
    assert.equal(f.sends.length, 1);
  });
}

test("a team member's main chat Custom model waits for the owner's approval", async (t) => {
  const f = await fixture(t, null);
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.senior });
  await assert.rejects(f.service.send("session-1", request, { ...f.context, vibe64User: { role: "member", username: "member" } }),
    { code: "vibe64_main_chat_approval_required" });
  assert.equal(f.sends.length, 0);
});

for (const role of ["senior", "junior"]) {
  for (const planStatus of ["absent", "active", "completed"]) {
    test(`explicit ${role} greeting ignores a ${planStatus} plan and never schedules review`, async t => {
      const f = await fixture(t, undefined, { readyPlan: false });
      if (planStatus !== "absent") {
        await mkdir(path.dirname(workPlanPath(f.context)), { recursive: true });
        await publishPlanFixture(f.context, planDocument(planStatus));
      }
      const before = await readWorkPlan(f.context);
      f.router.respond = async () => ({ ok: true,
        text: JSON.stringify({ mode: role === "junior" ? "senior" : "junior" }) });
      await f.service.send("session-1", { ...request, message: `${role} developer: say "hello"` }, f.context);
      assert.equal(f.state().resolvedMode, role, "an explicit address overrides the classifier's suggested role");
      // In Auto the request checks that Senior can run a plan's Review and Deslop; it schedules nothing.
      assert.equal(f.state().review, true);
      assert.equal(f.sends[0].selection.modelId, f.assignments[role].modelId);
      await f.service.afterTurn("session-1", completion(), f.context);
      assert.equal(f.sends.length, 1);
      assert.deepEqual(await readWorkPlan(f.context), before);
    });
  }
  for (const reason of ["review"]) {
    test(`explicit ${role} ${reason} does not schedule a follow-up`, async t => {
      const f = await fixture(t, undefined, { readyPlan: false });
      f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior" }) });
      await f.service.send("session-1", { ...request, message: `${role}, ${reason} your changes` }, f.context);
      assert.equal(f.state().resolvedMode, role);
      assert.equal(f.sends[0].selection.modelId, f.assignments[role].modelId);
      // Auto picks only the model (the owner, 22 Dec 2026): the request is the level's own, with its direct words.
      assert.match(f.sends[0].input.message, /You may edit application files when requested/);
      await f.service.afterTurn("session-1", completion(), f.context);
      assert.equal(f.sends.length, 1);
    });
  }
}

test("Router gets only the last three visible messages, preserving their order and excluding private output", async t => {
  const f = await fixture(t);
  f.context.runtime.store.readConversationTail = async () => [
    { user: { text: "Old request" }, messages: [{ role: "assistant", text: "Old answer" }] },
    { user: { text: "Recent request" }, messages: [{ role: "thinking", text: "SECRET" }, { role: "assistant", text: "Recent answer" }] },
    { user: { text: "Latest request" }, messages: [{ role: "tool", text: "TOOL SECRET" }] }
  ];
  f.agent.startEphemeralConversationTurn = async (_scope, input) => {
    const data = JSON.parse(input.message.slice(input.message.indexOf("\n") + 1));
    assert.deepEqual(data.messages, [
      { role: "user", text: "Recent request" }, { role: "assistant", text: "Recent answer" }, { role: "user", text: "Latest request" }
    ]);
    assert.equal(data.message, "Yes, implement it.");
    assert.doesNotMatch(input.message, /SECRET|Old request|Old answer/);
    return { ok: true, runId: "helper-turn-1" };
  };
  await f.service.send("session-1", request, f.context);
});

test("a cancelled uncertain request permits new work on a changed assistant without replaying the old request", async t => {
  const f = await fixture(t, { mode: "junior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/);
  const attempted = f.state().attemptedMessageId;
  await f.service.cancel("session-1", f.context, { waitForCleanup: true, expectedMessageId: request.messageId });
  assert.equal(f.state().delivery, "uncertain");
  assert.equal(f.state().attemptedMessageId, attempted);
  const nextRequest = { ...request, messageId: "new-request" };
  await assert.rejects(f.service.send("session-1", nextRequest, f.context), /Resolve or cancel/,
    "Stop alone does not clear uncertain delivery on the same assistant");
  const next = { ...f.assignments.junior, modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "high" };
  assert.notEqual(f.state().deliverySelection.modelProviderId, next.modelProviderId);
  f.metadata.assistant_selection = JSON.stringify(next);
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: next });
  f.failAdmission(false);
  const result = await f.service.send("session-1", nextRequest, f.context);
  assert.equal(result.delivered, true);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends.filter(({ input }) => input.messageId === attempted).length, 1);
  assert.equal(f.sends[1].input.messageId, nextRequest.messageId);
  assert.equal(f.sends[1].selection.modelProviderId, "openai");
});

test("selection cancellation waits for live routing and reports retained cleanup failures", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => { started.resolve(); await finish.promise; throw new Error("Routing stopped"); };
  f.agent.stopEphemeralConversation = async () => { finish.resolve(); return { ok: true }; };
  f.agent.deleteEphemeralConversation = async () => ({ ok: false });
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, /helper could not be closed/);
  await started.promise;
  await assert.rejects(f.service.cancel("session-1", f.context,
    { waitForCleanup: true, expectedMessageId: request.messageId }), /helper could not be closed/);
  await rejected;
  assert.equal(f.state().helper.conversationId, "helper-1");
  assert.equal(f.state().stopped, true);
  assert.equal(f.sends.length, 0);
});

test("new requests cannot replace unconfirmed or still-owned handoffs", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  await f.service.send("session-1", request, f.context);
  for (const blocked of [
    { delivery: "uncertain" }, { delivery: "sending" },
    { delivery: "pending", attemptedMessageId: "review-attempt" },
    { delivery: "pending", helper: { conversationId: "owned-helper" } },
    { delivery: "pending", error: "" }
  ]) {
    f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), helper: null, attemptedMessageId: undefined,
      status: "working", error: "Not confirmed", ...blocked });
    await assert.rejects(f.service.send("session-1", { ...request, messageId: "replacement" }, f.context), /pending request/);
    assert.equal(f.sends.length, 1);
  }
});

test("a paused goal retains its tool when the main AI moved to another one", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const configuration = await f.configuration.read();
  await f.configuration.write({ owner: { ...f.assignments, ...openCodePair(f) }, nonOwner: {} }, 1);
  const pinned = { mode: "senior", workflowEngineId: "codex", selection: f.assignments.senior,
    configuration: { revision: configuration.revision, owner: configuration.owner }, objective: "Finish validation", status: "paused" };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  f.agent.readGoal = async () => ({ status: "available", goal: pinned });
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].selection.engineId, "codex");
});

test("a paused goal can inspect a rejected message after the main AI moved", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const configuration = await f.configuration.read();
  await f.configuration.write({ owner: { ...f.assignments, ...openCodePair(f) }, nonOwner: {} }, 1);
  const pinned = { mode: "senior", workflowEngineId: "codex", selection: f.assignments.senior,
    configuration: { revision: configuration.revision, owner: configuration.owner }, objective: "Finish validation", status: "paused" };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  f.agent.readGoal = async () => ({ status: "available", goal: pinned });
  let stateReads = 0;
  f.agent.sessionState = async () => ({ turn: { active: ++stateReads > 1 } });
  await assert.rejects(f.service.send("session-1", request, f.context), /current turn to finish/);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  const receipt = await f.service.inspectDelivery("session-1", { messageId: request.messageId }, f.context);
  assert.equal(receipt.status, "not-sent");
  assert.equal(f.sends.length, 0, "inspection never dispatches the rejected message");
});

test("a paused goal is explicitly repinned to a direct mode without native goal or selection writes", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  const pinned = { mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
    objective: "Finish validation", status: "paused", tokenBudget: 20000, tokensUsed: 5000 };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  const original = { ...f.metadata };
  f.agent.readGoal = async () => ({ status: "available", goal: { ...pinned } });
  const prepared = await f.service.prepareGoal("session-1", { action: "rebind", selection: f.assignments.senior, goal: pinned }, f.context);
  assert.equal(prepared.pinned.mode, "senior");
  const { selectionSource, ...selection } = f.assignments.senior;
  assert.deepEqual(prepared.pinned.selection, selection);
  for (const name of ["objective", "status", "tokenBudget", "tokensUsed"]) assert.equal(prepared.pinned[name], pinned[name]);
  assert.deepEqual(f.metadata, original, "only the selection writer commits the new routing pin");
  assert.equal(f.sends.length, 0);
  f.metadata.assistant_routing_goal = JSON.stringify(prepared.pinned);
  const resume = await f.service.prepareGoal("session-1", { action: "resume" }, f.context);
  assert.equal(resume.pinned.mode, "senior");
  assert.deepEqual(resume.pinned.selection, selection);
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends[0].selection.modelId, selection.modelId);
  f.metadata.assistant_routing_goal = JSON.stringify({ ...pinned, status: "active" });
  const active = await f.service.prepareGoal("session-1", { action: "rebind", selection: f.assignments.senior,
    goal: { ...pinned, status: "active" } }, f.context);
  assert.equal(active.pinned.status, "active");
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  await assert.rejects(f.service.prepareGoal("session-1", { action: "rebind", selection: f.assignments.junior, goal: pinned }, f.context), /selected model changed/);
});

test("a native paused goal without a routing pin can select Junior without native goal changes", async (t) => {
  const f = await fixture(t, { mode: "junior" });
  const goal = { status: "paused", objective: "Finish validation", tokenBudget: 20000, tokensUsed: 5000 };
  const before = { ...f.metadata };
  f.metadata.assistant_routing_goal = JSON.stringify({ status: "active", objective: "Stale objective" });
  const stale = await f.service.prepareGoal("session-1", {
    action: "rebind", selection: f.assignments.junior, goal
  }, f.context);
  assert.equal(stale.pinned.status, "paused");
  assert.equal(stale.pinned.objective, goal.objective);
  delete f.metadata.assistant_routing_goal;
  const prepared = await f.service.prepareGoal("session-1", {
    action: "rebind", selection: f.assignments.junior, goal
  }, f.context);
  assert.equal(prepared.pinned.status, "paused");
  assert.equal(prepared.pinned.objective, goal.objective);
  assert.equal(prepared.pinned.mode, "junior");
  const { selectionSource, ...selection } = f.assignments.junior;
  assert.deepEqual(prepared.pinned.selection, selection);
  assert.deepEqual(f.metadata, before, "preparation does not write or backfill a routing pin");
  assert.deepEqual(goal, { status: "paused", objective: "Finish validation", tokenBudget: 20000, tokensUsed: 5000 });
  assert.equal(f.sends.length, 0);
  const active = await f.service.prepareGoal("session-1", {
    action: "rebind", selection: f.assignments.junior, goal: { ...goal, status: "active" }
  }, f.context);
  assert.equal(active.pinned.status, "active");
  await assert.rejects(f.service.prepareGoal("session-1", {
    action: "rebind", selection: f.assignments.junior
  }, f.context), /native goal is unavailable/);
});


test("delivery inspection exposes the original failed-before-admission receipt without sending", async t => {
  const f = await fixture(t, { mode: "junior" });
  await assert.rejects(f.service.send("session-1", request, { ...f.context,
    onPromptSending: async () => { throw new Error("Initialize refused before query."); }
  }), /Initialize refused/);
  const saved = f.metadata.assistant_routing_request;
  assert.equal(f.state().delivery, "failed");
  assert.equal(Object.hasOwn(f.state(), "attemptedMessageId"), false);
  const restarted = f.restart();
  assert.deepEqual(await restarted.inspectDelivery("session-1", { messageId: request.messageId }, f.context), {
    status: "not-sent", messageId: request.messageId, error: "Initialize refused before query."
  });
  assert.equal(f.metadata.assistant_routing_request, saved, "inspection does not repair historical state");
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
  await f.context.runtime.store.writeConversationUserMessage("session-1", { messageId: request.messageId, text: request.message });
  assert.equal(await restarted.inspectDelivery("session-1", { messageId: request.messageId }, f.context), null,
    "the coordinator cannot contradict an authored acceptance receipt");
});

test("routing retains the original definite native validation rejection without dispatch", async t => {
  const f = await fixture(t, { mode: "custom", override: null });
  f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.senior });
  f.rejectAdmission({ ok: false, delivered: false, code: "conversation_invalid_message",
    error: "Bounded text or attachment IDs and a stable messageId are required." });
  await assert.rejects(f.service.send("session-1", { ...request, message: "x".repeat(32_001) }, f.context), {
    code: "conversation_invalid_message"
  });
  assert.equal(f.state().delivery, "failed");
  assert.equal(Object.hasOwn(f.state(), "attemptedMessageId"), false);
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
  assert.equal(await f.context.runtime.store.conversationMessageIdExists("session-1", request.messageId), false);
});

test("standalone failed delivery inspection rechecks original access without borrowing a signed-in actor", async t => {
  let hosted = false;
  const actors = [];
  const f = await fixture(t, { mode: "junior" }, {
    resolveAssistantUser: async actor => {
      actors.push(actor);
      if (hosted && !actor) throw Object.assign(new Error("The submitting user is unavailable."), {
        code: "vibe64_assistant_actor_unavailable"
      });
      return actor;
    }
  });
  f.context.vibe64User = null;
  await assert.rejects(f.service.send("session-1", request, { ...f.context,
    onPromptSending: async () => { throw new Error("Initialize refused before query."); }
  }), /Initialize refused/);
  assert.equal(f.state().submittedBy, null);
  const saved = f.metadata.assistant_routing_request;
  const restarted = f.restart();
  assert.deepEqual(await restarted.inspectDelivery("session-1", { messageId: request.messageId }, f.context), {
    status: "not-sent", messageId: request.messageId, error: "Initialize refused before query."
  });
  assert.equal(f.metadata.assistant_routing_request, saved);
  assert.equal(f.sends.length, 0);
  assert.equal(await restarted.inspectDelivery("session-1", { messageId: request.messageId }, {
    ...f.context, vibe64User: { username: "new-hosted-user", role: "owner" }
  }), null, "a hosted caller cannot claim a request with no original actor");
  hosted = true;
  await assert.rejects(restarted.inspectDelivery("session-1", { messageId: request.messageId }, f.context), {
    code: "vibe64_assistant_actor_unavailable"
  });
  assert.equal(actors.at(-1), null, "the original actor goes through the original fresh access resolver");
});

test("failed delivery inspection keeps unmatched, attempted, live and foreign-owner receipts unknown", async t => {
  const f = await fixture(t, { mode: "junior" });
  await assert.rejects(f.service.send("session-1", request, { ...f.context,
    onPromptSending: async () => { throw new Error("Rejected before query."); }
  }), /Rejected before query/);
  const saved = f.state();
  const inspected = () => f.restart().inspectDelivery("session-1", { messageId: request.messageId }, f.context);
  for (const patch of [
    { messageId: "other-request" }, { attemptedMessageId: request.messageId },
    { helper: { conversationId: "retained-helper" } },
    { followup: { messageId: "follow-up", message: "Continue" } },
    { followup: { messageId: request.messageId, message: "Same-UUID continuation" } },
    { stopped: true },
    { submittedBy: { username: "different-owner", role: "owner" } }
  ]) {
    f.metadata.assistant_routing_request = JSON.stringify({ ...saved, ...patch });
    assert.equal(await inspected(), null);
  }
  f.metadata.assistant_routing_request = JSON.stringify(saved);
  f.agent.sessionState = async () => ({ turn: { active: true } });
  assert.equal(await inspected(), null);
  f.agent.sessionState = async () => ({ status: "working", turn: { active: false } });
  assert.equal(await inspected(), null);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  f.context.session.agentRuns = [{ active: true }];
  assert.equal(await inspected(), null);
  f.context.session.agentRuns = [{ state: "finalizing" }];
  assert.equal(await inspected(), null);
  f.context.session.agentRuns = [{ state: "completed", providerGoalStatus: "active", providerGoalThreadId: "thread", providerThreadId: "thread" }];
  assert.equal(await inspected(), null);
  f.context.session.agentRuns = [];
  f.metadata.assistant_selection = JSON.stringify({ ...f.assignments.senior, modelId: "gpt-6-luna" });
  assert.equal(await inspected(), null);
  f.metadata.assistant_selection = JSON.stringify(saved.deliverySelection);
  f.connections.set("codex:deepseek", { connectionIdentity: "replacement-account" });
  await assert.rejects(inspected(), /selected AI connection changed/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.helperCalls(), 0);
});

// A chat's saved Senior choice, as Chat settings and the goal controls pass it.
const SENIOR_PREFERENCES = assistantRoutingPreferences({ mode: "senior" });

for (const status of ["active", "paused"]) {
  test(`a ${status} goal applies next-turn settings without clearing progress or sending a message`, async t => {
    const f = await fixture(t, { mode: "senior" });
    const pinned = { mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
      objective: "Finish validation", status, tokenBudget: 20000, tokensUsed: 5000 };
    f.metadata.assistant_routing_goal = JSON.stringify(pinned);
    const goal = { objective: assistantModePrompt("junior", pinned.objective), status, tokenBudget: 20000, tokensUsed: 5000 };
    const updates = [];
    f.agent.readGoal = async () => ({ status: "available", threadId: "native-thread", goal });
    f.agent.updateSessionSettings = async (sessionId, input, context) => {
      updates.push({ sessionId, input, selection: context.assistantSelection });
      return { ok: true };
    };
    assert.equal(await f.service.applyGoalSelection("session-1", f.assignments.senior,
      SENIOR_PREFERENCES, f.context), "next-turn");
    assert.deepEqual(updates, [{ sessionId: "session-1", input: { threadId: "native-thread",
      model: f.assignments.senior.modelId, effort: f.assignments.senior.variantId }, selection: f.assignments.senior }]);
    const saved = JSON.parse(f.metadata.assistant_routing_goal);
    for (const name of ["objective", "status", "tokenBudget", "tokensUsed"]) assert.equal(saved[name], pinned[name]);
    assert.equal(saved.mode, "senior");
    assert.equal(saved.selection.modelId, f.assignments.senior.modelId);
    assert.equal(f.sends.length, 0);
    assert.deepEqual(goal, { objective: assistantModePrompt("junior", pinned.objective), status, tokenBudget: 20000, tokensUsed: 5000 });
    assert.equal(assistantGoalObjective(goal.objective, saved), pinned.objective);
    assert.equal(assistantGoalObjective("A different native objective", saved), "A different native objective");
    const resumed = await f.service.prepareGoal("session-1", { action: "resume" }, f.context);
    assert.equal(resumed.input.objective, goal.objective, "Resume retains the native goal identity after the role changes");
  });
}

test("goal settings keep other tools and Auto deferred, and expose native failures without rewriting the pin", async t => {
  const f = await fixture(t, { mode: "senior" });
  const pinned = { mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
    objective: "Finish validation", status: "active" };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  const original = f.metadata.assistant_routing_goal;
  f.agent.readGoal = async () => ({ status: "available", threadId: "native-thread", goal: pinned });
  f.agent.updateSessionSettings = async () => assert.fail("A deferred selection must not reach the current native goal");
  assert.equal(await f.service.applyGoalSelection("session-1", { ...f.assignments.senior, engineId: "claude" },
    SENIOR_PREFERENCES, f.context), "after-goal");
  assert.equal(await f.service.applyGoalSelection("session-1", f.assignments.senior,
    { mode: "auto" }, f.context), "after-goal");
  assert.equal(f.metadata.assistant_routing_goal, original);
  f.agent.updateSessionSettings = async () => ({ ok: false, error: "Native settings failed", code: "settings_failed" });
  await assert.rejects(f.service.applyGoalSelection("session-1", f.assignments.senior,
    SENIOR_PREFERENCES, f.context), { code: "settings_failed" });
  assert.equal(f.metadata.assistant_routing_goal, original);
  f.agent.readGoal = async () => ({ status: "unavailable", goal: null });
  assert.equal(await f.service.applyGoalSelection("session-1", f.assignments.senior,
    SENIOR_PREFERENCES, f.context), "unobserved");
  assert.equal(f.metadata.assistant_routing_goal, original);
});

test("a concurrent goal pause survives a next-turn model update", async t => {
  const f = await fixture(t, { mode: "senior" });
  const pinned = { mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
    objective: "Finish validation", status: "active" };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  f.agent.readGoal = async () => ({ status: "available", threadId: "native-thread", goal: pinned });
  f.agent.updateSessionSettings = async () => {
    f.metadata.assistant_routing_goal = JSON.stringify({ ...pinned, status: "paused" });
    return { ok: true };
  };
  await f.service.applyGoalSelection("session-1", f.assignments.senior,
    SENIOR_PREFERENCES, f.context);
  const saved = JSON.parse(f.metadata.assistant_routing_goal);
  assert.equal(saved.status, "paused");
  assert.equal(saved.selection.modelId, f.assignments.senior.modelId);
  assert.equal(f.sends.length, 0);
});

test("a goal model update does not overwrite a concurrently replaced objective", async t => {
  const f = await fixture(t, { mode: "senior" });
  const pinned = { mode: "junior", workflowEngineId: "codex", selection: f.assignments.junior,
    objective: "Finish validation", status: "active" };
  f.metadata.assistant_routing_goal = JSON.stringify(pinned);
  f.agent.readGoal = async () => ({ status: "available", threadId: "native-thread", goal: pinned });
  const replacement = { ...pinned, objective: "A new goal", status: "paused" };
  f.agent.updateSessionSettings = async () => {
    f.metadata.assistant_routing_goal = JSON.stringify(replacement);
    return { ok: true };
  };
  assert.equal(await f.service.applyGoalSelection("session-1", f.assignments.senior,
    SENIOR_PREFERENCES, f.context), "after-goal");
  assert.deepEqual(JSON.parse(f.metadata.assistant_routing_goal), replacement);
});


test("routing cancellation bounds a stalled cleanup and preserves custody for retry", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.router.respond = async () => { started.resolve(); await finish.promise; throw new Error("Routing stopped"); };
  f.agent.stopEphemeralConversation = async () => { await finish.promise; return { ok: true }; };
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, /Routing stopped|cancelled/);
  await started.promise;
  await assert.rejects(f.service.cancel("session-1", f.context,
    { waitForCleanup: true, expectedMessageId: request.messageId, cleanupTimeoutMs: 10 }),
    { code: "vibe64_assistant_routing_cleanup_pending", retryable: true });
  assert.equal(f.state().stopped, true);
  assert.equal(f.state().helper.conversationId, "helper-1");
  assert.equal(f.sends.length, 0);
  finish.resolve();
  await rejected;
  await f.service.cancel("session-1", f.context, { waitForCleanup: true, expectedMessageId: request.messageId });
  assert.equal(f.state().helper, null);
});

// Within a moment: a Cancel never waits for the agent-write lock.
const promptly = (promise, ms = 1000) => {
  let deadline;
  return Promise.race([promise, new Promise((_resolve, reject) => {
    deadline = setTimeout(() => reject(new Error("Cancel waited instead of answering.")), ms);
  })]).finally(() => clearTimeout(deadline));
};
// The lock is FIFO: once a later holder starts, everything queued before it has run.
async function afterQueuedLockWork(f) {
  const next = f.holdLock();
  await next.started;
  next.release();
}

test("Cancel answers while another chat's slow startup holds the write lock, stops the turn and settles its attempt later", async t => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/);
  assert.equal(f.state().delivery, "uncertain");
  // A sibling chat's 13 s Claude startup holds the agent-write lock.
  const startup = f.holdLock();
  await startup.started;
  let result;
  try {
    result = await promptly(f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context));
    assert.deepEqual(result, { ok: true, cancelled: true, messageId: request.messageId, interrupted: true });
    assert.equal(f.interrupts.length, 1, "the turn this message may have started is interrupted at once");
    assert.equal(f.state().stopped, true);
    assert.equal(f.state().cancelled, true, "Cancel, unlike Stop, never returns the message to the draft");
    assert.equal(f.state().status, "complete");
    assert.deepEqual(f.discards, [], "the native attempt waits for the lock");
    assert.deepEqual(JSON.parse(f.metadata.assistant_cancelled_messages).map(({ messageId, settled }) => ({ messageId, settled })),
      [{ messageId: request.messageId, settled: false }]);
  } finally {
    startup.release();
  }
  await afterQueuedLockWork(f);
  assert.deepEqual(f.discards, [request.messageId], "the deferred discard completes once the lock is free");
  assert.equal(JSON.parse(f.metadata.assistant_cancelled_messages)[0].settled, true);
  assert.equal(await f.service.isCancelled("session-1", request.messageId, f.context), true);
  // The message never comes back: a resend or retry of it is refused before admission.
  f.failAdmission(false);
  await assert.rejects(f.service.send("session-1", request, f.context),
    { code: "vibe64_assistant_message_cancelled", statusCode: 409, delivery: "not-sent" });
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().stopped, true);
});

test("routing's close waits for a Cancel's deferred settle, so it writes nothing once closed", async t => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/);
  const startup = f.holdLock();
  await startup.started;
  let closed = false;
  let closing;
  try {
    await promptly(f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context));
    // What the settle has done when close returns: nothing, had close returned while the settle queued behind the
    // held lock.
    closing = f.service.close().then(() => {
      closed = true;
      return { discards: [...f.discards], settled: JSON.parse(f.metadata.assistant_cancelled_messages)[0].settled };
    });
    // With no routing task running, close's own work is promise jobs alone, which all run before an immediate does:
    // a close that did not wait for the settle has returned by then.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false, "close waits for the settle still queued behind the lock");
  } finally {
    startup.release();
  }
  assert.deepEqual(await closing, { discards: [request.messageId], settled: true }, "the settle ran before close returned");
});

test("Cancel during classification stops the classifier without the write lock", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let stops = 0;
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, text: '{"mode":"junior"}' };
  };
  f.agent.stopEphemeralConversation = async () => { stops++; finish.resolve(); return { ok: true }; };
  const sending = f.service.send("session-1", request, f.context);
  const rejected = assert.rejects(sending, { code: "vibe64_assistant_routing_cancelled" });
  await started.promise;
  const startup = f.holdLock();
  await startup.started;
  try {
    const result = await promptly(f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context));
    assert.equal(result.ok, true);
    assert.equal(result.interrupted, false, "an unsent message owns no turn");
    assert.equal(stops, 1);
    assert.equal(f.state().stopped, true);
  } finally {
    startup.release();
  }
  await rejected;
  await afterQueuedLockWork(f);
  assert.equal(f.sends.length, 0);
  assert.equal(f.interrupts.length, 0);
  assert.equal(f.state().helper, null);
  assert.deepEqual(f.discards, [request.messageId]);
});

test("Stop while a Save or Update holds the write lock stops a request being prepared at once, without the lock", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let stops = 0;
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, text: '{"mode":"junior"}' };
  };
  f.agent.stopEphemeralConversation = async () => { stops++; finish.resolve(); return { ok: true }; };
  const rejected = assert.rejects(f.service.send("session-1", request, f.context), /Routing cancelled/);
  await started.promise;
  const write = f.holdLock({ whileAssistantWorks: true });
  await write.started;
  try {
    assert.equal(await promptly(f.service.stop("session-1", f.context)), true, "an unsent request leaves no turn to interrupt");
    assert.equal(stops, 1, "its classifier stops at once");
    assert.equal(f.state().stopped, true, "the stopped request is recorded without the lock");
    assert.equal(f.state().status, "complete");
  } finally {
    write.release();
  }
  await rejected;
  assert.equal(f.sends.length, 0, "nothing continues the stopped request once the lock frees");
  assert.equal(f.state().stopped, true);
});

test("A Stop already applied under the lock is not applied again when a Save or Update takes the lock next", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let stops = 0;
  let write = null;
  let recorded = null;
  f.router.respond = async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, text: '{"mode":"junior"}' };
  };
  f.agent.stopEphemeralConversation = async () => {
    stops++;
    if (stops === 1) {
      // The Stop has recorded the request under the lock and is stopping its classifier when a Save takes the lock.
      const before = f.events.length;
      write = f.holdLock({ whileAssistantWorks: true });
      await write.started;
      // The Save taking the lock wakes a Stop still waiting for it at once (writesWhileAssistantWorks.hold), and a Stop
      // applied again would be recorded through promise jobs alone, as the routing fixture's store and publish are in
      // memory: all of them run before an immediate does.
      await new Promise((resolve) => setImmediate(resolve));
      recorded = f.events.slice(before);
    }
    finish.resolve();
    return { ok: true };
  };
  const rejected = assert.rejects(f.service.send("session-1", request, f.context), /Routing cancelled/);
  await started.promise;
  const other = f.holdLock();
  await other.started;
  const stopping = f.service.stop("session-1", f.context);
  other.release();
  try {
    assert.equal(await promptly(stopping), true);
  } finally {
    write?.release();
  }
  await rejected;
  assert.deepEqual(recorded, [], "nothing records the Stop again once the Save holds the lock");
  assert.equal(stops, 1, "the Stop stops the classifier once");
  assert.equal(f.state().stopped, true);
});

test("A Stop woken by a Save never loses the wait of a Stop that starts after it", async () => {
  const writes = createWritesWhileAssistantWorks();
  const first = new AbortController();
  const woken = writes.nextHold("session-1", first.signal);
  await writes.hold("session-1", async () => {});
  await woken;
  const later = new AbortController();
  let laterWoken = false;
  void writes.nextHold("session-1", later.signal).then(() => { laterWoken = true; });
  // The first Stop finishes after the later one started waiting.
  first.abort();
  await writes.hold("session-1", async () => {});
  await Promise.resolve();
  assert.equal(laterWoken, true, "the later Stop learns that a Save took the lock");
  later.abort();
});

test("Reconciling gives up after the usual wait while a Save or Update holds the lock; a finished turn's routing waits on", async t => {
  const f = await fixture(t, { mode: "senior" });
  // A delivered request is left to settle: with none, reconcile reads the routing and takes no lock at all
  // (agentSessionPreparationLock.unit.test.js).
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends.length, 1, f.state()?.error);
  const write = f.holdLock({ whileAssistantWorks: true });
  await write.started;
  f.lockWait(50);
  // Each wait for the lock sets the timer of its usual 50 ms wait: counting those timers counts the waits.
  const timers = t.mock.method(globalThis, "setTimeout");
  const lockWaits = () => timers.mock.calls.filter((call) => call.arguments[1] === 50).length;
  let settled = false;
  let finished;
  try {
    await assert.rejects(promptly(f.service.reconcile("session-1", f.context)), { code: "vibe64_agent_write_mode_busy" });
    const before = lockWaits();
    finished = f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed" } } }, f.context)
      .finally(() => { settled = true; });
    // A finished turn's routing queues again each time its usual wait ends: its fifth wait means four have ended.
    await eventually(() => settled || lockWaits() - before >= 5, "a finished turn's routing waits for the lock");
    assert.equal(settled, false, "a finished turn's routing waits for the write to end");
  } finally {
    f.lockWait(Infinity);
    write.release();
  }
  await finished;
});

test("a Cancel that arrives during dispatch stops the turn the message started", async t => {
  const f = await fixture(t, { mode: "senior" });
  const dispatch = f.holdDispatch();
  const sending = f.service.send("session-1", request, f.context);
  await dispatch.started;
  try {
    const result = await promptly(f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context));
    assert.equal(result.interrupted, true, "its delivery was attempted, so the turn may be running");
    assert.equal(f.state().stopped, true);
  } finally {
    dispatch.release();
  }
  await sending;
  assert.equal(f.interrupts.length, 2, "the admitted turn is stopped again once dispatch returns");
  assert.equal(f.state().stopped, true, "a later save keeps the request stopped");
  assert.equal(f.state().status, "complete");
  await afterQueuedLockWork(f);
  assert.deepEqual(f.discards, [request.messageId]);
});

test("Cancel of an older message never stops the newer turn", async t => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", request, f.context);
  const newer = { ...request, messageId: "request-2", message: "And the tests." };
  await f.service.send("session-1", newer, f.context);
  const result = await f.service.cancelMessage("session-1", { messageId: request.messageId }, f.context);
  assert.equal(result.ok, true);
  assert.equal(result.interrupted, false);
  assert.equal(f.interrupts.length, 0);
  assert.equal(f.state().messageId, newer.messageId);
  assert.notEqual(f.state().stopped, true);
});

// 16 Dec 2026: a held message's Retry, after its first attempt went uncertain, found its four screenshots gone. The
// refusal came while its input was prepared, before anything reached the AI, yet the request stayed "sending" and
// held its chat: Zap refused "Finish pending routing and helper cleanup first." until a restart.
test("a retry whose attachment is gone ends failed with the refusal, never holding its chat", async t => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/);
  assert.equal(f.state().delivery, "uncertain");
  f.failAdmission(false);
  f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  const missing = await missingAttachment(f);
  await assert.rejects(f.service.send("session-1", request, { ...f.context,
    onPromptSending: async () => { throw missing; } }), { code: "vibe64_agent_attachment_missing", delivery: "not-sent" });
  const saved = f.state();
  assert.equal(saved.delivery, "failed");
  assert.equal(saved.status, "complete");
  assert.equal(saved.error, missing.message);
  assert.equal(Object.hasOwn(saved, "attemptedMessageId"), false);
  assert.equal(assistantRoutingRequestIsUnresolved(saved, f.assignments.senior), false);
  assert.equal(f.sends.length, 1, "only the first, uncertain attempt was dispatched");
});

/** The refusal of a message whose attachment is gone, found while its input is prepared: it never reached the AI. */
async function missingAttachment(f) {
  const env = { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(f.root, "attachments") };
  // A project's request context names the project the attachment belongs to, as the server's requests do.
  const missing = await runWithProjectRequestContext({ slug: "fixture" }, () => withUploadedAgentAttachment(f.root, "session-1",
    "11111111-1111-4111-8111-111111111111", async () => assert.fail("the attachment is gone"), { env })).catch((error) => error);
  assert.equal(missing.code, "vibe64_agent_attachment_missing");
  return missing;
}

/** The request's turn reports continue and ends; the next step Vibe64 sends by itself is lost on its way to the AI. */
async function nextStepLost(f) {
  await reportOutcome(f, "continue");
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.messageId, text: request.message },
    assistant: { text: "Done so far." }, messages: [{ role: "assistant", text: "Done so far." }] }];
  f.failAdmission();
  await f.service.afterTurn("session-1", completion(state.turnId), f.context);
  f.failAdmission(false);
  assert.deepEqual([f.state().delivery, Boolean(f.state().followup)], ["uncertain", true]);
}

// The same refusal on the person's Continue (Check delivery of a step whose message may have left), found once the
// attempt was recorded: the step ends unsent, as admission ends it (16 Dec 2026): failed with Retry for the person's own
// message, pending for a step Vibe64 prepared, never uncertain, so it holds neither its chat nor Zap.
for (const step of ["the person's message", "a step Vibe64 prepared"]) {
  test(`a Continue whose delivery proves it never reached the AI ends ${step} unsent, never holding its chat`, async t => {
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
    const prepared = step === "a step Vibe64 prepared";
    if (prepared) {
      await f.service.send("session-1", request, f.context);
      await nextStepLost(f);
    } else {
      f.failAdmission();
      await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/u);
      f.failAdmission(false);
      assert.equal(f.state().delivery, "uncertain");
    }
    const sent = f.sends.length;
    f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
    // Both forms of the proof: a refusal that says it was not sent (a missing attachment), and the engine's answer that
    // says so in its details.
    const refusal = prepared
      ? Object.assign(new Error("The AI refused the input before reading it."), { details: { delivery: { status: "not-sent" } } })
      : await missingAttachment(f);
    // The dispatch records its attempt, then finds it can't send the input it prepares.
    const continuing = f.restart({ dispatch: async (_id, input) => {
      await input.onPromptSending({ threadId: "native-thread" });
      throw refusal;
    } });
    await assert.rejects(continuing.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
      { message: refusal.message });
    const saved = f.state();
    assert.deepEqual([saved.delivery, saved.status, saved.error], [prepared ? "pending" : "failed", "complete", refusal.message]);
    assert.equal(Object.hasOwn(saved, "attemptedMessageId"), false);
    assert.equal(assistantRoutingRequestIsUnresolved(saved, f.assignments.senior), false);
    assert.equal(f.sends.length, sent, "nothing reached the AI");
  });
}

// The person's request, refused before its message left (its model couldn't be prepared): it is failed, and the same
// message sent again is its retry, which each guard below refuses before anything reaches the AI.
async function refusedBeforeSending(f, input = request) {
  const unprepared = f.restart({ prepareSelection: async () => { throw new Error("The model could not be prepared."); } });
  await assert.rejects(unprepared.send("session-1", input, f.context), /could not be prepared/u);
  assert.deepEqual([f.state().delivery, f.sends.length], ["failed", 0]);
}

test("the retry of a request the person stopped is refused, and nothing is sent", async t => {
  const f = await fixture(t, { mode: "senior" });
  await refusedBeforeSending(f);
  await f.service.cancel("session-1", f.context);
  assert.equal(f.state().stopped, true);
  await assert.rejects(f.service.send("session-1", request, f.context), {
    code: "vibe64_assistant_routing_request_stopped", message: "This request was cancelled. Send your draft as a new request."
  });
  assert.equal(f.sends.length, 0);
});

test("a chat without Auto never resends an Auto request, and nothing is sent", async t => {
  const f = await fixture(t, { mode: "auto" });
  await refusedBeforeSending(f);
  assert.equal(f.state().mode, "auto");
  // The chat's own mode is Senior now: only the saved request is Auto's.
  f.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(f.metadata.assistant_routing), mode: "senior" });
  await assert.rejects(f.restart({ allowAuto: false }).send("session-1", request, f.context),
    { code: "vibe64_assistant_routing_auto_resend_unavailable" });
  assert.equal(f.sends.length, 0);
});

test("a request that still holds its Router helper is never delivered", async t => {
  const f = await fixture(t, { mode: "senior" });
  await refusedBeforeSending(f);
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), helper: { conversationId: "helper-1", scope: { id: "helper-scope" } } });
  await assert.rejects(f.service.send("session-1", request, f.context),
    { code: "vibe64_assistant_routing_delivery_cleanup_required" });
  assert.equal(f.sends.length, 0);
});

test("Implement plan's request is never delivered over a plan that changed after it was admitted", async t => {
  const f = await fixture(t, { mode: "auto" });
  const plan = await readWorkPlan(f.context);
  const implement = { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: plan.revision };
  await refusedBeforeSending(f, implement);
  await manageWorkPlan(f.context, { operation: "write", text: plan.text + "\n- [ ] Another agreed condition\n",
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "senior");
  await assert.rejects(f.service.send("session-1", implement, f.context),
    { code: "vibe64_assistant_routing_execution_plan_changed" });
  assert.equal(f.sends.length, 0);
});

test("a chat without Auto sends no automatic next step, also on the person's Continue", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await nextStepLost(f);
  f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  await assert.rejects(f.restart({ allowAuto: false }).send("session-1", { messageId: request.messageId, reviewAction: "retry" }, f.context),
    { code: "vibe64_assistant_routing_followup_main_chat_only" });
  assert.equal(f.sends.length, 2, "only the first turn and the lost step were dispatched");
});

test("a new message waits while the reported turn's next step is prepared, and nothing is sent", async t => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "continue");
  await assert.rejects(f.service.send("session-1", { ...request, messageId: "request-2", message: "And the tests." }, f.context),
    { code: "vibe64_assistant_routing_review_preparing" });
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().messageId, request.messageId);
});

test("a plan action from an older page is refused, unsent, saying what carries the plan on", async t => {
  const f = await fixture(t, { mode: "senior" });
  await assert.rejects(f.service.send("session-1", { ...request, passAction: "retry" }, f.context), {
    code: "vibe64_assistant_routing_pass_action_invalid", delivery: "not-sent",
    message: "That plan action is gone: send a message to carry the plan on, or choose Resume."
  });
  assert.equal(f.sends.length, 0);
  assert.equal(f.state(), null);
});

test("an Auto chat starts or resumes no goal until Senior or Junior is chosen", async t => {
  const f = await fixture(t, { mode: "auto" });
  for (const input of [{ action: "set", objective: "Finish validation" }, { action: "resume" }]) {
    await assert.rejects(f.service.prepareGoal("session-1", input, f.context),
      { code: "vibe64_assistant_goal_role_required" }, input.action);
  }
  assert.equal(f.metadata.assistant_routing_goal, undefined);
});

// The owner, 23 Dec 2026 (provisional): a lesson's plan is implemented whichever level the chat has, not only in Auto.
// Implement plan starts it on the chat's own role, and the learner's message carries a building plan on there.
for (const mode of ["senior", "junior"]) {
  test(`in a lesson, a ${mode} chat implements its plan: Implement plan starts it, and the learner's message carries it on`, async (t) => {
    const f = await lessonFixture(t, { mode });
    const plan = await readWorkPlan(f.context);
    await f.service.send("session-1", { ...request, planRevision: plan.revision }, f.context);
    assert.equal(f.helperCalls(), 0, "no Router");
    assert.deepEqual([f.sends.length, f.state().stage, f.state().planInvolved, f.state().resolvedMode, f.sends[0].selection.modelId],
      [1, "implementation", true, mode, f.assignments[mode].modelId]);
    assert.deepEqual(fields(await readPlanState(f.context), ["on", "phase"]), { on: true, phase: "building" });
    await f.service.afterTurn("session-1", completion(), f.context);
    const g = await lessonFixture(t, { mode }, { readyPlan: false });
    await publishPlanFixture(g.context, "Status: active\n# Threads\n\n- [~] Store threads\n- [ ] Replies join\n");
    await writePlanState(g.context, { on: true, phase: "building" });
    await g.service.send("session-1", { messageId: "next-1", message: "Go on.", submissionKind: "send" }, g.context);
    assert.deepEqual([g.sends.length, g.state().stage, g.state().planInvolved, g.state().resolvedMode],
      [1, "implementation", true, mode]);
    assert.match(g.sends[0].input.message, /Continue implementing the plan/u);
  });
}
