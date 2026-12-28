import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { savesAutomatically } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { createService } from "@local/vibe64-accounts/server/service";
import { createAccountsRuntime } from "@local/vibe64-accounts/server/accountsRuntime";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { runWithPracticeProjectContext } from "../../packages/vibe64-core/src/server/practiceContext.js";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import {
  __testables,
  assistantModePrompt,
  assistantGoalManagementMessage,
  assistantRoutingPrompt,
  assistantWorkflowInstructions,
  parseRoutingDecision,
  assistantRoutingPreferences,
  assistantRoutingAutomation,
  assistantRoutingFromMetadata,
  assistantRoutingSetupFor,
  assistantMainAiChanged,
  ASSISTANT_PURPOSE_ROLES,
  assistantRoutingGoalFromMetadata,
  assistantRoutingRequestFromMetadata,
  assistantRoutingRequestForDisplay,
  goalStatusIsComplete,
  assistantGoalIsActive,
  assistantWorkflowStateIsSupported,
  assistantWorkflowRole,
  assistantWorkflowMessageIds,
  assistantRoutingStatusLabel,
  assistantRoutingRequestCanBeReplaced,
  assistantRoutingRequestIsUnresolved
} from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantWorkflowUpgradeChanges } from "@local/vibe64-runtime/shared/assistantWorkflowUpgrade";
import {
  ASSISTANT_TASK_PURPOSES,
  assistantExplicitTask,
  assistantTaskPurpose,
  uiPassRequest
} from "@local/vibe64-runtime/shared/assistantExplicitTask";
import {
  ASSISTANT_FINISHING_DEFAULTS,
  ASSISTANT_NO_FINISHING,
  assistantAutoSaveNotice,
  assistantPlanReviewMessage
} from "@local/vibe64-runtime/shared/assistantFinishing";
import {
  __testables as routingAssignmentsTestables,
  recommendedRoutingAssignments,
  routingAssignmentSelection,
  routingModelChoices,
  routingRunsInChoices,
  resolveAssistantPurpose
} from "@local/vibe64-runtime/shared/assistantRoutingAssignments";
import { sameVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { assistantRoutingRequestForMessage } from "../../packages/vibe64-terminals/src/server/assistantRouting.js";
import { curatedCodexModel } from "@local/vibe64-core/shared/curatedCodexProviders";
import routingScores from "../../packages/vibe64-runtime/src/shared/assistantRoutingScores.json" with { type: "json" };
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { __testables as workPlanTestables } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { fixture as routingServiceFixture } from "../fixtures/assistantRouting.js";
import { configureEditor } from "./editorOwnerContext.js";

// Only named, never created. A caller with no person here is the standalone editor's one person (actsAsWorkspaceOwner),
// as these tests mean it.
configureEditor(path.join(os.tmpdir(), "vibe64-assistant-routing-policy-editor"), { standalone: true });

const { MAIN_CHAT_PURPOSES } = __testables;
const { routingModelScore } = routingAssignmentsTestables;

const revision = `sha256:${"a".repeat(64)}`;
function catalog(providerIds = ["openai", "deepseek", "zai-coding-plan"], engineId = "codex") {
  const models = { anthropic: ["opus", "sonnet", "haiku"], openai: ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"], deepseek: ["deepseek-flash", "deepseek-v4-pro"], "zai-coding-plan": ["glm-5.3"], zai: ["glm-5.3"] };
  return { engineId, label: engineId, revision, transportId: engineId === "claude" ? "claude_stream_json" : "codex_app_server",
    defaults: { agentId: engineId, modelProviderId: engineId === "claude" ? "anthropic" : "openai", modelId: engineId === "claude" ? "opus" : "gpt-6-astra", variantId: "high" },
    agents: [{ id: engineId, mode: "primary" }],
    modelProviders: providerIds.map((id) => ({ id, label: id, connected: true, models: models[id].map((modelId) => ({
      id: modelId, label: modelId, status: "available", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }]
    })) })) };
}

test("goal management presentation requires native admission or exact generated confirmation provenance", () => {
  const turn = { metadata: { engineId: "claude", upstreamMessageId: "native-user" } };
  for (const text of ["/goal", "/goal Finish checks", "/goal clear", "/goal stop", "/goal off", "/goal reset", "/goal none", "/goal cancel"]) {
    const message = { role: "user", text };
    assert.equal(assistantGoalManagementMessage(message, turn), true, text);
    assert.equal(assistantGoalManagementMessage(message, { ...turn, optimistic: { status: "pending" } }), false);
    assert.equal(assistantGoalManagementMessage(message, { ...turn, optimistic: { status: "failed" } }), false);
    assert.equal(assistantGoalManagementMessage({ ...message, receipt: false }, turn), false);
    assert.equal(assistantGoalManagementMessage(message, { metadata: { engineId: "claude" } }), false);
    assert.equal(assistantGoalManagementMessage(message, { metadata: { engineId: "codex", upstreamMessageId: "native-user" } }), false);
  }
  for (const text of ["Use /goal to set an objective.", "`/goal clear`", "/goals are useful"]) {
    assert.equal(assistantGoalManagementMessage({ role: "user", text }, turn), false);
  }
  for (const role of ["assistant", "commentary"]) {
    for (const prefix of ["Goal set: ", "Goal cleared: ", "Goal active: "]) {
      for (const mode of ["custom", "senior", "junior"]) {
        const message = { role, text: prefix + assistantModePrompt(mode, "Finish checks") };
        assert.equal(assistantGoalManagementMessage(message, turn), true);
        assert.equal(assistantGoalManagementMessage({ role, text: prefix + "[Vibe64 role: Junior]\n\nKeep this example." }, turn), false);
      }
      const prose = { role, text: prefix + "Finish checks" };
      assert.equal(assistantGoalManagementMessage(prose, turn), false, "Ordinary assistant goal prose remains visible");
      assert.equal(assistantGoalManagementMessage({ ...prose, data: { native: { engineId: "claude", type: "system", subtype: "local_command_output" } } }, turn), true);
    }
  }
  assert.equal(assistantGoalManagementMessage({ role: "assistant", text: "The goal is paused; the work is saved." }, turn), false);
});

test("synthetic goal presentation uses native command/output identity and preserves errors and other commands", () => {
  for (const type of ["assistant", "result"]) {
    const native = { engineId: "claude", type, command: "goal", output: "stdout" };
    const message = { role: "assistant", text: "Completed condition: all checks passed", data: { native } };
    assert.equal(assistantGoalManagementMessage(message), true);
    for (const changed of [{ output: "stderr" }, { command: "status" }, { engineId: "codex" }, { output: undefined }]) {
      assert.equal(assistantGoalManagementMessage({ ...message, data: { native: { ...native, ...changed } } }), false);
    }
    assert.equal(assistantGoalManagementMessage({ ...message, data: undefined }), false);
    assert.equal(assistantGoalManagementMessage(message, { optimistic: { status: "failed" } }), false);
  }
});

const SCORED_ROLES = ["senior", "junior", "router", "quickHelper"];
const recommend = (catalogs, options = {}) => recommendedRoutingAssignments({ catalogs: [catalogs].flat(), ...options });

test("Codex recommendations prefer native OpenAI for every role when DeepSeek and GLM are connected", () => {
  for (const providers of [["openai"], ["openai", "zai-coding-plan"],
    ["openai", "deepseek"], ["openai", "zai-coding-plan", "deepseek"]]) {
    const roles = recommend(catalog(providers));
    assert.equal(roles.senior.modelId, "gpt-6-astra");
    assert.equal(roles.junior.modelId, "gpt-6-sol");
    assert.equal(roles.quickHelper.modelId, "gpt-6-luna");
    assert.equal(roles.router.modelId, roles.quickHelper.modelId);
    assert.equal(roles.quickHelper.variantId, "low");
    assert.deepEqual([roles.colleague, roles.fix, roles.explain], [{ follows: "senior" }, { follows: "junior" }, { follows: "quickHelper" }]);
  }
});

// The owner, 22 Dec 2026: Senior implements as Junior does, so neither is recommended a model that cannot call tools.
test("a model without tool calls is never recommended for Senior, as for Junior", () => {
  assert.equal(recommend(catalog(["openai"])).senior.modelId, "gpt-6-astra", "with tool calls it is Senior's first choice");
  const codex = catalog(["openai"]);
  codex.modelProviders[0].models.find(({ id }) => id === "gpt-6-astra").capabilities = { toolcall: false };
  const roles = recommend(codex);
  assert.notEqual(roles.senior.modelId, "gpt-6-astra");
  assert.notEqual(roles.junior.modelId, "gpt-6-astra");
});

test("every role ranks Claude above every other provider, and DeepSeek above both GLM connections", () => {
  const scores = (role, providers) => routingScores.models.filter(row => providers.includes(row.modelProviderId)).map(row => routingModelScore(row, role));
  for (const role of SCORED_ROLES) {
    assert.ok(Math.min(...scores(role, ["anthropic"])) > Math.max(...scores(role, ["openai", "deepseek", "zai", "zai-coding-plan"])), role);
    assert.ok(Math.max(...scores(role, ["deepseek"])) > Math.max(...scores(role, ["zai", "zai-coding-plan"])), role);
  }
});

test("live recommendations follow provider priority; the team setup never recommends personal plans", () => {
  const codex = catalog();
  const claude = catalog(["anthropic", "deepseek", "zai-coding-plan"], "claude");
  const catalogs = [codex, claude];
  const connectionAccess = catalogs.flatMap(engine => engine.modelProviders.map(provider => ({
    engineId: engine.engineId, modelProviderId: provider.id, available: true,
    ownerOnly: ["anthropic", "openai"].includes(provider.id)
  })));
  const owner = recommend(claude);
  assert.deepEqual([owner.senior.modelId, owner.senior.variantId], ["opus", "high"]);
  assert.deepEqual([owner.junior.modelId, owner.junior.variantId], ["opus", "medium"], "Claude Code Junior is Opus with Medium thinking");
  assert.deepEqual([owner.quickHelper.modelId, owner.router.modelId, owner.router.variantId], ["haiku", "haiku", "low"]);
  assert.deepEqual([recommend(codex).junior.modelId, recommend(codex).junior.variantId], ["gpt-6-sol", "high"]);
  const values = { quickHelper: { ...recommend(codex).quickHelper, modelProviderId: "deepseek", modelId: "deepseek-flash" } };
  const original = structuredClone(values);
  for (const [providerId, modelId] of [["anthropic", "haiku"], ["openai", "gpt-6-luna"], ["deepseek", "deepseek-flash"], ["zai-coding-plan", "glm-5.3"]]) {
    for (const ordered of [catalogs, [...catalogs].reverse()]) {
      const roles = recommend(ordered, { connectionAccess, values });
      for (const role of ["quickHelper", "router"]) assert.deepEqual([roles[role].modelProviderId, roles[role].modelId], [providerId, modelId], role);
      const team = recommend(ordered, { setup: "nonOwner", connectionAccess, values });
      assert.ok(["deepseek", "zai-coding-plan"].includes(team.colleague.modelProviderId), "personal models never serve team members");
      assert.deepEqual([team.fix, team.explain], [{ follows: "colleague" }, { follows: "quickHelper" }]);
    }
    for (const access of connectionAccess) if (access.modelProviderId === providerId) access.available = false;
  }
  assert.deepEqual(values, original, "recommendation inspection preserves saved choices");
});

test("the gold standard team setup is DeepSeek in Claude Code; preferProvider keeps roles on one provider and tool", () => {
  const catalogs = [catalog(["anthropic", "deepseek"], "claude"), catalog(["deepseek"], "codex"), catalog(["deepseek"], "opencode")];
  const connectionAccess = catalogs.flatMap(({ engineId, modelProviders }) => modelProviders.map(({ id }) => ({
    engineId, modelProviderId: id, available: true, ownerOnly: id === "anthropic" })));
  const team = recommend(catalogs, { setup: "nonOwner", connectionAccess });
  assert.deepEqual([team.colleague.engineId, team.colleague.modelId, team.colleague.variantId], ["claude", "deepseek-v4-pro", "high"]);
  assert.deepEqual([team.quickHelper.engineId, team.quickHelper.modelId, team.quickHelper.variantId], ["claude", "deepseek-flash", "low"]);
  assert.equal(recommend(catalogs, { connectionAccess }).senior.modelId, "opus");
  const preferred = recommend(catalogs, { connectionAccess, preferProvider: { modelProviderId: "deepseek", engineId: "opencode" } });
  for (const role of SCORED_ROLES) assert.deepEqual([preferred[role].engineId, preferred[role].modelProviderId], ["opencode", "deepseek"], role);
  const values = { senior: preferred.senior };
  assert.equal(recommend(catalogs, { connectionAccess, values, preferProvider: { modelProviderId: "zai", engineId: "codex" } }).senior, values.senior,
    "a provider with no valid choice keeps the role's current value");
});

test("unlisted native models retain provider priority without admitting unsupported routes", () => {
  const codex = catalog();
  const claude = catalog(["anthropic"], "claude");
  claude.modelProviders[0].models = [{ id: "claude-sonnet-4-6", label: "Claude Sonnet", status: "available", variants: [{ id: "low" }, { id: "high" }] }];
  assert.equal(recommend([codex, claude]).quickHelper.modelId, "claude-sonnet-4-6");
  codex.modelProviders[0].models = [{ id: "gpt-new", label: "GPT", status: "available", variants: [] }];
  // Scored DeepSeek V4 Pro ties OpenAI's provider default; leave only DeepSeek's default to compare.
  const deepseek = codex.modelProviders.find(({ id }) => id === "deepseek");
  deepseek.models = deepseek.models.filter(({ id }) => id !== "deepseek-v4-pro");
  const roles = recommend(codex);
  for (const role of ["senior", "junior", "router"]) assert.equal(roles[role].modelId, "gpt-new", role);
  assert.equal(roles.quickHelper.modelId, "deepseek-flash", "DeepSeek Flash is a strong Quick helper");
  assert.equal(routingModelScore({ engineId: "opencode", modelProviderId: "unknown", modelId: "unknown" }, "quickHelper"), 2);
});

test("a saved assignment is revalidated without replacing it with a recommendation", () => {
  const engine = catalog();
  const saved = { ...recommend(engine).junior, modelProviderId: "zai-coding-plan", modelId: "glm-5.3", selectionSource: "explicit" };
  assert.equal(recommend(engine).junior.modelId, "gpt-6-sol");
  assert.equal(routingAssignmentSelection(engine, saved).modelId, "glm-5.3");
  engine.modelProviders.find(({ id }) => id === "deepseek").models.push({ id: "deepseek-unqualified", label: "deepseek-unqualified", status: "available", variants: [{ id: "high" }] });
  assert.throws(() => routingAssignmentSelection(engine, { ...saved, modelProviderId: "deepseek", modelId: "deepseek-unqualified" }), /has not been verified/);
  assert.throws(() => routingAssignmentSelection(engine, { ...saved, modelId: "glm-unverified" }), /available/);
  engine.modelProviders.find(({ id }) => id === "zai-coding-plan").connected = false;
  assert.throws(() => routingAssignmentSelection(engine, saved), /Connect/);
});

test("GLM API and Coding Plan remain distinct eligible routing choices despite sharing a model name", () => {
  const engine = catalog(["zai", "zai-coding-plan"]);
  const choices = routingModelChoices(engine);
  assert.equal(choices.length, 2);
  for (const choice of choices) {
    assert.equal(choice.compatibilityError, "");
    assert.equal(routingAssignmentSelection(engine, choice).modelProviderId, choice.modelProviderId);
    assert.equal(routingModelScore(choice, "junior"), 3);
  }
});

test("short follow-ups receive their latest exchange and bounded older context", () => {
  const prompt = assistantRoutingPrompt({ message: "Yes, implement it.", messages: [
    { role: "user", text: "OLD".repeat(10_000) },
    { role: "assistant", text: "Add the agreed required-field rule." }
  ] });
  assert.match(prompt, /Yes, implement it/);
  assert.match(prompt, /agreed required-field/);
  assert.ok(!prompt.includes("OLD"));
  assert.throws(() => assistantRoutingPrompt({ message: "x".repeat(25_000) }), /too long/);
  assert.throws(() => assistantRoutingPrompt({ message: "Yes", messages: [{ role: "assistant", text: "x".repeat(25_000) }] }), /too long/);
});

test("the classifier cannot supply executable destinations or malformed decisions", () => {
  assert.deepEqual(parseRoutingDecision('{"mode":"junior"}'), { mode: "junior" });
  assert.deepEqual(parseRoutingDecision('{"mode":"senior"}'), { mode: "senior" });
  // Router picks only the model (the owner, 22 Dec 2026): a reason, as earlier Routers gave, is refused like any field.
  for (const output of ["junior", "null", '{"mode":"helper"}', '{"mode":"deslop"}',
    '{"mode":"junior","reason":"implementation"}',
    '{"mode":"junior","url":"https://example.invalid"}',
    ...["engineId", "modelId", "command"].map((key) => JSON.stringify({
      mode: "junior", [key]: "untrusted-router-value"
    }))]) {
    assert.throws(() => parseRoutingDecision(output), /Routing returned/);
  }
});

// The owner, 22 Dec 2026: Auto only picks the model for each message; both models may do anything the request asks.
test("Auto picks only the model for each message, honouring an explicit role, and keeps the conversation it reads", () => {
  const prompt = assistantRoutingPrompt({
    message: "[1] Yes\n[2] Go with recommended option\n[3] Use all recommendations.",
    messages: [
      { role: "user", text: "Execute the plan" },
      { role: "assistant", text: "Confirm the open choices before I implement it." }
    ],
    plan: { status: "active", revision: "fixture", outline: "# Pet Notes\n- [ ] Implement accepted form rules" }
  });
  assert.match(prompt, /^Pick the model for this new Auto request: senior, the most capable, or junior, the everyday one\. Both may do anything the request asks; you pick only by cost and how hard it is\./u);
  assert.match(prompt, /Honor an explicit Senior or Junior request\./);
  assert.match(prompt, /pick junior to implement or continue work, a plan's included, and for every other question or request/);
  assert.match(prompt, /Return only JSON with mode\.\n/u);
  assert.doesNotMatch(prompt, /reason|conversation|execution authority/u, "Router names no purpose and grants nothing");
  const context = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
  assert.equal(context.messages[0].text, "Execute the plan");
  assert.equal(context.messages[1].text, "Confirm the open choices before I implement it.");
  assert.match(context.message, /Use all recommendations/);
});

// The owner's messages in Auto chats that Router labelled conversation or implementation and sent to
// Junior (another project's chats, 2026-11-12; mobilynet, 2026-11-23, after a question Junior answered);
// "…" stands for text the record elides.
const PLAN_REQUESTS_ROUTED_TO_JUNIOR = [
  "[1] Yes, make a plan from it [2] … IN THE SAME PLAN: …",
  "IN THE SAME PLAN!!! …",
  "OK make the plan!",
  "ok make the plan!"
];

test("a request to make, save or extend a plan picks Senior, also the short replies Router once sent to Junior", () => {
  // The chat's previous plan was completed, and the redesign had just been agreed in conversation.
  const plan = { status: "completed", revision: "previous", outline: "# Contact list\n- [x] List contacts",
    progressRevision: "", progressOutline: "" };
  const messages = [
    { role: "user", text: "Let's redesign the contact page around threads." },
    { role: "assistant", text: "[1] Shall I make a plan from this redesign?\n[2] Should the replies go in a plan too?" }
  ];
  for (const message of PLAN_REQUESTS_ROUTED_TO_JUNIOR) {
    const prompt = assistantRoutingPrompt({ message, messages, plan });
    const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
    assert.equal(input.message, message);
    assert.deepEqual(input.plan, plan);
    assert.deepEqual(input.messages, messages);
    assert.match(prompt, /Otherwise pick senior to make, change or extend a plan, to review or clean up existing work, for a question about a plan/);
    // The latest message decides, and the phrasings Router once sent to Junior are named as Senior's.
    assert.match(prompt, /Decide from the latest message first: earlier messages only resolve what it refers to/);
    assert.match(prompt, /A short reply that agrees to making a plan, answers a question about one or adds work to the current or a completed plan is about a plan, so senior/);
    for (const example of ["OK make the plan!", "1, yes make a plan from it", "IN THE SAME PLAN: also add the export", "ok, go ahead and plan it"]) {
      assert.ok(prompt.includes(`"${example}"`), example);
    }
  }
});

// An Auto chat's Senior ended a turn with a numbered question recommending an action outside the application's files;
// Router took the person's "YES!!!" for conversation, whose turn answered that it could not act and gave the person the
// issue to file, and took "I authorise you to do it" for conversation again.
const ACCEPTED_OFFERS = [
  ["YES!!!", "1. Should I open an issue in the dependency's tracker asking its check to skip the folders the app's lint already ignores? Recommended: yes."],
  ["WTF! I authorise you to do it!!!! NOW!", "I can't file it from this turn: this turn can only answer and investigate. Here is the issue to file."],
  ["1, yes", "1. Shall I push the fix to its branch? Recommended: yes."],
  ["go ahead", "Want me to send the summary to the team channel?"]
];

// They needed a class of their own only while a turn that answered could not act; now either model acts on them.
test("an accepted offer to act reaches Router with the offer it accepts, and Router only picks the model for it", () => {
  for (const [message, offer] of ACCEPTED_OFFERS) {
    const prompt = assistantRoutingPrompt({ message, messages: [{ role: "user", text: "Run the checks." }, { role: "assistant", text: offer }] });
    const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
    assert.equal(input.message, message);
    assert.equal(input.messages.at(-1).text, offer, "Router reads the offer the reply accepts");
    assert.match(prompt, /Both may do anything the request asks/u);
    assert.doesNotMatch(prompt, /authorises exactly that action|acts on nothing/u);
  }
});

// The owner, 22 Dec 2026: no level hands its request on; a cheap turn acts at once, and makes the plan change itself.
test("every level's turn may act and change a plan itself: nothing tells it to hand the request on", () => {
  const text = "YES!!!";
  for (const mode of ["junior", "senior", "custom"]) {
    const prompt = assistantModePrompt(mode, text);
    assert.match(prompt, /You may edit application files when requested\./u);
    assert.match(prompt, /Read both documents before you change it with vibe64-helper plan, and never mark it completed\./u);
    assert.doesNotMatch(prompt, /\bplan (?:act|handoff)\b|Do not edit application files|planning-only|Senior is making the plan/u);
    assert.ok(prompt.endsWith(text));
  }
  assert.doesNotMatch(workPlanInstructions(), /\bplan (?:act|handoff)\b|require Senior|Junior may update/u);
});

test("explicit closure by scope reduction picks Senior, and every turn records the deferral before the plan is reported finished", () => {
  const plan = { status: "active", revision: "scope", outline: "# Notifications\n- [x] In-app notifications\n- [ ] Real email delivery",
    progressRevision: "evidence", progressOutline: "In-app delivery tested. SMTP setup is missing." };
  const prompt = assistantRoutingPrompt({ message: "Finish without actual emails; keep email setup and delivery testing for before release.", plan });
  const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
  assert.deepEqual(input.plan, plan);
  assert.match(prompt, /pick senior to make, change or extend a plan/);
  // The deferral rules, once Auto's implementation intent's, are the plan guidance every turn hears.
  const guidance = workPlanInstructions();
  assert.match(guidance, /record the exact deferred requirement and its agreed timing/);
  assert.match(guidance, /before removing it from Plan's current acceptance scope/);
  assert.match(guidance, /Preserve completed implementation evidence and do not perform deferred work/);
  assert.match(guidance, /Making or changing a plan, or the person agreeing to one, never authorises building it/);
  // The turn reports the plan finished once every item is proven; the plan's Review and Deslop then completes it.
  const coding = assistantWorkflowInstructions({ mode: "auto", stage: "implementation", reviewsPlan: true });
  assert.match(coding, /A plan you report finished \(handoff with its revisions, every item proven\) goes on to the plan's Review and Deslop, one Senior turn that completes it/);
});

test("workflow instructions delegate outcomes to the admitted agent and retain rework of a plan", () => {
  const prompt = assistantWorkflowInstructions({ mode: "auto", stage: "review" });
  assert.match(prompt, /continue, handoff, wait, or complete/);
  // Rework goes back to the request's own implementation, on its own model (the owner, 22 Dec 2026: Auto picks one).
  assert.match(prompt, /in the plan's Review and Deslop, where handoff returns substantial necessary rework to the request's implementation/);
  assert.match(prompt, /explicit Stop/iu);
  assert.match(prompt, /in the plan's Review and Deslop only, that you verified every item, each proven \(- \[x\]\), and completed the plan/);
  assert.match(prompt, /Never start a pass on your own: passes run when the person starts them/);
  assert.doesNotMatch(prompt, /Passes items|plan's passes|Never archive the plan yourself|Senior-only/u);
  // Auto's request is its level's own: its turns hear exactly a Senior chat's words.
  for (const stage of ["implementation", "review"]) {
    assert.equal(assistantWorkflowInstructions({ mode: "auto", stage }), assistantWorkflowInstructions({ mode: "senior", stage }), stage);
  }
  // A direct chat's agent ends its own work, except that a plan it reports finished goes on to the plan's Review and Deslop.
  const direct = assistantWorkflowInstructions({ mode: "junior", stage: "implementation" });
  assert.match(direct, /continue, handoff, wait, or complete/);
  assert.match(direct, /Outside it nobody completes a plan/);
  for (const [state, told] of [[{ mode: "senior", resolvedMode: "senior", reviewsPlan: true }, true],
    [{ mode: "junior", resolvedMode: "junior", reviewsPlan: true }, true], [{ mode: "senior", resolvedMode: "senior", reviewsPlan: false }, false]]) {
    const text = assistantWorkflowInstructions({ ...state, stage: "implementation" });
    assert.equal(/goes on to the plan's Review and Deslop, one Senior turn that completes it/u.test(text), told, JSON.stringify(state));
    assert.equal(/the person's Continue starts it once the plan is finished/u.test(text), !told, JSON.stringify(state));
  }
  assert.doesNotMatch(direct, /Senior review back to Junior|in one more turn|Automatic (Review|Deslop)/);
  assert.match(assistantWorkflowInstructions({ mode: "senior", stage: "implementation" }), /handoff reports the requested work finished and changed files; the work then ends\./);
});

test("every turn that reports an outcome is told the person sees only its final response, so the whole reply goes there", () => {
  const reply = "The outcome only informs Vibe64: the person sees your final response, never your reasoning or tool calls, so put your complete reply, including any question, in your final response.";
  for (const mode of ["auto", "senior", "junior", "custom"]) for (const state of [{ stage: "implementation" },
    { stage: "implementation", followup: { messageId: "followup-1" } }, { stage: "review", followup: { messageId: "followup-2" } }]) {
    const prompt = assistantWorkflowInstructions({ mode, workflow: true, ...state }, { autoSave: true });
    assert.equal(prompt.split(reply).length - 1, 1, `${mode} ${JSON.stringify(state)}`);
    assert.ok(prompt.indexOf(reply) > prompt.indexOf("report one outcome through vibe64-helper plan outcome"), "it follows the outcome it explains");
  }
});

// Either way, the turn records the commit message every Save uses.
const SAVE_MESSAGE = " Whenever you finish a piece of work, and before `vibe64-helper session save`, record its commit message with `vibe64-helper session save-message` (the message on stdin) after your last edit, covering all the work since the last Save: the next Save, the person's included, commits it word for word in this session's repository and each connected one only while their files are as they were when you recorded it, and, when none is recorded, it carries the messages of the commits you made yourself. Its subject says what changed; for a fix its body gives `Symptom:` (the exact error text, word for word), `Cause:`, `Class:` (what else could fail the same way, and what was checked) and `Guard:` when a check now catches it.";
const SAVE_ON = "Vibe64 saves this work automatically once it is finished, after the plan's Review and Deslop. Before then, save each finished and checked stage of a plan, or a finished piece of work, yourself with `vibe64-helper session save`, never mid-edit, running `vibe64-helper session update` first when session status says this session is behind; once it has saved, tell the other sessions you are working with, so they update before building on the old code. After your complete reply, say what you saved or that the work will be saved automatically, as a note that never replaces the reply, since the person reads only your final response; never ask the person to press Save." + SAVE_MESSAGE;
const SAVE_OFF = "This chat's settings turn automatic save off: the person saves finished work with the Save button, and `vibe64-helper session save` refuses in this chat." + SAVE_MESSAGE;

test("workflow instructions say what happens with saving, as the chat's Automatically save changes switch decides", () => {
  for (const mode of ["auto", "senior", "junior", "custom"]) for (const stage of ["implementation", "review"]) {
    const state = { mode, stage, workflow: true };
    const on = assistantWorkflowInstructions(state, { autoSave: true });
    assert.ok(on.endsWith(`\n${SAVE_ON}`), `${mode} ${stage}: ${on}`);
    assert.ok(!on.includes(SAVE_OFF));
    const off = assistantWorkflowInstructions(state, { autoSave: false });
    assert.ok(off.endsWith(`\n${SAVE_OFF}`), `${mode} ${stage}: ${off}`);
    assert.ok(!off.includes(SAVE_ON));
  }
  // A request outside a workflow saves nothing, so it says nothing about saving.
  const outside = assistantWorkflowInstructions({ mode: "auto", stage: "implementation", workflow: false }, { autoSave: true });
  assert.ok(!outside.includes(SAVE_ON) && !outside.includes(SAVE_OFF));
  // The instruction and the save itself read the same switch.
  const metadata = (saved) => ({ assistant_routing: JSON.stringify({ mode: "senior", ...saved }) });
  assert.equal(savesAutomatically(metadata({ autoSave: true })), true);
  assert.equal(savesAutomatically(metadata({ autoSave: false })), false);
  assert.equal(savesAutomatically({}), false, "a chat with no saved preferences runs no workflow to save");
  assert.equal(savesAutomatically({ assistant_routing: JSON.stringify({ mode: "senior", deslop: true, autoSave: true }) }), false,
    "unreadable preferences save nothing");
});

test("every level implementing a plan is told the work continues, since the plan's Review and Deslop follows; every other turn ends normally", () => {
  const continues = "When you report continue or handoff, this piece of work continues automatically after your turn, unless your final reply ends with numbered questions for the person, which wait for their answer: end your final reply with what you changed and what you verified, and don't use it to ask the person to try, publish or deploy the work or to offer next steps.";
  const save = (autoSave) => autoSave ? SAVE_ON : SAVE_OFF;
  for (const mode of ["auto", "senior", "junior", "custom"]) for (const resolvedMode of ["junior", "senior"]) for (const planInvolved of [true, false]) {
    for (const autoSave of [true, false]) {
      const state = { mode, resolvedMode, planInvolved, workflow: true };
      const label = `${mode} ${resolvedMode} plan ${planInvolved} save ${autoSave}`;
      // The owner, 22 Dec 2026: levels differ only in model, so Auto's Junior alone no longer hears it.
      const follows = planInvolved;
      const implementation = assistantWorkflowInstructions({ ...state, stage: "implementation" }, { autoSave });
      assert.ok(implementation.endsWith(follows ? `\n${continues}\n${save(autoSave)}` : `\n${save(autoSave)}`), label);
      assert.equal(implementation.split(continues).length - 1, follows ? 1 : 0, label);
      // The plan's Review and Deslop ends its turn's work; nothing follows it but the save.
      const check = assistantWorkflowInstructions({ ...state, stage: "review" }, { autoSave });
      assert.ok(check.endsWith(`\n${save(autoSave)}`) && !check.includes(continues), label);
    }
  }
  // Requests outside a workflow (an explicit task, generated work, a goal, a temporary chat or a lesson) say nothing of it.
  const plan = { resolvedMode: "junior", planInvolved: true };
  assert.ok(!assistantWorkflowInstructions({ mode: "auto", stage: "implementation", workflow: false, ...plan }, { autoSave: true }).includes(continues));
  // A turn of any level working while the plan is active may be executing it, so it hears that the work continues.
  for (const mode of ["auto", "senior"]) {
    const executing = { mode, stage: "implementation", workflow: true, resolvedMode: "senior", workPlan: { status: "active" } };
    assert.ok(assistantWorkflowInstructions(executing, { autoSave: true }).includes(continues), mode);
  }
  // It never names what follows, so the implementation stays as careful as ever.
  assert.doesNotMatch(continues, /review|deslop|ui pass|senior|save/iu);
});
test("a task's intent sets what its turn does independently of the selected role", () => {
  const text = "The original human text.";
  assert.match(assistantModePrompt("senior", text), /You may edit application files when requested/);
  // Auto's conversation, planning and implementation intents are gone (the owner, 22 Dec 2026): a role's turn is its own.
  for (const intent of ["conversation", "planning", "implementation"]) {
    assert.equal(assistantModePrompt("junior", text, { intent }), assistantModePrompt("junior", text), intent);
  }
  assert.match(assistantModePrompt("review", text), /may directly fix in-scope defects/);
  assert.ok(assistantModePrompt("review", text).endsWith(text));
  assert.match(assistantModePrompt("deslop", text), /You may edit code for behavior-preserving cleanup/);
  assert.match(assistantModePrompt("deslop", text), /Do not implement features/);
  assert.ok(assistantModePrompt("deslop", text).endsWith(text));
  assert.match(assistantModePrompt("ui_pass", text), /Perform the UI pass directly using the project's UI pass guidance/);
  assert.match(assistantModePrompt("ui_pass", text), /Do not implement features/);
  assert.match(assistantModePrompt("senior", text, { intent: "ui_pass" }), /^\[Vibe64 role: Senior\.[^\n]*\]\nPerform the UI pass directly/u);
  assert.doesNotMatch(assistantModePrompt("senior", text, { intent: "ui_pass" }), /Ready to try/);
  assert.ok(assistantModePrompt("ui_pass", text).endsWith(text));
});

test("a pass turn's scope, and the plan's Review and Deslop's, takes in the session's connected copies, each named, and its reply says which it covered; no other turn's does", () => {
  const request = "Run the UI pass on the whole app.";
  const connected = ["ui-kit", "billing"];
  // A pass is its purpose's own turn; a pass the person starts keeps Senior's role with the pass as intent.
  for (const [mode, intent] of [["pass", "pass"], ["ui_pass", "ui_pass"], ["senior", "ui_pass"], ["senior", "deslop"], ["deslop", ""]]) {
    const prompt = assistantModePrompt(mode, request, { intent, connected });
    assert.match(prompt, /This app is built from this repository and its connected repositories, this session's own copies at `\.\.\/connected\/ui-kit` and `\.\.\/connected\/billing`, which you edit like this source and Save covers\./u, `${mode} ${intent}`);
    assert.match(prompt, /a run over the whole app or a section of it reads and fixes that code wherever it is, here or in a copy, for what the app takes from each; a run over changes reads the changes made in the copies too\. Say in your final reply which repositories it covered\./u);
    assert.ok(prompt.endsWith(`\n\n${request}`), "Genesis's request stays the message's last paragraph");
  }
  assert.match(assistantModePrompt("pass", request, { intent: "pass", connected: ["ui-kit"] }), /own copies at `\.\.\/connected\/ui-kit`, which/u);
  // The plan's Review and Deslop is Senior's review turn that runs Genesis's Review and Deslop: its scope takes them in too.
  assert.match(assistantModePrompt("senior", request, { intent: "review", connected, runsPass: true }),
    /its connected repositories, this session's own copies at `\.\.\/connected\/ui-kit` and `\.\.\/connected\/billing`, which you edit like this source and Save covers\./u);
  for (const [mode, intent] of [["senior", "implementation"], ["senior", "planning"], ["review", ""], ["senior", "checks"], ["senior", ""]]) {
    assert.doesNotMatch(assistantModePrompt(mode, request, { intent, connected }), /connected repositories/u, `${mode} ${intent}`);
  }
  assert.doesNotMatch(assistantModePrompt("ui_pass", request), /connected repositories/u, "a session without copies");
});

// Item 25 (8 Dec 2026): a failing check is looked at in its environment before the code, and called environmental only
// with that evidence; the AI-run final check no longer forbids calling a failure environmental outright.
test("the AI-run final check looks at the environment first and calls a failure environmental only with evidence", () => {
  const message = assistantModePrompt("senior", "Run the plan's final check.", { intent: "checks" });
  assert.match(message, /Before treating a failing check as a defect in the code, check the environment it ran in/u);
  assert.match(message, /`vibe64-helper check status` \/ `check follow <id>` where the host has them/u);
  assert.match(message, /Call a failure environmental only with that evidence, and say what it is; with none, treat it as the code's\./u);
  assert.match(message, /never call one pre-existing; call one environmental only as/u);
  assert.doesNotMatch(message, /never call one pre-existing or environmental/u);
});

test("routing receipts and reviewer identity survive transcript storage and reload", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-transcript-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const create = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  const store = create();
  await store.createSession({ sessionId: "routing", runtimeKind: "genesis" });
  const assistantRouting = { requestedMode: "auto", resolvedMode: "review", reason: "implementation", parentMessageId: "code-request", settingsRevision: 2 };
  await store.writeConversationUserMessage("routing", { messageId: "review-request", text: "Automatic review", turnMetadata: {
    actorId: "app", actorDisplayName: "Automatic review", engineId: "codex",
    assistantSelection: recommend(catalog()).senior, assistantRouting
  } });
  await store.writeConversationAssistantMessage("routing", { text: "Checked the code." });
  const [turn] = await create().readConversationTail("routing");
  assert.deepEqual(turn.metadata.assistantRouting, assistantRouting);
  assert.equal(turn.metadata.actorDisplayName, "Automatic review");
  assert.equal(turn.metadata.assistantSelection.modelId, "gpt-6-astra");
});

test("review context can read five recent user messages instead of the default two", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-review-tail-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await store.createSession({ sessionId: "routing", runtimeKind: "genesis" });
  for (let i = 1; i <= 6; i++) {
    await store.writeConversationUserMessage("routing", { messageId: `user-${i}`, text: `User ${i}` });
  }
  assert.deepEqual((await store.readConversationTail("routing")).map(turn => turn.user.text), ["User 5", "User 6"]);
  assert.deepEqual((await store.readConversationTail("routing", { userLimit: 5 })).map(turn => turn.user.text),
    ["User 2", "User 3", "User 4", "User 5", "User 6"]);
});

test("routing saves are atomic, revision-checked, private and preserve unreadable state", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const store = createAssistantRoutingStore({ systemRoot: root });
  assert.deepEqual(await store.read(), { schemaVersion: 5, revision: 0, owner: {}, nonOwner: {} });
  const { senior, junior } = recommend(catalog());
  const first = await store.write({ owner: { senior, junior, colleague: { follows: "senior" } }, nonOwner: {} }, 0);
  assert.equal(first.revision, 1);
  await assert.rejects(store.write({ owner: {}, nonOwner: {} }, 0), /another tab/);
  assert.deepEqual(await store.read(), first);
  // The editor's own record, in its private state (trustedSessionRecords.js).
  const file = path.join(root, "editor-private", "ai-connections", "routing.json");
  for (const owner of [{ colleague: { follows: "junior" }, fix: { follows: "colleague" } }, { senior: { follows: "junior" } },
    { colleague: { follows: "colleague" } }, { colleague: { follows: "senior", extra: true } }, { sharedBackup: senior }]) {
    await assert.rejects(store.write({ owner, nonOwner: {} }, 1), /unsupported shape/);
  }
  await assert.rejects(store.write({ owner: {}, nonOwner: { senior } }, 1), /unsupported shape/, "team members have no main chat roles");
  await assert.rejects(store.write({ owner: { senior, junior: { ...junior, engineId: "opencode" } }, nonOwner: {} }, 1), /same tool/);
  await writeFile(file, JSON.stringify({ schemaVersion: 4, revision: 1, orchestrators: {} }));
  await assert.rejects(store.read(), (error) => error.code === "vibe64_assistant_routing_upgrade_required");
  await writeFile(file, "broken");
  await assert.rejects(store.write({ owner: {}, nonOwner: {} }, 1), /unreadable/);
  assert.equal(await readFile(file, "utf8"), "broken");
});

test("Accounts reads and saves both setups for the owner only and refuses personal team models per field", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-accounts-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{ id: "codex", transportId: "codex_app_server", async capabilities() { return catalog(); } },
      { id: "opencode", transportId: "opencode_server", async capabilities() { return catalog(["deepseek"], "opencode"); } }],
    readAssistantAccess: async ({ modelProviderId }) => ({ available: true, ownerOnly: modelProviderId === "openai", connectionIdentity: `fixture-${modelProviderId}` })
  });
  // A literal environment: nothing the shell exports changes where Accounts looks (its roots are this test's own).
  const env = { APP_ENV: "test" };
  const service = createService({
    env,
    invalidateAgentRuntimes: async () => null,
    publishAccountChanged: async () => null,
    publishAuthSessionChanged: async () => null,
    accountRuntime: createAccountsRuntime({ env, systemRoot: root, targetRoot: root,
      requireAiManagement: ({ vibe64User } = {}) => vibe64User?.role === "owner" ? null : { ok: false, error: "Owner required" } }),
    inspectRoutingConfiguration: (configuration, options) => manager.inspectRoutingConfiguration(configuration, options) });
  assert.equal(service.readModelRoutingWorkflows, undefined, "the per-tool workflow read is gone");
  const owner = { role: "owner" };
  const data = await service.readModelRouting({});
  assert.equal(data.ok, true, JSON.stringify(data));
  assert.deepEqual(data.team, { available: false, ownerName: "", memberCount: 0 });
  assert.deepEqual([data.setups.owner.roles.senior.value, data.setups.owner.roles.senior.configured], [null, false]);
  assert.equal(data.setups.nonOwner.roles.colleague.choices.some(({ modelProviderId }) => modelProviderId === "openai"), false,
    "team pickers list no personal choices");
  const recommendations = recommend(catalog());
  const input = { revision: data.revision, owner: Object.fromEntries(SCORED_ROLES.map((role) => [role, recommendations[role]])) };
  assert.equal((await service.saveModelRouting(input)).ok, false);
  const saved = await service.saveModelRouting({ ...input, vibe64User: owner });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.setups.owner.roles.junior.value.modelId, "gpt-6-sol");
  assert.equal(saved.setups.owner.roles.junior.value.selectionSource, "recommended");
  assert.equal((await service.saveModelRouting({ ...input, vibe64User: owner })).ok, false, "a stale revision is refused");
  const personal = await service.saveModelRouting({ revision: saved.revision, nonOwner: { colleague: recommendations.senior }, vibe64User: owner });
  assert.equal(personal.ok, false);
  assert.equal(personal.fieldErrors["nonOwner.colleague"], "Team members can't use personal plans. Choose a Workspace-use model.");
  const split = await service.saveModelRouting({ revision: saved.revision, owner: { junior: { ...recommendations.junior, engineId: "opencode", agentId: "opencode", modelProviderId: "deepseek", modelId: "deepseek-flash" } }, vibe64User: owner });
  assert.equal(split.fieldErrors["owner.junior"], "Senior and Junior must run in the same tool.");
  const team = await service.initializeModelRouting({ setup: "nonOwner", vibe64User: owner,
    preferProvider: { modelProviderId: "deepseek", engineId: "codex" } });
  assert.equal(team.ok, true, JSON.stringify(team));
  const filled = await createAssistantRoutingStore({ systemRoot: root }).read();
  assert.equal(filled.nonOwner.quickHelper.modelProviderId, "deepseek");
  assert.deepEqual([filled.nonOwner.fix, filled.nonOwner.explain], [{ follows: "colleague" }, { follows: "quickHelper" }]);
  assert.deepEqual(filled.owner, (await createAssistantRoutingStore({ systemRoot: root }).read()).owner);
  assert.deepEqual((await service.initializeModelRouting({ setup: "nonOwner", vibe64User: owner })).initialized, [], "filled roles are kept");
});

test("the main AI changes with the Senior or Junior tool or model, not a thinking level, Router or first setup", () => {
  const senior = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "openai", modelId: "gpt-6-sol", variantId: "high" };
  const owner = { senior, junior: senior, router: senior };
  assert.equal(assistantMainAiChanged({}, owner), false, "a first setup has no previous main AI");
  assert.equal(assistantMainAiChanged(owner, { ...owner, senior: { ...senior, variantId: "low" } }), false, "a thinking level change keeps the main AI");
  assert.equal(assistantMainAiChanged(owner, { ...owner, router: { ...senior, modelId: "gpt-6-luna" } }), false);
  assert.equal(assistantMainAiChanged(owner, { ...owner, junior: { ...senior, modelId: "gpt-6-luna" } }), true);
  assert.equal(assistantMainAiChanged(owner, { ...owner, senior: { ...senior, engineId: "opencode" } }), true);
});

function routingFixture() {
  const codex = catalog();
  const opencode = { ...catalog(["openai"]), engineId: "opencode", label: "OpenCode",
    defaults: { agentId: "build", modelProviderId: "opencode", modelId: "zen-model", variantId: "" },
    agents: [{ id: "build", mode: "primary" }],
    modelProviders: [{ id: "opencode", label: "Zen", connected: true, models: [
      { id: "zen-model", label: "Zen model", status: "available", variants: [], capabilities: { toolcall: true } }
    ] }] };
  const connectionAccess = [
    { engineId: "codex", modelProviderId: "openai", ownerOnly: true, available: true, connectionIdentity: "native-login-1" },
    { engineId: "codex", modelProviderId: "deepseek", ownerOnly: false, available: true, connectionIdentity: "deepseek-key-1" },
    { engineId: "codex", modelProviderId: "zai-coding-plan", ownerOnly: true, available: true, connectionIdentity: "glm-plan-1" },
    { engineId: "opencode", modelProviderId: "opencode", ownerOnly: false, available: true, connectionIdentity: "workspace-zen" }
  ];
  const roles = recommend(codex);
  // Resolver/access cases keep explicit shared DeepSeek routes independently of recommendation policy.
  roles.junior = routingAssignmentSelection(codex, { ...roles.junior, modelProviderId: "deepseek", modelId: "deepseek-flash" });
  roles.quickHelper = { ...roles.junior, variantId: "low" };
  roles.router = { ...roles.quickHelper };
  const zen = recommend(opencode).senior;
  const configuration = { revision: 4, owner: roles,
    nonOwner: { colleague: zen, quickHelper: roles.quickHelper, fix: { follows: "colleague" }, explain: { follows: "quickHelper" } } };
  const input = { actor: { id: "member", role: "member" }, configuration, catalogs: [codex, opencode], connectionAccess };
  return { input, roles, zen, resolve: (purpose, options = {}) => resolveAssistantPurpose({ ...input, purpose, ...options }) };
}

test("shipped score JSON has complete bounded scores and unique exact route identities", () => {
  const identities = new Set();
  for (const row of routingScores.models) {
    const key = JSON.stringify([row.engineId, row.modelProviderId, row.modelId]);
    assert.ok(!identities.has(key), key);
    identities.add(key);
    assert.ok(["codex", "claude", "opencode"].includes(row.engineId));
    assert.ok(row.modelProviderId && row.modelId);
    for (const role of SCORED_ROLES) assert.equal(routingModelScore(row, role), row.scores[role]);
  }
  for (const scores of [routingScores.defaultScores, ...Object.values(routingScores.providerDefaultScores), ...routingScores.models.map(({ scores }) => scores)]) {
    assert.deepEqual(Object.keys(scores).sort(), [...SCORED_ROLES].sort());
    for (const value of Object.values(scores)) assert.ok(Number.isInteger(value) && value >= 1 && value <= 10);
  }
});

test("scores do not admit unsupported Codex history routes; isolated Router has its own compatibility", () => {
  const engine = catalog();
  engine.modelProviders.find(({ id }) => id === "deepseek").models.push({ id: "deepseek-unqualified", label: "deepseek-unqualified", status: "available", variants: [{ id: "high" }] });
  const choice = (modelId, options) => routingModelChoices(engine, options).find((candidate) => candidate.modelId === modelId);
  // Curated models follow JSKIT's live Codex history qualification.
  for (const modelId of ["deepseek-flash", "deepseek-v4-pro"]) {
    assert.equal(Boolean(choice(modelId).compatibilityError), curatedCodexModel(modelId, "deepseek").codexHistoryRouting !== true, modelId);
    assert.equal(choice(modelId, { purpose: "request_routing" }).compatibilityError, "", modelId);
  }
  assert.ok(choice("deepseek-unqualified").compatibilityError);
  const ordinary = choice("deepseek-flash");
  engine.modelProviders.push({ id: "unqualified", connected: true, models: [{ id: "gpt-6-astra", status: "available", variants: [] }] });
  assert.ok(routingModelChoices(engine, { purpose: "request_routing" }).find(({ modelProviderId }) => modelProviderId === "unqualified").compatibilityError);
  assert.equal(routingModelScore({ ...ordinary, modelId: "fake-deepseek-flash" }, "junior"), 4);
});

test("equal recommendations prefer Claude Code, then saved choices, then a stable order", () => {
  const catalogs = [["claude", "claude_stream_json"], ["codex", "codex_app_server"], ["opencode", "opencode_server"]].map(([engineId, transportId]) => ({
    ...catalog(["deepseek"]), engineId, transportId,
    defaults: { agentId: engineId, modelProviderId: "deepseek", modelId: "deepseek-flash", variantId: "low" },
    agents: [{ id: engineId, mode: "primary" }]
  }));
  const connectionAccess = catalogs.map(({ engineId }) => ({ engineId, modelProviderId: "deepseek", ownerOnly: false, available: true }));
  for (const ordered of [catalogs, [...catalogs].reverse()]) {
    const roles = recommend(ordered, { connectionAccess });
    for (const role of ["router", "quickHelper"]) assert.deepEqual([roles[role].engineId, roles[role].modelId], ["claude", "deepseek-flash"], role);
  }
  const unavailable = connectionAccess.map((access) => ({ ...access, available: access.engineId !== "claude" }));
  const values = { quickHelper: recommend(catalogs[2], { connectionAccess }).quickHelper };
  assert.equal(recommend(catalogs, { connectionAccess: unavailable, values }).quickHelper.engineId, "opencode",
    "an unavailable connection cannot win; the saved choice breaks the remaining tie");
});

test("main chat always uses the owner setup; everyone else's helpers use their own setup", () => {
  for (const purpose of MAIN_CHAT_PURPOSES) {
    for (const actor of [null, { role: "owner" }, { role: "member" }]) assert.equal(assistantRoutingSetupFor(purpose, actor), "owner", purpose);
  }
  for (const purpose of Object.keys(ASSISTANT_PURPOSE_ROLES).filter((purpose) => !MAIN_CHAT_PURPOSES.includes(purpose))) {
    assert.equal(assistantRoutingSetupFor(purpose, null), "nonOwner", `${purpose}: no person is the owner only by the server's rule`);
    assert.equal(assistantRoutingSetupFor(purpose, null, { owner: true }), "owner", `${purpose}: the standalone editor's one person`);
    assert.equal(assistantRoutingSetupFor(purpose, { role: "owner" }, { owner: false }), "nonOwner", purpose);
    assert.equal(assistantRoutingSetupFor(purpose, { role: "owner" }), "owner", purpose);
    assert.equal(assistantRoutingSetupFor(purpose, { role: "member" }), "nonOwner", purpose);
  }
  assert.equal(assistantRoutingSetupFor("custom", { role: "member" }, { temporaryChat: true }), "nonOwner",
    "a temporary chat's Custom model is the person's own choice");
});

test("team members never reach main chat models; their messages need the owner's approval", () => {
  const f = routingFixture();
  for (const purpose of ["senior", "junior", "auto", "review", "deslop", "ui_pass", "pass", "request_routing"]) {
    const member = f.resolve(purpose, { reviewEnabled: purpose === "auto" });
    assert.deepEqual([member.available, member.reasonCode, member.approvalRequired], [false, "vibe64_main_chat_approval_required", true], purpose);
    assert.equal(member.message, "Main chat runs on the owner's AI. Your messages wait for their approval.");
    assert.equal(member.effectiveSelection, null);
    const owner = f.resolve(purpose, { actor: { role: "owner" }, reviewEnabled: purpose === "auto" });
    assert.equal(owner.available, true, `${purpose}: ${owner.message}`);
    assert.equal(owner.setup, "owner");
  }
  assert.equal(f.resolve("custom", { override: { role: "custom", selection: f.zen } }).approvalRequired, true);
});

test("a team member's lesson runs main chat on the team setup without approval, never on a personal plan", () => {
  const f = routingFixture();
  const lesson = { practice: true };
  for (const purpose of MAIN_CHAT_PURPOSES.filter((purpose) => purpose !== "custom")) {
    assert.equal(assistantRoutingSetupFor(purpose, { role: "member" }, lesson), "nonOwner", purpose);
    assert.equal(assistantRoutingSetupFor(purpose, { role: "owner" }, lesson), "owner", `${purpose}: owner lessons are unchanged`);
    const member = f.resolve(purpose, { ...lesson, reviewEnabled: purpose === "auto" });
    assert.equal(member.available, true, `${purpose}: ${member.message}`);
    assert.equal(member.setup, "nonOwner");
    assert.equal(member.approvalRequired, undefined);
  }
  const senior = f.resolve("senior", lesson);
  assert.deepEqual([senior.effectiveSelection.modelId, senior.connectionIdentity], ["zen-model", "workspace-zen"], "Senior is the team Colleague");
  assert.deepEqual(Object.values(senior.seniorJuniorPair).map(({ effectiveSelection }) => effectiveSelection.modelId), ["zen-model", "zen-model"]);
  const auto = f.resolve("auto", { ...lesson, reviewEnabled: true });
  assert.deepEqual([auto.seniorJuniorPair.junior.effectiveSelection.modelId, auto.router.modelId], ["zen-model", "deepseek-flash"],
    "Router is the team Quick helper");
  assert.equal(f.resolve("custom", { ...lesson, override: { role: "custom", selection: f.zen } }).available, true,
    "the learner may choose any team model");
  const personal = f.resolve("custom", { ...lesson, override: { role: "custom", selection: f.roles.senior } });
  assert.deepEqual([personal.available, personal.reasonCode], [false, "vibe64_assistant_owner_required"]);
  // The owner's personal Senior is never reached, even when the team Colleague is missing.
  delete f.input.configuration.nonOwner.colleague;
  for (const purpose of ["senior", "junior", "auto"]) {
    const missing = f.resolve(purpose, lesson);
    assert.deepEqual([missing.available, missing.reasonCode, missing.message], [false, "vibe64_team_ai_role_unconfigured",
      "The workspace owner hasn't chosen a Colleague model for team members yet."], purpose);
  }
  f.input.configuration.nonOwner.colleague = f.roles.senior;
  assert.equal(f.resolve("senior", lesson).reasonCode, "vibe64_assistant_owner_required");
  assert.equal(f.resolve("senior").approvalRequired, true, "outside a lesson members still wait for approval");
});

test("dispatch knows a lesson from its practice project, never from its input", async () => {
  const f = routingFixture();
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{ id: "codex", transportId: "codex_app_server" }, { id: "opencode", transportId: "opencode_server" }],
    readAssistantAccess: async ({ engineId, modelProviderId }) => f.input.connectionAccess
      .find((fact) => fact.engineId === engineId && fact.modelProviderId === modelProviderId)
  });
  const member = { vibe64User: f.input.actor, configuration: f.input.configuration };
  const inspect = () => manager.inspectAssistantPurposes({ practice: true }, member);
  assert.equal((await inspect()).senior.approvalRequired, true);
  const lesson = await runWithPracticeProjectContext("lesson-test", { slug: `training-${"b".repeat(32)}` }, inspect);
  assert.deepEqual([lesson.senior.available, lesson.senior.setup, lesson.senior.effectiveSelection.modelId], [true, "nonOwner", "zen-model"]);
  const practiceRuntime = { projectContextRoot: `/projects/training-${"c".repeat(32)}` };
  const followup = await manager.inspectAssistantPurposes({}, { ...member, runtime: practiceRuntime });
  assert.equal(followup.auto.available, true, "work after the request still knows its lesson");
});

test("Same as follows one role of the same setup and names the followed role", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  const ownerColleague = f.resolve("colleague", owner);
  assert.deepEqual([ownerColleague.role, ownerColleague.setup, ownerColleague.followedRole], ["colleague", "owner", "senior"]);
  assert.equal(ownerColleague.effectiveSelection.modelId, "gpt-6-astra");
  assert.equal(f.resolve("fix", owner).effectiveSelection.modelId, "deepseek-flash");
  const memberColleague = f.resolve("colleague");
  assert.deepEqual([memberColleague.setup, memberColleague.followedRole, memberColleague.effectiveSelection.modelId], ["nonOwner", "", "zen-model"]);
  const fix = f.resolve("fix");
  assert.deepEqual([fix.followedRole, fix.effectiveSelection.modelId, fix.connectionIdentity], ["colleague", "zen-model", "workspace-zen"]);
  for (const purpose of ["source_explanation", "database_assistant", "lesson_review"]) {
    const explain = f.resolve(purpose);
    assert.deepEqual([explain.role, explain.followedRole, explain.effectiveSelection.modelProviderId], ["explain", "quickHelper", "deepseek"], purpose);
    assert.deepEqual(explain.executionProfileRequest, { profileId: "helper", workloadId: purpose });
  }
  for (const purpose of ["commit_title", "session_title", "prompt_hint", "conversation_summary", "voice_turn", "quick_helper"]) {
    assert.equal(f.resolve(purpose).role, "quickHelper", purpose);
    assert.equal(f.resolve(purpose).available, true, purpose);
  }
  delete f.input.configuration.nonOwner.colleague;
  assert.deepEqual([f.resolve("fix").reasonCode, f.resolve("fix").message], ["vibe64_team_ai_role_unconfigured",
    "The workspace owner hasn't chosen a Colleague model for team members yet."]);
  f.input.configuration.owner.quickHelper = null;
  assert.deepEqual([f.resolve("source_explanation", owner).reasonCode, f.resolve("source_explanation", owner).message],
    ["vibe64_assistant_role_unconfigured", "Choose a Quick helper model in Models."]);
  f.input.configuration.owner.explain = null;
  assert.equal(f.resolve("source_explanation", owner).message, "Choose an Explain & check model in Models.");
});

test("a personal model in the team setup is refused at use while the owner keeps it", () => {
  const f = routingFixture();
  f.input.configuration.nonOwner.colleague = f.roles.senior;
  const member = f.resolve("colleague");
  assert.equal(member.available, false);
  assert.equal(member.reasonCode, "vibe64_assistant_owner_required");
  assert.equal(member.message, "This team model uses a personal plan. The workspace owner must choose a Workspace-use model.");
  assert.equal(f.resolve("colleague", { actor: { role: "owner" } }).effectiveSelection.modelId, "gpt-6-astra");
  const custom = f.resolve("custom", { temporaryChat: true, override: { role: "custom", selection: f.roles.senior } });
  assert.equal(custom.message, "This custom model uses a personal connection. Choose a model you can access.");
  assert.equal(f.resolve("custom", { temporaryChat: true, override: { role: "custom", selection: f.zen } }).available, true);
});

test("Senior and Junior run in one tool; no result carries Backup fields", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  for (const purpose of [...Object.keys(ASSISTANT_PURPOSE_ROLES), "auto"]) {
    for (const actor of [{ role: "owner" }, { role: "member" }]) {
      const result = f.resolve(purpose, { actor, override: purpose === "custom" ? { role: "custom", selection: f.zen } : undefined });
      assert.ok(!["backupUsed", "backupReason"].some((key) => Object.hasOwn(result, key)), purpose);
    }
  }
  assert.equal(f.resolve("junior", { ...owner, override: { role: "junior", selection: f.zen } }).message,
    "Senior and Junior overrides must run in your main AI's tool.");
  f.input.configuration.owner.junior = f.zen;
  assert.equal(f.resolve("junior", owner).message, "Senior and Junior must run in the same tool.");
});

test("old routing snapshots and chat preferences require the state upgrade", () => {
  const f = routingFixture();
  for (const configuration of [{ revision: 3, orchestrators: { codex: f.roles } }, { revision: 3 }]) {
    const result = f.resolve("junior", { actor: { role: "owner" }, configuration });
    assert.equal(result.reasonCode, "vibe64_assistant_routing_upgrade_required");
    assert.match(result.message, /predates the current AI setup/);
  }
  assert.throws(() => assistantRoutingPreferences({ mode: "senior", workflowEngineId: "codex" }),
    (error) => error.code === "vibe64_assistant_routing_upgrade_required");
  assert.deepEqual(assistantRoutingPreferences({ mode: "fix", autoSave: true }),
    { mode: "fix", autoSave: false, workInParallel: true, fullTestSuite: true });
  // A chat saved with the finishing switches missed 20261114-after-plan-passes; it is not read as the defaults.
  for (const saved of [{ mode: "senior", review: true, deslop: true, uiPass: true, autoSave: true },
    { mode: "fix", review: false, deslop: false, uiPass: false, autoSave: false }]) {
    assert.throws(() => assistantRoutingFromMetadata({ assistant_routing: JSON.stringify(saved) }),
      (error) => error.code === "vibe64_assistant_routing_upgrade_required", JSON.stringify(saved));
  }
  // A chat saved before Work in parallel existed reads with it on, its default: no upgrade needed.
  const current = { mode: "senior", autoSave: false };
  assert.deepEqual(assistantRoutingFromMetadata({ assistant_routing: JSON.stringify(current) }), { ...current, workInParallel: true, fullTestSuite: true });
});

const defaultSteps = { autoSave: true, workInParallel: true, fullTestSuite: true };
const customOverride = () => ({ override: { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
  modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "high", catalogRevision: revision } });

test("automatic save has its default and is saved in every main-chat mode; no chat holds passes after a plan", () => {
  assert.deepEqual(ASSISTANT_FINISHING_DEFAULTS, defaultSteps, "one constant holds the defaults");
  const fewest = { autoSave: false, workInParallel: false, fullTestSuite: false };
  for (const mode of ["auto", "senior", "junior"]) {
    assert.deepEqual(assistantRoutingPreferences({ mode }), { mode, ...defaultSteps }, mode);
    assert.deepEqual(assistantRoutingPreferences({ mode, ...fewest }), { mode, ...fewest }, mode);
  }
  assert.deepEqual(assistantRoutingPreferences({ mode: "auto" }), { mode: "auto", autoSave: true, workInParallel: true, fullTestSuite: true });
  const custom = assistantRoutingPreferences({ mode: "custom", autoSave: false, ...customOverride() });
  assert.deepEqual({ ...custom, override: undefined }, { mode: "custom", autoSave: false, workInParallel: true, fullTestSuite: true, override: undefined },
    "Custom carries the choice too");
  assert.deepEqual(assistantRoutingAutomation(null), defaultSteps);
  assert.deepEqual(assistantRoutingAutomation({ mode: "fix", ...fewest }), defaultSteps, "leaving Fix it with AI starts with the defaults");
  assert.deepEqual(ASSISTANT_NO_FINISHING, { autoSave: false, workInParallel: true, fullTestSuite: true });
});

test("a saved chat that still holds after-plan passes or an earlier release's finishing switches missed an upgrade and is refused", () => {
  for (const retired of [{ afterPlan: ["review", "security-pass"] }, { afterPlanDeep: [] }, { deslop: true }, { uiPass: false }, { review: true }]) {
    for (const mode of ["auto", "senior", "junior"]) {
      assert.throws(() => assistantRoutingFromMetadata({ assistant_routing: JSON.stringify({ mode, autoSave: true, ...retired }) }),
        { code: "vibe64_assistant_routing_upgrade_required" }, `${mode} ${JSON.stringify(retired)}`);
    }
  }
  assert.throws(() => assistantRoutingPreferences({ mode: "senior", autoSave: "yes" }), { code: "vibe64_assistant_auto_save_invalid" });
});

test("Automatically save changes names where it comes from", () => {
  assert.deepEqual(assistantAutoSaveNotice("turn-1"), { messageId: "assistant-finishing:autoSave:turn-1",
    text: "Save started automatically (Chat settings: Automatically save changes)" });
});

test("a review returns rework to the implementation that owns it", () => {
  // Only the plan's Review and Deslop sends rework back, to the request's own implementation, in Auto as in a direct chat.
  // Any other review reports what it needs (16 Dec 2026: its handoff reports the work finished, never rework).
  assert.match(assistantModePrompt("senior", "Change the form", { intent: "review" }), /report what it needs instead of starting it in this review/);
  const direct = assistantModePrompt("custom", "Change the form", { intent: "review", rework: "self" });
  assert.match(direct, /return to the request's own implementation through the workflow outcome command/);
  assert.doesNotMatch(direct, /hand back to Junior|another Senior review/);
  // A review outside a workflow has no outcome command to return through.
  const asked = assistantModePrompt("senior", "Change the form", { intent: "review", rework: "report" });
  assert.match(asked, /report what it needs instead of starting it in this review/);
  assert.doesNotMatch(asked, /workflow outcome command/);
});
test("a typed UI pass message names its scope as the request Genesis's ui-pass task receives", () => {
  const changes = "Run the UI pass on the changes the current task made.";
  const app = "Run the UI pass on the whole app.";
  for (const message of ["UI pass", "  ui pass! ", "UI-pass.", "UI pass: this task's changes", "UI pass: this task\u2019s changes", "UI pass on the changes"]) {
    assert.equal(uiPassRequest(message), changes, message);
    assert.equal(assistantExplicitTask({ message }), "ui-pass", message);
  }
  for (const message of ["UI pass: the whole app", "ui pass on the entire application.", "UI pass - whole app", "UI pass \u2014 the whole app"]) {
    assert.equal(uiPassRequest(message), app, message);
  }
  assert.equal(uiPassRequest("UI pass: the bookings pages."), "Run the UI pass on this section of the app: the bookings pages.");
  assert.equal(uiPassRequest("UI pass for Settings"), "Run the UI pass on this section of the app: Settings.");
  for (const message of ["What does UI pass do?", "UI pass: what is it?", "UI passes are slow", "Make the UI pass review faster", "Deslop"]) {
    assert.equal(uiPassRequest(message), "", message);
  }
  // A sender who names the UI pass by genesisTask, as Run in Passes does, chose it whatever the message says;
  // delivery sends that message verbatim.
  assert.equal(assistantExplicitTask({ message: "the bookings pages", genesisTask: "ui-pass" }), "ui-pass");
  assert.equal(assistantExplicitTask({ message: "UI pass the whole app.", genesisTask: "ui-pass" }), "ui-pass");
  assert.equal(assistantExplicitTask({ message: " Deslop. " }), "deslop");
  assert.equal(assistantExplicitTask({ message: "Deslop commit abc123.", genesisTask: "deslop" }), "deslop");
  assert.equal(assistantExplicitTask({ message: "Explain the UI pass" }), "");
  // Any pass the sender names, such as Run in the Passes list; admission accepts only one Genesis lists.
  assert.equal(assistantExplicitTask({ message: "Quality pass: the whole app", genesisTask: "quality-pass" }), "quality-pass");
  assert.deepEqual(ASSISTANT_TASK_PURPOSES, { deslop: "deslop", "ui-pass": "ui_pass" });
  assert.equal(assistantTaskPurpose("ui-pass"), "ui_pass");
  assert.equal(assistantTaskPurpose("quality-pass"), "pass");
  assert.equal(assistantTaskPurpose(""), "");
  assert.equal(assistantTaskPurpose(undefined), "");
});

test("Auto names missing assignments and preserves connection and access failure reasons", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  const roles = f.input.configuration.owner;
  const router = roles.router;
  roles.router = null;
  const missing = f.resolve("auto", owner);
  assert.equal(missing.available, false);
  assert.deepEqual(missing.missingRoles, ["router"]);
  assert.equal(missing.message, "Auto needs a Router model. Choose one in Models.");
  const senior = roles.senior;
  roles.senior = null;
  assert.equal(f.resolve("auto", owner).message, "Auto needs models for Senior and Router. Choose them in Models.");
  assert.equal(f.resolve("junior", owner).message, "Choose a Senior model in Models.");
  roles.router = router;
  roles.senior = senior;
  const shared = f.resolve("auto", owner);
  assert.equal(shared.available, true, shared.message);
  assert.equal(shared.router.modelId, "deepseek-flash");
  f.input.connectionAccess.find(({ modelProviderId }) => modelProviderId === "deepseek").available = false;
  assert.match(f.resolve("auto", owner).message, /connection is unavailable/);
});

test("the owner keeps the configured pair and captured review uses Senior", () => {
  const f = routingFixture();
  const result = f.resolve("junior", { actor: { role: "owner" }, reviewEnabled: true });
  assert.equal(result.available, true, result.message);
  assert.equal(result.engineId, "codex");
  assert.equal(result.effectiveSelection.modelId, "deepseek-flash");
  assert.equal(result.seniorJuniorPair.senior.effectiveSelection.modelId, "gpt-6-astra");
  const override = { role: "junior", selection: { ...f.roles.junior, variantId: "low" } };
  const overridden = f.resolve("junior", { actor: { role: "owner" }, override });
  assert.equal(overridden.configuredSelection.variantId, "low");
});

test("a deleted connection identity or an unavailable model is an error, never a substitution", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  f.input.connectionAccess.find(({ modelProviderId }) => modelProviderId === "deepseek").available = false;
  const result = f.resolve("junior", owner);
  assert.deepEqual([result.available, result.reasonCode], [false, "vibe64_assistant_connection_unavailable"]);
  assert.equal(f.resolve("prompt_hint").available, false);
  f.input.connectionAccess.shift();
  assert.match(f.resolve("senior", owner).message, /no longer recognised/);
});

test("a signed-out account is refused naming it and AI Accounts, never as an unrecognised connection", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  // A signed-out account's reader reports no identity, as Claude's and Codex's readers do.
  Object.assign(f.input.connectionAccess[0],
    { available: false, connectionIdentity: "", missingAccountLabel: "Codex (OpenAI)" });
  assert.deepEqual(Object.entries(f.resolve("senior", owner)).filter(([key]) => ["available", "reasonCode", "message"].includes(key)),
    [["available", false], ["reasonCode", "vibe64_assistant_connection_unavailable"],
      ["message", "Codex (OpenAI) isn't connected. Reconnect it in AI Accounts or choose another model."]]);
  // A reader that cannot name the account keeps the generic refusal.
  f.input.connectionAccess[0].missingAccountLabel = "";
  assert.equal(f.resolve("senior", owner).message, "The selected AI connection is unavailable.");
});

test("capability requirements are checked on effective models without changing destinations", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  assert.equal(f.resolve("senior", { ...owner, requirements: { capabilities: ["images"] } }).available, false);
  assert.equal(f.resolve("junior", { ...owner, reviewEnabled: true, requirements: { review: ["images"] } }).available, false);
  assert.equal(f.resolve("auto", { ...owner, reviewEnabled: false, requirements: { review: ["images"] } }).available, true,
    "Auto no longer validates Senior's review model before it routes (the owner, 23 Dec 2026)");
  const result = f.resolve("colleague", { requirements: { capabilities: ["toolcall"] } });
  assert.equal(result.available, true, result.message);
  assert.equal(result.effectiveSelection.modelId, "zen-model");
});

test("the pure resolver requires a trusted actor input; no person is the owner only by the server's decision", () => {
  const f = routingFixture();
  assert.equal(f.resolve("senior", { actor: undefined }).available, false);
  assert.equal(f.resolve("senior", { actor: null }).approvalRequired, true);
  assert.equal(f.resolve("colleague", { actor: null }).setup, "nonOwner");
  // The standalone editor's one person, as actsAsWorkspaceOwner decides it.
  assert.equal(f.resolve("senior", { actor: null, owner: true }).effectiveSelection.modelId, "gpt-6-astra");
  assert.equal(f.resolve("colleague", { actor: null, owner: true }).setup, "owner");
  assert.equal(f.resolve("unknown", { actor: null }).available, false);
});

test("a workspace Zen model is eligible for chat, Router and bounded Helpers in either setup", () => {
  const f = routingFixture();
  const engine = f.input.catalogs[1];
  for (const setup of ["owner", "nonOwner"]) {
    const recommended = recommend(engine, { setup, connectionAccess: f.input.connectionAccess });
    for (const role of setup === "owner" ? SCORED_ROLES : ["colleague", "quickHelper"]) assert.equal(recommended[role].modelId, "zen-model", `${setup} ${role}`);
  }
  Object.assign(f.input.configuration.owner, { router: f.zen, quickHelper: f.zen });
  for (const purpose of ["request_routing", "prompt_hint", "voice_turn", "auto"]) {
    const result = f.resolve(purpose, { actor: { role: "owner" } });
    assert.equal(result.available, true, result.message);
  }
});

test("subscriptions run only in their own tool; key models list every tool that offers them", () => {
  // The packages folder is found from this file, not the process's folder, and listed once for both codes.
  const packages = fileURLToPath(new URL("../../packages", import.meta.url));
  const sourceFiles = readdirSync(packages, { recursive: true })
    .filter((file) => /\/src\/.*\.js$/u.test(`/${file}`) && !file.endsWith("shared/assistantRoutingAssignments.js"))
    .map((file) => [file, readFileSync(path.join(packages, file), "utf8")]);
  const sources = (code) => sourceFiles.filter(([, text]) => text.includes(`"${code}"`)).map(([file]) => file);
  assert.deepEqual(sources("claude_subscription"), ["vibe64-terminals/src/server/claudeConversationAccounts.js"]);
  assert.deepEqual(sources("codex_subscription"), ["vibe64-runtime/src/server/codexAppServerAgent.js"]);
  const choice = (engineId, modelProviderId, modelId, endpointCode) => ({ engineId, modelProviderId, modelId, endpointCode });
  const groups = routingRunsInChoices([choice("claude", "anthropic", "opus", "claude_subscription"), choice("codex", "openai", "gpt-6-sol", "codex_subscription"),
    choice("claude", "deepseek", "deepseek-v4-pro", ""), choice("codex", "deepseek", "deepseek-v4-pro", ""), choice("opencode", "deepseek", "deepseek-v4-pro", "")]);
  assert.deepEqual(groups.map(({ modelId, billing, engineIds, fixedRunsIn }) => [modelId, billing, engineIds, fixedRunsIn]), [
    ["opus", "claude_subscription", ["claude"], { engineId: "claude", reason: "claude_plan" }],
    ["gpt-6-sol", "codex_subscription", ["codex"], { engineId: "codex", reason: "chatgpt_plan" }],
    ["deepseek-v4-pro", "key", ["claude", "codex", "opencode"], undefined]
  ]);
});

test("routing metadata readers and goal completion share one definition", () => {
  assert.equal(goalStatusIsComplete("complete"), true);
  assert.equal(goalStatusIsComplete("completed"), true);
  for (const status of ["active", "paused", "", undefined]) assert.equal(goalStatusIsComplete(status), false);
  const metadata = {
    assistant_routing_goal: JSON.stringify({ status: "active", objective: "Ship it" }),
    assistant_routing_request: JSON.stringify({ status: "working", delivery: "accepted" })
  };
  assert.deepEqual(assistantRoutingGoalFromMetadata(metadata), { status: "active", objective: "Ship it" });
  assert.deepEqual(assistantRoutingRequestFromMetadata(metadata), { status: "working", delivery: "accepted" });
  assert.equal(assistantRoutingGoalFromMetadata({}), null);
  assert.equal(assistantRoutingRequestFromMetadata(undefined), null);
  // Guards refuse an unreadable saved request; views show it as none.
  const unreadable = { assistant_routing_request: "{not json" };
  assert.throws(() => assistantRoutingRequestFromMetadata(unreadable), SyntaxError);
  assert.equal(assistantRoutingRequestForDisplay(unreadable), null);
  assert.deepEqual(assistantRoutingRequestForDisplay(metadata), { status: "working", delivery: "accepted" });
});

test("an unreadable pinned goal is refused with one coded error, and goal activity has one rule", () => {
  for (const raw of ["{not json", "[]", "\"text\"", "7"]) {
    assert.throws(() => assistantRoutingGoalFromMetadata({ assistant_routing_goal: raw }),
      (error) => error.code === "vibe64_assistant_goal_invalid" && error.statusCode === 409);
  }
  assert.equal(assistantRoutingGoalFromMetadata({ assistant_routing_goal: "null" }), null);
  assert.equal(assistantGoalIsActive(null), false);
  assert.equal(assistantGoalIsActive({ status: "completed" }), false);
  assert.equal(assistantGoalIsActive({ status: "paused" }), true);
});

test("workflow state, role, sent messages and selection identity each have one owner", () => {
  // A request runs or it ended: none waits (10 Dec 2026).
  assert.equal(assistantWorkflowStateIsSupported({ status: "complete", delivery: "pending" }), true);
  assert.equal(assistantWorkflowStateIsSupported({ status: "working", delivery: "pending" }), true);
  assert.equal(assistantWorkflowStateIsSupported({ status: "waiting", delivery: "pending" }), false);
  assert.equal(assistantWorkflowStateIsSupported({ status: "reviewing", delivery: "pending" }), false);
  assert.equal(assistantWorkflowStateIsSupported({ status: "complete", delivery: "sent" }), false);
  // The upgrade refuses exactly the v5 states the coordinator refuses.
  assert.throws(() => assistantWorkflowUpgradeChanges({ metadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 5, status: "waiting", delivery: "sent" }) } }),
    /unsupported state/u);
  const assignments = { senior: { engineId: "codex", modelId: "senior-model" }, junior: { engineId: "codex", modelId: "junior-model" } };
  const followup = { messageId: "followup-1" };
  // Auto's request stays on the model Router picked, follow-ups included (the owner, 22 Dec 2026: no switch within it).
  assert.equal(assistantWorkflowRole({ mode: "auto", stage: "review", followup, resolvedMode: "junior" }), "junior");
  assert.equal(assistantWorkflowRole({ mode: "auto", stage: "review", resolvedMode: "junior" }), "junior");
  // A Junior chat's agent does its own turns; the plan's Review and Deslop runs on Senior, except a Custom chat's, on its
  // own model.
  assert.equal(assistantWorkflowRole({ mode: "junior", stage: "review", followup, resolvedMode: "junior" }), "junior");
  for (const mode of ["auto", "junior", "senior"]) {
    assert.equal(assistantWorkflowRole({ mode, stage: "review", planReview: true, resolvedMode: "junior" }), "senior", mode);
  }
  assert.equal(assistantWorkflowRole({ mode: "custom", stage: "review", planReview: true, resolvedMode: "custom" }), "custom");
  // Its label names the model that works it: the one Router picked (the owner, 22 Dec 2026), Senior's only in the plan's
  // Review and Deslop.
  assert.match(assistantRoutingStatusLabel({ mode: "auto", stage: "review", followup, resolvedMode: "junior", status: "working", delivery: "accepted", assignments }), /junior-model/u);
  assert.match(assistantRoutingStatusLabel({ mode: "auto", stage: "review", planReview: true, followup, resolvedMode: "junior", status: "working", delivery: "accepted", assignments }), /^Review and Deslop · .*senior-model/u);
  assert.match(assistantRoutingStatusLabel({ mode: "junior", stage: "implementation", resolvedMode: "junior", status: "working", delivery: "accepted", assignments }),
    /^Junior · .*junior-model/u, "a direct chat's turn is named by its agent");
  assert.deepEqual(assistantWorkflowMessageIds({ messageId: "message-1", followup }), ["message-1", "followup-1"]);
  assert.deepEqual(assistantWorkflowMessageIds({ messageId: "message-1" }), ["message-1"]);
  const selection = { engineId: "codex", modelProviderId: "openai", modelId: "gpt", agentId: "", variantId: "high" };
  assert.equal(sameVibe64AssistantSelection(selection, { ...selection, agentId: undefined }), true);
  assert.equal(sameVibe64AssistantSelection(selection, { ...selection, modelId: " gpt " }), true);
  assert.equal(sameVibe64AssistantSelection(selection, { ...selection, variantId: "low" }), false);
  assert.equal(assistantRoutingRequestCanBeReplaced({ stopped: true, deliverySelection: selection }, { ...selection, variantId: "low" }), true);
});

test("a request the next message would replace holds nothing; one being routed, sent or checked holds its chat", () => {
  const followup = { messageId: "followup-1", message: "Continue implementation." };
  // A Senior chat's reply that ended asking the person, and its turn that failed: each ended with its follow-up unsent.
  for (const waiting of [
    { mode: "senior", stage: "review", status: "complete", delivery: "pending", followup, error: "Which colour should the button be?" },
    { mode: "junior", stage: "implementation", status: "complete", delivery: "pending", followup, error: "The implementation turn failed. Send a message to go on." }
  ]) {
    assert.equal(assistantRoutingRequestIsUnresolved(waiting), false, waiting.mode);
    // Once Resume has tried to send it, its delivery is unconfirmed and holds the chat.
    assert.equal(assistantRoutingRequestIsUnresolved({ ...waiting, attemptedMessageId: followup.messageId }), true, waiting.mode);
  }
  for (const delivery of ["routing", "pending", "sending", "uncertain"]) {
    assert.equal(assistantRoutingRequestIsUnresolved({ status: "working", delivery }), true, delivery);
  }
  assert.equal(assistantRoutingRequestIsUnresolved({ status: "complete", delivery: "pending" }), false);
  assert.equal(assistantRoutingRequestIsUnresolved(null), false);
});

test("a restored automatic follow-up turn is recognised as the routed request's own", () => {
  const request = { schemaVersion: 8, status: "working", delivery: "accepted", messageId: "message-1",
    followup: { messageId: "followup-1" }, submittedBy: { id: "owner", username: "owner", role: "owner" } };
  const metadata = { assistant_routing_request: JSON.stringify(request) };
  const upstream = (id) => `upstream:${id}`;
  for (const id of ["message-1", "followup-1"]) {
    assert.deepEqual(assistantRoutingRequestForMessage(metadata, (messageId) => upstream(messageId) === upstream(id))?.submittedBy, request.submittedBy);
  }
  assert.equal(assistantRoutingRequestForMessage(metadata, (messageId) => messageId === "other"), null);
  assert.equal(assistantRoutingRequestForMessage({}, () => true), null);
  // The retired v4 field is not a routed message.
  const legacy = { assistant_routing_request: JSON.stringify({ ...request, followup: undefined, reviewMessageId: "review-1" }) };
  assert.equal(assistantRoutingRequestForMessage(legacy, (messageId) => messageId === "review-1"), null);
  // A request saved before the plan-review-only upgrade (version 7) needs it, as does an older one.
  for (const schemaVersion of [4, 5, 6, 7]) {
    assert.throws(() => assistantRoutingRequestForMessage({ assistant_routing_request: JSON.stringify({ ...request, schemaVersion }) }, () => true),
      (error) => error.code === "vibe64_assistant_workflow_upgrade_required", `version ${schemaVersion}`);
  }
});

// Item 15 (8 Dec 2026): the texts that promise a final check after the plan follow the chat's "Run full test suite
// after plan" switch. On, each is exactly what it was; off, none promises the check and each says the plan is Done
// once its Review and Deslop completes it, or once the host's quick check passes where it has one (the quick check runs
// before Save then: assistantRoutingPlanChecks.js). The rule that no step of a plan runs the whole suite stays in both.
test("the AI's plan texts promise the final check only while the chat runs the full test suite after the plan", () => {
  const done = "This chat runs no full test suite after the plan: once the plan's Review and Deslop completes it, the plan is " +
    "Done, or, where this host has a quick check (such as jskit check, seconds), Vibe64 runs only that before saving and the " +
    "plan is Done once it passes; a failing quick check gets one automatic fix and runs once more, then waits for the person.";
  const promises = /final check|Vibe64 runs (?:them|it) once|runs once, at the plan's end|runs the whole suite once after this review/u;
  // Auto's workflow words no longer say it (the owner, 22 Dec 2026: Auto's own workflow is gone); the plan guidance
  // every level hears does.
  const builders = {
    review: (options) => assistantPlanReviewMessage({ review: "Review the changes.", deslop: "Deslop the changes.", ...options }),
    guidance: (options) => workPlanInstructions(options)
  };
  assert.doesNotMatch(assistantWorkflowInstructions({ mode: "auto", stage: "implementation", workflow: true }, { autoSave: true }), promises);
  for (const [name, build] of Object.entries(builders)) {
    const on = build({ fullTestSuite: true });
    assert.equal(on, build({}), `${name}: on is the default`);
    assert.match(on, promises, `${name}: on promises the final check`);
    assert.ok(!on.includes(done), `${name}: on never says the plan is Done without it`);
    const off = build({ fullTestSuite: false });
    assert.doesNotMatch(off, promises, `${name}: off promises no final check`);
    assert.ok(off.includes(done), `${name}: off says the plan is Done`);
  }
  // The rule that no step runs the whole suite stays either way.
  for (const fullTestSuite of [true, false]) {
    assert.match(builders.review({ fullTestSuite }), /Run no whole-project checks, such as one whole run of the test suite, even where a pass's guidance asks for one/u);
    assert.match(builders.guidance({ fullTestSuite }), /Never run the whole suite \(the Stack's Verification, or a runner given no files\) during Implementation/u);
    assert.match(builders.guidance({ fullTestSuite }), /Never write the whole-project checks \(such as one whole run of the test suite\) as a checklist item or a step: no step of a plan runs them/u);
  }
  // On, the exact sentences that promise the check are today's.
  assert.match(builders.review({}), /record in Progress that the plan's final check runs the whole suite once after this review/u);
  assert.match(builders.guidance({}), /it runs once, at the plan's end, and a turn that runs it in the shell has its outcome refused/u);
  // Off, a turn that runs the whole suite is still refused, and the review rewrites an item asking for it without
  // promising a check.
  assert.match(builders.guidance({ fullTestSuite: false }), /a turn that runs it in the shell has its outcome refused/u);
  assert.match(builders.review({ fullTestSuite: false }), /rewrite it with the plan helper, as a plan change within the agreed outcome, into what this review can prove \(the focused tests for the plan's changes pass\), and report continue/u);
});

test("the plan's Review and Deslop verifies every item, deslops the plan's changes and completes the plan, with Genesis's two requests last", () => {
  const message = assistantPlanReviewMessage({ review: "Review: the changes since base commit abc, judged against the whole app.",
    deslop: "Deslop: the changes since base commit abc, judged against the whole app." });
  const paragraphs = message.split("\n\n");
  assert.match(paragraphs[0], /^The plan's Review and Deslop: its implementing turn reported every item proven/u);
  assert.equal(paragraphs.at(-2), "Review: the changes since base commit abc, judged against the whole app.");
  assert.equal(paragraphs.at(-1), "Deslop: the changes since base commit abc, judged against the whole app.");
  assert.match(message, /Verify EVERY checklist item against the code as it is now, not only the open ones/);
  assert.match(message, /read the whole diff, tests included, and refuse a weakened assertion, a deleted check or a behaviour fix with no test; fix what you find within the plan's scope, each fix with its test/);
  assert.doesNotMatch(message, /failed first/u);
  assert.match(message, /Deslop: then simplify the same changes without changing what they do/);
  assert.match(message, /Run no whole-project checks, such as one whole run of the test suite, even where a pass's guidance asks for one/);
  assert.match(message, /about them yourself\. This plan's Review and Deslop never count as those passes\./);
  assert.doesNotMatch(message, /PASS RECORD/u);
  assert.match(message, /complete the plan with the plan helper, and report complete with the returned revisions/);
  assert.match(message, /Needs you: numbered questions, each with a recommended answer, in your final reply and in Progress; report wait/);
  assert.match(message, /its next finished report starts a fresh Review and Deslop/);
  assert.match(message, /run no other pass/);
  assert.match(message, /Never end with partial, for later, not run here or worth knowing/);
  assert.match(message, /The plan's one Leftovers list in Progress holds only what needs the person/);
  assert.match(message, /When Progress records that the person said to pick your recommendation, pick it for every question, record each choice in Progress with the time/);
  assert.match(message, /Explain every failure; never call one pre-existing or environmental/);
  // A pass Genesis can't run here leaves its paragraph out; the instructions stay.
  assert.equal(assistantPlanReviewMessage({ review: "Review the whole app." }).split("\n\n").at(-1), "Review the whole app.");
});

test("no plan instruction or tool description says the final check stops at its first failing part: every part runs until 20 tests have failed", () => {
  const text = workPlanInstructions();
  assert.doesNotMatch(text, /first (?:failing )?part/u);
  assert.match(text, /every part, stopping early only once 20 tests have failed/u);
  const contracts = readFileSync(new URL("../../packages/vibe64-sessions/src/server/assistantContracts.js", import.meta.url), "utf8");
  assert.doesNotMatch(contracts, /stopping at the first failing part/u);
  assert.match(contracts, /every part, stopping early only once 20 tests have failed/u);
});

// The owner, 23 Dec 2026 (provisional): Auto picks only the model, so it no longer checks Senior's review model before
// it routes; the request's own turn is resolved on its own role (assistantRoutingDecisions.js resolve).
test("Auto routes without checking Senior's review model", () => {
  const f = routingFixture();
  const owner = { actor: { role: "owner" } };
  const auto = f.resolve("auto", { ...owner, requirements: { review: ["images"] } });
  assert.equal(auto.available, true, auto.message);
  assert.equal(auto.seniorJuniorPair.senior.effectiveSelection.modelId, "gpt-6-astra");
});

// The owner, 23 Dec 2026 (provisional): a plan that can't be read refuses a direct request (Senior, Junior, Custom) with
// the refusal and code Auto's request gets, never going on as if there were no plan: also one that never reports a plan
// finished (a lesson's message, a Deslop or UI pass sent in Senior, another session's message).
test("an unreadable plan refuses a direct request as it refuses an Auto request", async (t) => {
  const refusals = [];
  const fromOther = { turnMetadata: { projectMessage: { sourceProject: "shop", sourceSession: "other", messageId: "request-1",
    body: "Fix the footer's typo.", direction: "received" } } };
  const requests = [["auto"], ["senior"], ["junior"], ["custom"], ["junior lesson", "junior", {}, true],
    ["senior Deslop", "senior", { message: "Deslop" }], ["senior UI pass", "senior", { message: "UI pass" }],
    ["another session's message", "senior", fromOther]];
  for (const [name, mode = name, extra = {}, lesson = false] of requests) {
    const f = await routingServiceFixture(t, { mode: mode === "custom" ? "senior" : mode }, { readyPlan: false });
    if (mode === "custom") f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.senior });
    if (lesson) f.context.runtime.learningScope = { learnerId: "learner-1", attemptId: "attempt-1", noExercise: false };
    const file = workPlanTestables.workPlanPath(f.context);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "# Missing status\n- [x] Work");
    const refused = await f.service.send("session-1", { messageId: "request-1", message: "Fix the footer's typo.", submissionKind: "send",
      ...extra }, f.context).then(() => null, (error) => error);
    assert.ok(refused, `${name} was refused`);
    refusals.push([name, refused.code, refused.message.replace(file, "<plan>")]);
    assert.equal(f.sends.length, 0, name);
  }
  const [, code, message] = refusals[0];
  assert.equal(code, "vibe64_work_plan_upgrade_required");
  for (const [mode, ...refusal] of refusals.slice(1)) assert.deepEqual(refusal, [code, message], mode);
});
