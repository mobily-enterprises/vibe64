import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import * as vue from "vue";
import { createColleagueNavigation, navigateColleagueBrowser } from "../../packages/vibe64-colleague/src/client/colleagueNavigation.js";
import { trainingGuideCommand, trainingGuideRequest } from "../../packages/vibe64-training/src/shared/learningVocabulary.js";
import { routeLocationKey } from "vue-router";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import { transform, transformSync } from "esbuild";
import { conversationTurnsFromMessages } from "@jskit-ai/assistant-core/shared/conversation";
import * as realtimeComposables from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { createColleagueFocusBinding } from "../../packages/vibe64-colleague/src/client/colleagueFocusBinding.js";
import { watchColleagueLearningRequests } from "../../packages/vibe64-colleague/src/client/colleagueLearningRequests.js";
import { HISTORY_UNCONFIRMED_DELIVERY_NOTE, composerNotice, historyConversationLabel } from "../../packages/vibe64-colleague/src/client/colleagueText.js";
import { createColleagueModel } from "../../packages/vibe64-colleague/src/client/colleagueModel.js";
import { useColleagueFreshStart } from "../../packages/vibe64-colleague/src/client/useColleagueFreshStart.js";
import { useColleagueHistory } from "../../packages/vibe64-colleague/src/client/useColleagueHistory.js";
import { useColleagueLearning } from "../../packages/vibe64-colleague/src/client/useColleagueLearning.js";
import { useColleagueTeachMe } from "../../packages/vibe64-colleague/src/client/useColleagueTeachMe.js";
import { useColleagueWatchesAndOperations } from "../../packages/vibe64-colleague/src/client/useColleagueWatchesAndOperations.js";
import { COLLEAGUE_FOCUS_RELEASE, COLLEAGUE_FOCUS_UPDATE } from "../../packages/vibe64-colleague/src/shared/focusRealtime.js";
import * as learningFocus from "../../packages/vibe64-colleague/src/shared/learningFocus.js";
import * as navigationPanes from "../../packages/vibe64-colleague/src/shared/navigationPanes.js";
import * as pagesShared from "../../packages/vibe64-pages/src/shared/index.js";
import { createColleagueActions } from "../../packages/vibe64-colleague/src/server/colleagueActions.js";
import { createColleagueUsageKnowledge } from "../../packages/vibe64-colleague/src/server/usageKnowledge.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import * as assistantHostKeys from "../../src/lib/vibe64AssistantHost.js";
import { pageRandomUUID } from "../../packages/vibe64-core/src/shared/pageRandomUUID.js";

// This source-evaluating renderer compiles the exercised SFCs below. Package
// barrels need only presentation placeholders; all JavaScript stays installed.
const presentationRoots = ["assistant-core", "assistant-runtime", "assistant-voice"]
  .map(name => new URL("./", import.meta.resolve(`@jskit-ai/${name}/client`)).href);
const presentationStub = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".vue") && presentationRoots.some(root => url.startsWith(root))) {
      return { format: "module", source: "export default {};", shortCircuit: true };
    }
    return nextLoad(url, context);
  }
});
let isColleagueBinding;
let useColleagueConversation;
try {
  ({ isColleagueBinding, useColleagueConversation } = await import("../../packages/vibe64-colleague/src/client/useColleagueConversation.js"));
} finally {
  presentationStub.deregister();
}
const { createWebPlacementRuntime } = await import(new URL("./runtime.js",
  import.meta.resolve("@jskit-ai/shell-web/client/placement")));
const { ASSISTANT_CONVERSATION_SUBSCRIBE, ASSISTANT_CONVERSATION_UNSUBSCRIBE, ASSISTANT_CONVERSATION_EVENT } =
  await import(new URL("../shared/conversationRealtime.js", import.meta.resolve("@jskit-ai/assistant-runtime/client")));

function nonFocusPosts(requests) {
  return requests.filter(({ url, options }) => options.method === "POST" && !url.endsWith("/focus"));
}

const filename = new URL("../../packages/vibe64-colleague/src/client/Vibe64Colleague.vue", import.meta.url);
const { descriptor } = parse(await readFile(filename, "utf8"), { filename: String(filename) });
const { code } = await transform(compileScript(descriptor, { id: "colleague-client" }).content, { format: "cjs" });
const elementFilename = new URL("./AssistantConversationElement.vue", import.meta.resolve("@jskit-ai/assistant-core/client/conversation"));
const { descriptor: elementDescriptor } = parse(await readFile(elementFilename, "utf8"), { filename: String(elementFilename) });
const { code: elementCode } = await transform(compileScript(elementDescriptor, { id: "colleague-element" }).content, { format: "cjs" });
// From JSKIT 0.2 the element imports its own message module; load the real one.
const elementI18nUrl = new URL("../i18n.js", elementFilename);
const elementI18n = existsSync(elementI18nUrl) ? await import(elementI18nUrl) : null;
// The element projects its transcript through its own display module; load the real one.
const elementDisplay = await import(new URL("./conversationDisplay.js", elementFilename));
const elementModule = { exports: {} };
new Function("require", "module", "exports", elementCode)(name => {
  if (name === "vue") return vue;
  if (name === "../i18n.js" && elementI18n) return elementI18n;
  if (name === "./conversationDisplay.js") return elementDisplay;
  assert.ok(name.endsWith(".vue"), name);
  return { default: {} };
}, elementModule, elementModule.exports);
// Use the moved launcher with this renderer's Vue instance. SFC imports are
// presentation stubs; the actual hold/cancel implementation remains exercised.
async function loadVoiceClient(file, imports) {
  const source = new URL(file, import.meta.resolve("@jskit-ai/assistant-voice/client"));
  const { code } = await transform(await readFile(source, "utf8"), { format: "cjs" });
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  }, loaded, loaded.exports);
  return loaded;
}
const launcherModule = await loadVoiceClient("./voiceLauncher.js", { vue, "./browser.js": (await loadVoiceClient("./browser.js", {})).exports });

test("Colleague recovers connection status and reports failed commands without clearing the draft", async (t) => {
  let offline = true;
  const response = { messages: [], status: "ready", error: "" };
  const view = mount(t, async () => {
    if (offline) throw new Error("Network request failed.");
    return { ...response };
  });
  await flush();
  assert.equal(view.state.connectionError.value, "Network request failed.");
  assert.equal(view.notices.length, 0, "background polling must not emit repeated command alerts");
  view.state.draft.value = "Keep this request";
  await view.state.submit();
  assert.equal(view.state.draft.value, "Keep this request");
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].intent, "action-feedback");
  offline = false;
  await view.state.refresh();
  assert.equal(view.state.connectionError.value, "");
  response.error = "The model could not answer.";
  await view.state.refresh();
  await flush();
  await view.state.refresh();
  await flush();
  assert.equal(view.notices.length, 1, "retained failures stay inside Colleague, not global page-load alerts");
});

test("a failed Colleague turn stays visible when the native conversation reports no error", async t => {
  const error = "The application operation did not return a verified result. Inspect its target before requesting another execution.";
  let failed = false;
  // The first read seeds the native snapshot (no error); the later product read
  // reports the failed turn, as a live unverified operation does.
  const view = mount(t, async () => failed
    ? { conversationId: "conversation", messages: [], status: "failed", error }
    : { conversationId: "conversation", messages: [], status: "ready", error: "" });
  await flush();
  failed = true;
  await view.state.refresh();
  await flush();
  assert.equal(view.state.conversation.runtime.value.snapshot.value.error, "");
  assert.equal(view.state.turnError.value, error);
});

test("a saved Colleague account error remains inline without a global page-load alert", async t => {
  const error = "This conversation belongs to another Claude account. Reconnect that account or start a new session.";
  const view = mount(t, async () => ({ messages: [], status: "failed", error }));
  await flush();
  assert.equal(view.state.turnError.value, error);
  assert.deepEqual(view.notices, []);
  await view.state.refresh();
  await flush();
  assert.equal(view.state.turnError.value, error);
  assert.deepEqual(view.notices, []);
});

test("voice admission sends directly to Colleague and preserves its identity and focus", async (t) => {
  const requests = [];
  const view = mount(t, async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/messages")) return { status: "accepted", messageId: options.body.messageId, turnId: options.body.messageId };
    return { ok: true, messages: [], status: "ready" };
  });
  await flush();
  const focus = { projectSlug: "tea" };
  await view.state.sendMessage("What about sugar?", { messageId: "voice-question", focus });
  const commands = nonFocusPosts(requests);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].url, "/api/assistant/app/conversations/conversation/messages");
  assert.equal(commands[0].options.body.text, "What about sugar?");
  assert.equal(commands[0].options.body.messageId, "voice-question");
  assert.deepEqual(commands[0].options.body.data.focus, focus);
  assert.equal(requests.some(request => request.url.includes("/voice/")), false);
});

// Learning v2 (C6): Teach me in L asks this host's one Colleague to open and
// send L's fixed message through the ordinary send with the browser focus.
test("Teach me from the Learning environment opens Colleague and sends its fixed message once", async (t) => {
  const requests = [];
  const colleagueRequest = vue.shallowRef(null);
  const learning = { colleagueRequest, consumeColleagueRequest(id) {
    if (colleagueRequest.value?.id !== id) return null;
    const value = colleagueRequest.value;
    colleagueRequest.value = null;
    return value;
  } };
  const view = mount(t, async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/messages")) return { status: "accepted", messageId: options.body.messageId, turnId: options.body.messageId };
    return { ok: true, messages: [], status: "ready" };
  }, vue.reactive({ name: "Colleague" }), { actorKey: "member" }, null, null, { learning });
  await flush();
  assert.equal(view.state.open.value, false);
  colleagueRequest.value = Object.freeze({ id: "teach-1", kind: "teach", message: "Teach me this step.", actorKey: "member",
    attemptId: "11111111-1111-4111-8111-111111111111", stepId: "quiz" });
  await flush(); await flush();
  assert.equal(view.state.open.value, true);
  assert.equal(colleagueRequest.value, null);
  const commands = nonFocusPosts(requests);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].url, "/api/assistant/app/conversations/conversation/messages");
  assert.equal(commands[0].options.body.text, "Teach me this step.");
  assert.deepEqual(view.notices, []);

  // Another person's request is never sent by this Colleague.
  colleagueRequest.value = Object.freeze({ id: "teach-2", kind: "teach", message: "Teach me this step.", actorKey: "someone-else" });
  await flush(); await flush();
  assert.equal(nonFocusPosts(requests).length, 1);
  assert.equal(colleagueRequest.value.id, "teach-2");
});

test("Teach me without a usable AI model opens Colleague, says so and sends nothing", async (t) => {
  const colleagueRequest = vue.shallowRef(null);
  const learning = { colleagueRequest, consumeColleagueRequest(id) {
    if (colleagueRequest.value?.id !== id) return null;
    const value = colleagueRequest.value;
    colleagueRequest.value = null;
    return value;
  } };
  let usable = false;
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/messages")) return { status: "accepted", messageId: options.body.messageId, turnId: options.body.messageId };
    return { ok: true, messages: [], status: "ready", ...(usable ? {} : { modelSetupRequired: true }) };
  }, vue.reactive({ name: "Colleague" }), { actorKey: "member" }, null, null, { learning });
  await flush();
  colleagueRequest.value = Object.freeze({ id: "teach-1", kind: "teach", message: "Teach me this step.", actorKey: "member",
    attemptId: "11111111-1111-4111-8111-111111111111", stepId: "connect" });
  await flush(); await flush();
  assert.equal(view.state.open.value, true, "Colleague opens to explain");
  assert.equal(view.state.teachNeedsModel.value, true);
  assert.equal(colleagueRequest.value, null, "the request is consumed; Teach me can be pressed again");
  assert.equal(nonFocusPosts(view.requests).length, 0, "no message is sent without a usable model");
  assert.deepEqual(view.notices, [], "nothing failed: Colleague says what to do instead");

  // After an AI is connected, the next Teach me sends the fixed message.
  usable = true;
  colleagueRequest.value = Object.freeze({ id: "teach-2", kind: "teach", message: "Teach me this step.", actorKey: "member",
    attemptId: "11111111-1111-4111-8111-111111111111", stepId: "connect" });
  await flush(); await flush();
  assert.equal(view.state.teachNeedsModel.value, false);
  const commands = nonFocusPosts(view.requests);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].options.body.text, "Teach me this step.");
});

// The conversation runtime refuses a send as false (a local refusal) or as
// { ok: false, error } (the server's, a cancelled retry, attachments no longer accepted).
test("AI onboarding's hello reports either refusal at once, with the refusal's own reason", async () => {
  const target = { turns: vue.ref([]), error: vue.ref("Colleague is offline."), snapshot: vue.ref({ status: "ready" }) };
  let refusal = false;
  const model = createColleagueModel({ product: vue.ref({ conversationId: "conversation" }), productError: vue.ref(""),
    refresh: async () => {}, requestColleague: async () => ({}), saveSelection: async () => ({}),
    waitForConversation: async () => target, sendMessage: async () => refusal,
    reopenConversation() {}, focusConversationComposer: async () => {}, readFocus: () => ({}) });
  const settled = hello => Promise.race([hello, flush().then(() => "still waiting for a reply")]);
  assert.deepEqual(await settled(model.sayHello("Hello")), { ok: false, error: "Colleague is offline." });
  refusal = { ok: false, error: "This AI account has no credit left." };
  assert.deepEqual(await settled(model.sayHello("Hello")), { ok: false, error: "This AI account has no credit left." });
});

test("a Colleague that is not connected yet says so without naming Teach me, which its other callers never pressed", async t => {
  // The product read never answers, so the conversation never becomes available and no connection error is known.
  const view = mount(t, () => new Promise(() => {}));
  await flush();
  await assert.rejects(view.state.waitForConversation(1), { message: "Colleague is not connected yet. Try again." });
});

test("on a phone, the learner's own L hiding Learning opened from Colleague returns to Colleague's dialog", async t => {
  const learning = vue.reactive({ coursesOpen: false, hiddenBy: "", surface: "courses", mode: { on: true, currentAttemptId: "" }, stepId: "",
    lesson: null, results: [], colleagueRequest: { value: null }, consumeColleagueRequest: () => null, show() { learning.coursesOpen = true; learning.hiddenBy = ""; },
    minimise(by = "") { learning.hiddenBy = by; learning.coursesOpen = false; },
    openCourses() { learning.show(); }, closeCourses() { learning.minimise("learner"); } });
  const view = mount(t, async () => ({ ok: true, conversationId: "conversation", messages: [], status: "ready", assistantSelection: {} }),
    undefined, null, null, null, { learning });
  await flush();
  view.state.props.navigate = async command => { if (command.learning) learning.openCourses(); return { learningOpen: learning.coursesOpen }; };
  view.state.xs.value = true;
  view.state.open.value = true;
  await flush();
  await view.state.handleNavigation({ id: "phone-learning", status: "pending", learning: { open: true } });
  await flush();
  assert.equal(view.state.shown.value, false, "the phone dialog gives way to Learning");
  assert.equal(learning.coursesOpen, true);
  learning.closeCourses();
  await flush();
  assert.equal(view.state.shown.value, true, "hiding Learning with L returns to Colleague, not the app");

  // Show me (or any other programmatic hide) shows the app instead.
  await view.state.handleNavigation({ id: "phone-learning-2", status: "pending", learning: { open: true } });
  await flush();
  assert.equal(view.state.shown.value, false);
  learning.minimise();
  await flush();
  assert.equal(view.state.shown.value, false, "Show me keeps the app visible");

  // Learning the learner opened without Colleague never brings the dialog back.
  learning.openCourses();
  await flush();
  learning.closeCourses();
  await flush();
  assert.equal(view.state.shown.value, false);

  // A lesson step shown for Colleague (the Lesson pane) minimises the phone
  // dialog without the Courses return.
  view.state.open.value = true;
  await flush();
  await view.state.handleNavigation({ id: "phone-lesson", status: "pending", learning: { attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", stepId: "read" } });
  await flush();
  assert.equal(view.state.shown.value, false, "the phone dialog gives way to the Lesson pane");
});

test("on a phone, a link followed from Colleague's conversation shows what it opens; other clicks and widths keep the conversation", async t => {
  const view = mount(t, async () => ({ ok: true, conversationId: "conversation", messages: [], status: "ready", assistantSelection: {} }));
  await flush();
  const follow = (href, init = {}) => view.state.adapter.value.actions.openLink({ event: { button: 0, ...init }, href, text: "the Q3 report" });
  view.state.xs.value = true;
  view.state.open.value = true;
  await flush();
  // A new-tab click, another button and a place in the conversation change nothing on screen.
  for (const [href, init] of [["/srv/state/drop-zone/q3.csv", { ctrlKey: true }], ["/srv/state/drop-zone/q3.csv", { metaKey: true }],
    ["/srv/state/drop-zone/q3.csv", { button: 1 }], ["#answer", {}]]) {
    follow(href, init);
    await flush();
    assert.equal(view.state.shown.value, true, `${href} ${JSON.stringify(init)}`);
  }
  follow("/srv/state/drop-zone/q3.csv");
  await flush();
  assert.equal(view.state.shown.value, false, "the phone dialog gives way to the file the link opens");
  // Beside the page, the drawer stays open.
  view.state.xs.value = false;
  view.state.open.value = true;
  await flush();
  follow("/app/project/books/dashboard/env");
  await flush();
  assert.equal(view.state.shown.value, true);
});

test("a link followed in Previous conversations hides them, keeping that conversation, and on a phone the conversation gives way too", async t => {
  const view = mount(t, async url => {
    if (url.includes("/history/page")) return { ok: true, id: "earlier", readOnly: true, pagination: { hasMoreBefore: false, nextBeforeTurnId: "" },
      unconfirmedMessages: [], conversationLog: [{ turnId: "t1", assistant: { role: "assistant", text: "See [the report](/srv/state/drop-zone/q3.csv)." } }] };
    if (url.includes("/history?")) return { ok: true, conversations: [{ conversationId: "earlier", archivedAt: "2026-11-30T09:00:00Z", unconfirmedCount: 0 }], nextOffset: null, hasMore: false };
    return { ok: true, conversationId: "current", messages: [], status: "ready" };
  });
  await flush();
  const follow = (href, init = {}) => view.state.followHistoryLink({ event: { button: 0, ...init }, href, text: "the report" });
  view.state.open.value = true;
  await view.state.loadHistory();
  await view.state.readHistoryPage("earlier");
  // Beside the page: a new-tab click keeps them; a followed link hides them, and the drawer stays.
  follow("/srv/state/drop-zone/q3.csv", { ctrlKey: true });
  assert.equal(view.state.historyOpen.value, true);
  follow("/srv/state/drop-zone/q3.csv");
  await flush();
  assert.equal(view.state.historyOpen.value, false);
  assert.equal(view.state.shown.value, true);
  // The history button returns to the same earlier conversation, reading nothing again.
  const reads = view.requests.length;
  await view.state.reopenHistory();
  assert.equal(view.state.historyOpen.value, true);
  assert.equal(view.state.historyId.value, "earlier");
  assert.equal(view.state.historyTurns.value.length, 1);
  assert.equal(view.requests.length, reads);
  // On a phone, the full-screen conversation under them gives way as well.
  view.state.xs.value = true;
  await flush();
  follow("/srv/state/drop-zone/q3.csv");
  await flush();
  assert.equal(view.state.historyOpen.value, false);
  assert.equal(view.state.shown.value, false);
  // Closing them is the person's own: the history button then starts at the list.
  await view.state.reopenHistory();
  view.state.closeHistory();
  await view.state.reopenHistory();
  assert.equal(view.state.historyId.value, "");
  assert.ok(view.requests.length > reads);
});

test("operation receipts open their exact target and prepare recovery without replaying an effect", async t => {
  const receipt = { id: "operation-one", actionId: "vibe64.sessions.rename", label: "Sessions rename", status: "unknown",
    error: "The outcome could not be verified. Inspect the target before requesting another execution.", canPrepareRetry: false,
    target: { projectSlug: "groceries", sessionId: "session-one", conversationId: "temporary-one" } };
  const view = mount(t, async () => ({ ok: true, conversationId: "colleague", messages: [], status: "failed",
    operation: receipt, operations: [receipt] }));
  await flush();
  assert.deepEqual(view.state.operations.value, [receipt]);
  const navigations = [];
  view.state.props.navigate = async target => { navigations.push(target); return { ...target }; };
  const posts = view.requests.filter(({ options }) => options.method === "POST").length;
  await view.state.openOperationTarget(receipt);
  assert.deepEqual(navigations, [receipt.target]);
  assert.equal(view.requests.filter(({ options }) => options.method === "POST").length, posts,
    "opening the target does not repeat or acknowledge the application effect");
  assert.equal(view.state.prepareOperationRecovery(receipt), true);
  assert.match(view.state.draft.value, /Inspect the saved target/);
  assert.match(view.state.draft.value, /Do not repeat the operation/);
  assert.equal(view.requests.filter(({ options }) => options.method === "POST").length, posts,
    "preparing inspection leaves explicit Send to the person");

  const failed = { ...receipt, id: "operation-two", status: "failed", canPrepareRetry: true,
    error: "The current revision changed." };
  assert.equal(view.state.prepareOperationRecovery(failed), true);
  assert.match(view.state.draft.value, /retry only if the operation is still needed and safe/i);
});

test("combined Colleague retains its adapter and typed draft while speech review gates only Send", async t => {
  const view = mount(t, async () => ({ ok: true, conversationId: "same-person", messages: [], status: "ready" }));
  await flush();
  const original = view.state.conversation.runtime.value;
  const actions = view.state.adapter.value.actions;
  view.state.draft.value = "Keep this separate typed draft";
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  assert.equal(binding.conversationId, original.identity.conversationId);
  assert.equal(binding.id, JSON.stringify(["colleague", original.identity.actorKey]));
  assert.equal(binding.openText, undefined, "combined Colleague has no mode navigation");
  assert.equal(binding.adapter.actions.submit, view.state.conversation.adapter.value.actions.submit);
  const target = vue.markRaw({});
  binding.setConversationTarget(target);
  assert.equal(view.state.voicePanelTarget.value, target);
  assert.equal(view.state.bodyVisible.value, true);
  session.hasUnsentSpeech.value = true;
  assert.equal(view.state.adapter.value.composer.canSend, false);
  assert.equal(view.state.adapter.value.composer.disabled, false);
  const before = view.requests.filter(({ options }) => options.method === "POST").length;
  await view.state.submit();
  assert.equal(view.requests.filter(({ options }) => options.method === "POST").length, before);
  view.state.draft.value = "Still editable during review";
  assert.equal(view.state.draft.value, "Still editable during review");
  session.hasUnsentSpeech.value = false;
  assert.equal(view.state.adapter.value.composer.canSend, true);
  view.state.voice.controller.minimize();
  assert.equal(view.state.bodyVisible.value, false);
  view.state.voice.controller.reveal();
  assert.equal(view.state.bodyVisible.value, true);
  assert.equal(view.state.conversation.runtime.value, original);
  assert.equal(view.state.adapter.value.actions.submit, actions.submit);
  assert.equal(view.subscriptions.size, 1);
  binding.setConversationTarget(null);
  assert.equal(view.state.voicePanelTarget.value, null);
});

test("the right drawer and fullscreen phone keep one Colleague target through resize and minimize", async t => {
  const view = mount(t, async () => ({ ok: true, conversationId: "drawer-person", messages: [], status: "ready" }));
  await flush();
  const runtime = view.state.conversation.runtime.value;
  const submit = view.state.adapter.value.actions.submit;
  const desktopPanel = vue.markRaw({ id: "desktop-panel" });
  const phonePanel = vue.markRaw({ id: "phone-panel" });
  view.state.desktopPanelTarget.value = desktopPanel;
  view.state.panelTarget.value = phonePanel;
  view.state.draft.value = "Keep this typed question";
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  assert.equal(binding.presentation, "inline", "Colleague owns its frame, not a second root voice dialog");
  assert.equal(view.state.inlineVoice.value, false, "Colleague's inline frame is distinct from Main's inline view");
  assert.equal(view.state.conversationTarget.value, desktopPanel);
  assert.equal(view.state.shown.value, true);
  session.pendingTranscript.value = { messageId: "drawer-speech", text: "Keep these spoken words", editing: true };
  session.sending.value = true;
  let ended = 0;
  const end = view.state.voice.controller.end;
  view.state.voice.controller.end = async options => { ended++; await end(options); };
  let focused = 0;
  view.state.launcher.value = vue.markRaw({ $el: { focus() { focused++; } } });
  let composerFocused = 0;
  view.state.composerInput.value = vue.markRaw({ focus(options) {
    composerFocused++;
    assert.deepEqual(options, { preventScroll: true });
  } });

  view.state.xs.value = true;
  await flush();
  assert.equal(view.state.conversationTarget.value, phonePanel);
  assert.equal(view.state.bodyVisible.value, true);
  assert.deepEqual(view.state.adapter.value.conversation.previewMessages.map(({ id, text }) => [id, text]),
    [["drawer-speech", "Keep these spoken words"]]);
  await view.state.toggleConversation();
  assert.equal(view.state.bodyVisible.value, false);
  assert.equal(view.state.minimizedVoice.value, true);
  assert.equal(focused, 1, "minimizing returns focus to the existing launcher");
  assert.equal(ended, 0, "hiding the phone frame does not stop admission, capture or playback");
  view.state.xs.value = false;
  await view.state.toggleConversation();
  assert.equal(view.state.conversationTarget.value, desktopPanel);
  assert.equal(view.state.bodyVisible.value, true);
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.state.voice.controller.state.binding, binding);
  assert.equal(view.state.conversation.runtime.value, runtime);
  assert.equal(view.state.adapter.value.actions.submit, submit);
  assert.equal(view.state.draft.value, "Keep this typed question");
  assert.equal(composerFocused, 1, "restoring the conversation focuses its message box");
  assert.equal(session.sending.value, true);
  assert.equal(session.pendingTranscript.value.messageId, "drawer-speech");
  assert.equal(view.subscriptions.size, 1);
  assert.equal(nonFocusPosts(view.requests).length, 0);

  const switchDialog = vue.markRaw({ id: "original-target-switch-dialog" });
  binding.setConversationTarget(switchDialog);
  assert.equal(view.state.voicePanelTarget.value, switchDialog, "the original root target switch retains its body facility");
  binding.setConversationTarget(null);
  assert.equal(view.state.conversationTarget.value, desktopPanel);
  await view.state.closeText();
  assert.equal(ended, 1, "only explicit Close ends the existing voice session");
  assert.equal(focused, 2);
  assert.equal(view.state.bodyVisible.value, false);
  assert.equal(view.state.draft.value, "Keep this typed question");
  assert.equal(view.state.conversation.runtime.value, runtime);
});

test("Colleague temporary speech edits its bubble independently of the typed draft and preserves uncertain recovery", async t => {
  const view = mount(t, async () => ({ ok: true, messages: [], status: "ready" }));
  await flush();
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  const target = view.state.conversation.runtime.value;
  const calls = [];
  session.takeTranscript = async messageId => {
    calls.push(messageId);
    session.pendingTranscript.value = null;
    binding.onTranscript(null, { canTake: false });
    return true;
  };
  session.beginTranscriptEdit = async messageId => {
    session.pendingTranscript.value = { messageId, text: "Exact temporary words", editing: true };
    return true;
  };
  session.editTranscript = (text, messageId) => {
    session.pendingTranscript.value = { ...session.pendingTranscript.value, text };
    binding.onTranscript({ id: messageId, text }, { canTake: true });
  };
  let sends = 0;
  session.deliverTranscript = async () => {
    sends += 1;
    const pending = session.pendingTranscript.value;
    await target.delivery.send({ message: pending.text, request: { text: pending.text } },
      { messageId: pending.messageId, deliver: async () => ({ ok: true }) });
    session.pendingTranscript.value = null;
    binding.onTranscript(null, { canTake: false });
  };
  await target.delivery.send({ message: "Exact temporary words", request: { text: "Exact temporary words", steer: true } },
    { messageId: "unsent", deliver: async () => ({ ok: false, error: "No active turn" }) });
  assert.equal(target.delivery.find("unsent").payload.request.steer, true);
  binding.onTranscript({ id: "unsent", text: "Exact temporary words" }, { canTake: true });
  const actions = view.state.adapter.value.conversation.previewMessage.actions;
  assert.equal(actions.canEdit, true);
  view.state.draft.value = "Keep my typed request";
  assert.equal(view.state.adapter.value.conversation.previewMessage.actions.canEdit, true);
  assert.equal(await actions.edit("stale"), false);
  assert.equal(session.pendingTranscript.value, null);
  assert.equal(await actions.edit("unsent"), true);
  assert.equal(target.delivery.find("unsent"), null);
  assert.equal(view.state.draft.value, "Keep my typed request");
  assert.equal(view.state.adapter.value.conversation.previewMessage.text, "Exact temporary words");
  assert.equal(view.state.adapter.value.conversation.previewMessage.actions.editing, true);
  assert.equal(actions.update("stale", "Wrong message"), false);
  assert.equal(actions.update("unsent", ""), true);
  assert.equal(view.state.adapter.value.conversation.previewMessage.text, "");
  assert.equal(view.state.adapter.value.conversation.previewMessage.actions.canSend, false);
  assert.equal(await view.state.adapter.value.conversation.previewMessage.actions.send("unsent"), false);
  assert.equal(sends, 0);
  assert.equal(actions.update("unsent", "Edited speech"), true);
  assert.equal(view.state.adapter.value.conversation.previewMessage.actions.canSend, true);
  assert.equal(await view.state.adapter.value.conversation.previewMessage.actions.send("unsent"), true);
  assert.equal(sends, 1);
  assert.deepEqual(target.delivery.find("unsent").payload.request, { text: "Edited speech" });
  assert.equal(view.state.draft.value, "Keep my typed request");
  assert.equal(view.state.adapter.value.conversation.previewMessage, null);
  assert.equal(view.state.adapter.value.conversation.turns.length, 0);
  await target.delivery.send({ message: "Only these words", request: { text: "Only these words", steer: true } },
    { messageId: "discard", deliver: async () => ({ ok: false, error: "No active turn" }) });
  binding.onTranscript({ id: "discard", text: "Only these words" }, { canTake: true });
  target.delivery.state.messages.push({ id: "uncertain", status: "uncertain" });
  assert.equal(view.state.adapter.value.conversation.previewMessage.actions.canDiscard, false);
  const before = calls.length;
  assert.equal(await view.state.adapter.value.conversation.previewMessage.actions.discard("discard"), false);
  assert.equal(calls.length, before);
  target.delivery.state.messages.pop();
  assert.equal(await view.state.adapter.value.conversation.previewMessage.actions.discard("discard"), true);
  assert.equal(target.delivery.find("discard"), null);
  assert.equal(view.state.draft.value, "Keep my typed request");
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.subscriptions.size, 1);
});

for (const recovery of ["edit", "discard"]) {
  test(`Colleague retains failed A and newer B through explicit ${recovery}`, async t => {
    const view = mount(t, async () => ({ ok: true, messages: [], status: "ready" }));
    await flush();
    await view.state.openVoice();
    const { binding, session } = view.state.voice.controller.state;
    const target = view.state.conversation.runtime.value;
    view.state.draft.value = "Keep typed draft";
    session.pendingTranscript.value = { messageId: "failed-a", text: "Failed A words", focus: { projectSlug: "original" } };
    session.takeTranscript = async messageId => {
      if (session.pendingTranscript.value?.messageId === messageId) session.pendingTranscript.value = null;
      else binding.onTranscript(null, { canTake: false });
      return true;
    };
    session.beginTranscriptEdit = async messageId => {
      if (session.pendingTranscript.value?.messageId !== messageId) return false;
      session.pendingTranscript.value = { ...session.pendingTranscript.value, editing: true };
      return true;
    };
    session.editTranscript = (text, messageId) => {
      if (session.pendingTranscript.value?.messageId === messageId) session.pendingTranscript.value = { ...session.pendingTranscript.value, text };
    };
    session.deliverTranscript = async () => {
      const pending = session.pendingTranscript.value;
      await target.delivery.send({ message: pending.text, request: { text: pending.text } },
        { messageId: pending.messageId, deliver: async () => ({ ok: true }) });
      session.pendingTranscript.value = null;
    };
    await target.delivery.send({ message: "Failed A words", request: { text: "Failed A words", steer: true } },
      { messageId: "failed-a", deliver: async () => ({ ok: false, error: "No active turn" }) });
    binding.onTranscript({ id: "live-b", text: "Keep newer B words" }, { canTake: true });
    const previews = view.state.adapter.value.conversation.previewMessages;
    assert.deepEqual(previews.map(preview => preview.id), ["failed-a", "live-b"]);
    assert.equal(previews[0].actions.canEdit, true);
    assert.equal(previews[1].actions.canEdit, false);
    assert.equal(previews[1].actions.canDiscard, true);
    if (recovery === "edit") {
      assert.equal(await previews[0].actions.edit("failed-a"), true);
      assert.equal(target.delivery.find("failed-a"), null);
      assert.equal(view.state.adapter.value.conversation.previewMessages[1].text, "Keep newer B words");
      assert.equal(previews[0].actions.update("failed-a", "Corrected A words"), true);
      assert.equal(await view.state.adapter.value.conversation.previewMessages[0].actions.send("failed-a"), true);
      assert.deepEqual(target.delivery.find("failed-a").payload.request, { text: "Corrected A words" });
    } else {
      assert.equal(await previews[0].actions.discard("failed-a"), true);
      assert.equal(target.delivery.find("failed-a"), null);
    }
    assert.deepEqual(view.state.adapter.value.conversation.previewMessages.map(preview => [preview.id, preview.text]),
      [["live-b", "Keep newer B words"]]);
    assert.equal(view.state.adapter.value.conversation.previewMessages[0].actions.canEdit, true);
    assert.equal(view.state.draft.value, "Keep typed draft");
    assert.equal(view.state.conversation.runtime.value, target);
  });
}

test("a Colleague message the server may hold shows Cancelling… until the server agrees", async t => {
  const agreement = Promise.withResolvers();
  const view = mount(t, async url => url.endsWith("/deliveries/maybe-sent/cancel")
    ? agreement.promise : { ok: true, messages: [], status: "ready" });
  await flush();
  const target = view.state.conversation.runtime.value;
  target.delivery.restoreUncertain({ messageId: "maybe-sent", text: "Maybe sent words" });
  assert.equal(target.delivery.find("maybe-sent").status, "uncertain");
  const cancelled = target.cancelMessage("maybe-sent");
  await flush();
  // Nothing leaves the chat on the browser's own authority.
  assert.equal(target.delivery.find("maybe-sent").cancelling, true);
  assert.equal(view.requests.filter(({ url }) => url.endsWith("/deliveries/maybe-sent/cancel")).length, 1);
  agreement.resolve({ ok: true, cancelled: true, messageId: "maybe-sent" });
  assert.equal(await cancelled, true);
  assert.equal(target.delivery.find("maybe-sent"), null);
});

test("opening Colleague keeps its existing typed body available when voice setup fails", async t => {
  const view = mount(t, async () => ({ ok: true, messages: [], status: "ready" }));
  await flush();
  view.state.draft.value = "I can send this without speech";
  view.state.voice.open = async () => { throw new Error("Speech is unavailable"); };
  await assert.rejects(view.state.toggleConversation(), /Speech is unavailable/);
  assert.equal(view.state.open.value, true);
  assert.equal(view.state.bodyVisible.value, true);
  assert.equal(view.state.adapter.value.composer.canSend, true);
  assert.equal(view.state.draft.value, "I can send this without speech");
  assert.equal(view.subscriptions.size, 1);
});

test("the Colleague launcher opens its target while Main is inline and preserves a pending target switch", async t => {
  const view = mount(t, async () => ({ ok: true, messages: [], status: "ready" }));
  await flush();
  view.state.draft.value = "Keep this Colleague draft";
  const state = view.state.voice.controller.state;
  const main = { id: "main", presentation: "inline", label: "Project agent" };
  const recording = { hasUnsentSpeech: vue.ref(true) };
  state.binding = main;
  state.session = recording;
  state.visible = true;
  assert.equal(view.state.shown.value, false, "Main's inline controls are not an open Colleague dialog");
  assert.equal(view.state.minimizedVoice.value, false, "Main's visible inline view is not a minimized dialog");
  view.state.voice.open = async binding => {
    state.nextTarget = binding;
    state.visible = true;
    return false;
  };
  await view.state.toggleConversation();
  assert.equal(state.binding, main);
  assert.equal(state.session, recording, "opening Colleague cannot discard Main's recording");
  assert.equal(state.nextTarget.socketUrl, "/api/vibe64/colleague/voice/ws");
  assert.equal(view.state.shown.value, true, "the existing pending-switch dialog becomes reachable");
  assert.equal(view.state.bodyVisible.value, false, "Colleague does not cover the pending-switch dialog");
  assert.equal(view.state.draft.value, "Keep this Colleague draft");
  assert.equal(nonFocusPosts(view.requests).length, 0, "opening sends no agent request");
});

test("a pending switch away from Colleague's voice shows its conversation only in the voice host's window", async t => {
  const view = mount(t, async () => ({ ok: true, conversationId: "switch-person", messages: [], status: "ready" }));
  await flush();
  view.state.desktopPanelTarget.value = vue.markRaw({ id: "desktop-panel" });
  view.state.panelTarget.value = vue.markRaw({ id: "phone-panel" });
  await view.state.openVoice();
  const state = view.state.voice.controller.state;
  const { binding } = state;
  assert.equal(view.state.frameOpen.value, true, "Colleague's voice opens in its own drawer or phone dialog");
  // Main's Talk while Colleague holds unsent words: the controller keeps
  // Colleague and asks, and the host's window takes the conversation.
  state.nextTarget = { id: "main", presentation: "inline", label: "Project agent" };
  binding.setConversationTarget(vue.markRaw({ id: "switch-window" }));
  for (const xs of [false, true]) {
    view.state.xs.value = xs;
    await flush();
    assert.equal(view.state.bodyVisible.value, true, "the conversation stays visible beside the choice");
    assert.equal(view.state.frameOpen.value, false, "Colleague's own drawer and dialog stay closed meanwhile");
  }
  state.nextTarget = null;
  binding.setConversationTarget(null);
  await flush();
  assert.equal(view.state.frameOpen.value, true, "Stay here returns the conversation to Colleague's own frame");
  assert.equal(state.binding, binding);
});

async function mountVoiceHost(t, preferences) {
  const filename = new URL("../../packages/vibe64-voice/src/client/Vibe64VoiceHost.vue", import.meta.url);
  const { descriptor } = parse(await readFile(filename, "utf8"), { filename: String(filename) });
  const { code } = await transform(compileScript(descriptor, { id: "voice-host" }).content, { format: "cjs" });
  const key = Symbol("voice-host");
  const controller = { state: {}, open({ conversation }) { this.state.binding = conversation; return true; }, dispose() {} };
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    if (name === "vue") return vue;
    if (name === "@jskit-ai/assistant-voice/client") return { createVoiceConversationController: () => controller, VoiceConversationHost: {} };
    assert.equal(name, "./voiceHost.js");
    return { VIBE64_VOICE_KEY: key };
  }, module, module.exports);
  const events = [];
  const props = vue.reactive({ preferences });
  let voice;
  const renderer = vue.createRenderer({ createComment: () => ({}), createElement: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, patchProp() {}, setElementText() {}, setText() {}, parentNode: () => null, nextSibling: () => null });
  const app = renderer.createApp({ setup() {
    module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) });
    return () => vue.h({ setup() { voice = vue.inject(key); return () => null; } });
  } });
  app.mount({});
  t.after(() => app.unmount());
  return { controller, events, props, voice };
}

test("the root voice host keeps live adapters and forwards explicit preferences and canonical playback", async t => {
  const { controller, events, props, voice } = await mountVoiceHost(t, {
    actorKey: "original-actor",
    colleague: { avatar: "colleague-artwork", voice: "kitten_jasper" },
    coding: { avatar: "coding-artwork", voice: "kitten_bella" }
  });
  let adapter = { composer: { draft: "original" } };
  let available = true;
  let presentation = "inline";
  const changes = [];
  const playback = [];
  const original = { preferenceTarget: "colleague", id: "retained-target", conversationId: "canonical-conversation",
    get adapter() { return adapter; }, get available() { return available; },
    get presentation() { return presentation; },
    get state() { return { status: available ? "ready" : "unavailable" }; },
    onReadAloudChange: value => changes.push(value), onPlayback: event => playback.push(event) };
  await voice.open(original);
  const binding = controller.state.binding;
  assert.equal(binding.id, original.id);
  assert.equal(binding.conversationId, original.conversationId);
  assert.equal(binding.defaults.readAloud, false);
  assert.equal(binding.avatar, "colleague-artwork", "the Colleague binding uses its personal artwork");
  assert.equal(binding.defaults.voiceId, "kitten_jasper");
  assert.equal(binding.presentation, "inline");
  assert.deepEqual(events, [], "default hydration emits no preference or playback event");
  adapter = { composer: { draft: "updated" } };
  assert.equal(binding.adapter, adapter);
  presentation = "dialog";
  assert.equal(binding.presentation, "dialog", "an unmounted inline view returns to the retained dialog target");
  available = false;
  assert.equal(binding.available, false);
  assert.equal(binding.state.status, "unavailable");
  props.preferences = {
    actorKey: "successor-actor",
    colleague: { readAloud: true, voice: "current", avatar: "colleague-artwork" },
    coding: { avatar: "coding-artwork", voice: "kitten_bella" }
  };
  assert.equal(binding.defaults.readAloud, true);
  assert.equal(binding.defaults.voiceId, "");
  assert.deepEqual(changes, []);
  binding.onReadAloudChange(false);
  const event = { conversationId: "canonical-conversation", outputId: "canonical-output", phase: "completed" };
  binding.onPlayback(event);
  assert.deepEqual(changes, [false]);
  assert.equal(playback[0], event);
  assert.deepEqual(events, [["read-aloud-change", false, { target: "colleague", actorKey: "original-actor" }], ["playback", event]]);
  await voice.open({ ...original, preferenceTarget: "coding", id: "coding-target", conversationId: "coding-conversation" });
  assert.equal(controller.state.binding.avatar, "coding-artwork");
  assert.equal(controller.state.binding.defaults.voiceId, "kitten_bella");
  assert.equal(controller.state.binding.defaults.readAloud, false, "Colleague's sound choice is not borrowed by coding");
  assert.equal(binding.avatar, "colleague-artwork", "retained bindings continue reading their own profile");
  assert.equal(binding.narration, undefined, "Colleague has no opt-in Main narrator");
  let turns = [{ turnId: "main-turn", messages: [] }];
  let loading = false;
  let eligible = true;
  const main = { ...original, preferenceTarget: "coding", id: "main-target", defaults: { readAloud: true },
    get narration() { return { turns, loading, working: true, eligible,
      vocalizeThinking: false, vocalizeInterimTurns: false, thinkingSounds: true }; } };
  assert.equal(voice.readAloudFor(main), true, "idle presentation reads the same original default as open");
  assert.equal(voice.readAloudChangePendingFor(main), false);
  await voice.open(main);
  const mainBinding = controller.state.binding;
  assert.equal(mainBinding.defaults.readAloud, true, "Main restores its original absent-choice default");
  assert.equal(mainBinding.narration.turns, turns);
  props.preferences.coding = { readAloud: false, vocalizeThinking: true, vocalizeInterimTurns: true, thinkingSounds: false, isSaving: true };
  assert.equal(mainBinding.defaults.readAloud, false, "an explicit saved choice wins over Main's default");
  assert.equal(voice.readAloudFor(main), false);
  assert.equal(voice.readAloudChangePendingFor(main), true);
  assert.equal(mainBinding.readAloudChangePending, true, "the shared toggle reads the same per-target pending-save fence");
  props.preferences.coding.isSaving = false;
  assert.equal(mainBinding.readAloudChangePending, false);
  assert.deepEqual(mainBinding.narration, { turns, loading: false, working: true, eligible: true,
    vocalizeThinking: true, vocalizeInterimTurns: true, thinkingSounds: false });
  turns = [{ turnId: "new-main-turn", messages: [] }];
  loading = true;
  eligible = false;
  assert.equal(mainBinding.narration.turns, turns);
  assert.equal(mainBinding.narration.loading, true);
  assert.equal(mainBinding.narration.eligible, false);
  assert.equal(events.length, 2, "remote preference and narrator hydration write no echo");
  mainBinding.onReadAloudChange(true);
  assert.deepEqual(events.at(-1), ["read-aloud-change", true, { target: "coding", actorKey: "successor-actor" }]);
  assert.deepEqual(changes, [false, true], "the binding's original callback is retained");
});

test("the root voice host starts each face as the person last left it and emits only explicit Minimise/Show changes", async t => {
  const { events, props, voice } = await mountVoiceHost(t, {});
  assert.equal(voice.avatarVisibleFor("coding"), null, "before preferences load the face state is unknown, not a default");
  voice.setAvatarVisible("coding", false);
  assert.deepEqual(events, [], "an unknown choice is never written");
  props.preferences = { actorKey: "person", colleague: { avatar: "merc" }, coding: { avatar: "yu", avatarVisible: false } };
  assert.equal(voice.avatarVisibleFor("colleague"), true, "a person with no saved choice starts with the face shown");
  assert.equal(voice.avatarVisibleFor("coding"), false, "a saved Minimise starts minimised");
  voice.setAvatarVisible("coding", false);
  voice.setAvatarVisible("colleague", true);
  assert.deepEqual(events, [], "hydration and unchanged choices write nothing");
  voice.setAvatarVisible("coding", true);
  voice.setAvatarVisible("colleague", false);
  assert.deepEqual(events, [
    ["avatar-visibility-change", true, { target: "coding", actorKey: "person" }],
    ["avatar-visibility-change", false, { target: "colleague", actorKey: "person" }]
  ]);
  assert.equal(voice.avatarVisibleFor("coding"), false, "the composing host owns persistence; the root only reads its preferences");
});

test("Colleague's face starts as the person last left it and only Minimise/Show change that saved choice", async t => {
  const view = mount(t, async () => ({ ok: true, conversationId: "same-person", messages: [], status: "ready" }));
  await flush();
  delete view.voice.avatarPreferences.colleague;
  assert.equal(view.state.avatarVisible.value, null, "no face renders before the person's preferences load");
  view.voice.avatarPreferences.colleague = { avatarVisible: false };
  assert.equal(view.state.avatarSize.value, "hidden", "a saved Minimise starts minimised, never open first");
  view.state.avatarSize.value = "compact";
  view.voice.avatarPreferences.colleague = { avatarVisible: true };
  assert.equal(view.state.avatarSize.value, "compact");
  view.state.avatarSize.value = "hidden";
  assert.deepEqual(view.events.filter(([name]) => name === "avatar-visibility-change"),
    [["avatar-visibility-change", "colleague", true], ["avatar-visibility-change", "colleague", false]]);
});

test("Colleague model selection uses its canonical identity and the existing product choice", async t => {
  const assistantSelection = { engineId: "codex", modelProviderId: "openai", modelId: "offered-model", catalogRevision: "observed-revision" };
  const view = mount(t, async (url, options) => ({ ok: true, conversationId: "same-person", messages: [], status: "ready",
    ...(url.endsWith("/selection") ? { assistantSelection: options.body.selection.assistantSelection } : {}) }));
  await flush();
  view.state.draft.value = "Keep this draft";
  const result = await view.state.selectModel(assistantSelection);
  await flush();
  assert.equal(result.ok, true);
  const changes = nonFocusPosts(view.requests);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].url, "/api/assistant/app/conversations/same-person/selection");
  assert.deepEqual(changes[0].options.body, { selection: { assistantSelection } });
  assert.equal(changes[0].options.headers["x-jskit-surface"], "app");
  assert.deepEqual(view.state.product.value.assistantSelection, assistantSelection);
  assert.equal(view.state.draft.value, "Keep this draft");
  assert.equal(view.requests.some(({ url }) => url === "/api/vibe64/colleague/model"), false);
});

test("no usable Colleague model keeps the draft and says so once", async t => {
  const props = vue.reactive({ name: "Colleague" });
  const view = mount(t, async () => ({ ok: true, conversationId: "same-person", messages: [], status: "failed",
    error: "Connect an AI and choose an available Colleague model in AI setup before using Colleague.",
    modelSetupRequired: true }), props);
  await flush();
  view.state.draft.value = "Keep this unsent request";
  await view.state.submit();
  assert.equal(nonFocusPosts(view.requests).length, 0, "Send waits for an AI instead of failing");
  assert.equal(view.notices.length, 0, "the banner is the only message; no snackbar repeats it");
  assert.equal(view.state.draft.value, "Keep this unsent request");
});

test("Colleague signals a local message submission before its delayed admission", async (t) => {
  const admission = Promise.withResolvers();
  const view = mount(t, async (url) => url.endsWith("/messages") ? admission.promise : { messages: [], status: "ready" });
  await flush();
  await view.state.openVoice();
  const sending = view.state.sendMessage("Please speak again", { messageId: "invitation" });
  await flush();
  assert.deepEqual(view.events, [["message-submit", "invitation"]]);
  const queued = view.state.sendMessage("A follow-up", { messageId: "other" });
  await flush();
  assert.equal(view.events.length, 1, "locally queued sends do not invite speech before dispatch");
  view.setConversation({ messages: [{ id: "invitation", role: "user", text: "Please speak again" }], status: "working" });
  admission.resolve({ status: "accepted", messageId: "invitation", turnId: "invitation" });
  await sending;
  await flush();
  assert.equal(view.state.voice.controller.state.binding.state.messages[0].id, "invitation");
  // Once the first message is admitted, a steerable Colleague sends the
  // follow-up into the working turn instead of waiting for it to settle.
  await queued;
  assert.deepEqual(view.events, [["message-submit", "invitation"], ["message-submit", "other"]]);
});

test("nonsteerable Colleague keeps typed and spoken follow-ups local until each real turn is ready", async t => {
  const authored = [];
  let view;
  view = mount(t, async (url, options) => {
    if (!url.endsWith("/messages")) return { messages: [], status: "working", capabilities: { steering: false } };
    const input = structuredClone(options.body);
    authored.push(input);
    view.setConversation({ messages: authored.map(message => ({ id: message.messageId, role: "user", text: message.text })),
      status: "working", capabilities: { steering: false } });
    view.publish({ type: "accepted" });
    return { status: "accepted", messageId: input.messageId, turnId: input.messageId };
  });
  await flush();
  assert.equal(view.state.adapter.value.composer.submitLabel, "Send");
  assert.equal(view.state.adapter.value.composer.disabled, false);
  view.state.draft.value = "Typed while working";
  const typed = view.state.submit();
  const focus = { projectSlug: "captured-project" };
  const spoken = view.state.sendMessage("Spoken while working", { messageId: "spoken-follow-up", focus });
  focus.projectSlug = "later-project";
  await flush();
  const [typedEntry, spokenEntry] = view.state.conversation.runtime.value.delivery.state.messages;
  assert.equal(typedEntry.status, "pending");
  assert.equal(spokenEntry.status, "pending");
  assert.equal(authored.length, 0, "follow-ups make no HTTP message request while the real turn is working");
  assert.equal(view.state.draft.value, "Typed while working", "accepted-only draft clearing remains intact");
  assert.equal(view.state.adapter.value.composer.disabled, false);
  view.setConversation({ status: "ready", capabilities: { steering: false } });
  view.publish({ type: "settled" });
  await typed;
  await flush();
  assert.deepEqual(authored[0], { messageId: typedEntry.id, text: typedEntry.text,
    data: { clientId: authored[0].data.clientId, focus: {} } });
  assert.equal(authored.length, 1, "the spoken follower waits for the typed request's turn");
  view.setConversation({ messages: [{ id: typedEntry.id, role: "user", text: typedEntry.text }],
    status: "ready", capabilities: { steering: false } });
  view.publish({ type: "settled" });
  await spoken;
  assert.deepEqual(authored[1], { messageId: "spoken-follow-up", text: "Spoken while working",
    data: { clientId: authored[0].data.clientId, focus: { projectSlug: "captured-project" } } });
  assert.equal(view.requests.some(({ url }) => url.endsWith("/cancel")), false);
});

test("Colleague updates one reply bubble while keeping unfinished text out of voice history", async (t) => {
  const response = { messages: [{ id: "user", role: "user", text: "Hi" }], status: "working", streamingReply: null };
  const view = mount(t, async () => structuredClone(response));
  await flush();
  await view.state.openVoice();
  response.streamingReply = { id: "answer", role: "assistant", text: "Hello", status: "inProgress" };
  let snapshot = view.setConversation(response, 1);
  view.publish({ type: "message", ...snapshot.streaming.messages[0], streaming: snapshot.streaming });
  assert.equal(view.state.adapter.value.conversation.turns[0].assistant.text, "Hello");
  assert.equal(view.state.adapter.value.conversation.turns[0].pending, true);
  assert.equal(view.state.voice.controller.state.binding.state.messages.length, 1, "voice receives only saved messages");
  response.streamingReply.text = "Hello world";
  snapshot = view.setConversation(response, 2);
  view.publish({ type: "message", ...snapshot.streaming.messages[0], streaming: snapshot.streaming });
  assert.equal(view.state.adapter.value.conversation.turns.length, 1);
  assert.equal(view.state.adapter.value.conversation.turns[0].assistant.text, "Hello world");
  response.messages.push({ id: "answer", role: "assistant", text: "Hello world" });
  response.streamingReply = null;
  response.status = "ready";
  view.setConversation(response, 3);
  view.publish({ type: "settled", turnId: "user", status: "complete" });
  await flush();
  assert.equal(view.state.adapter.value.conversation.turns.length, 1);
  assert.equal(view.state.adapter.value.conversation.turns[0].pending, false);
  assert.equal(view.state.voice.controller.state.binding.state.messages.length, 2);
});

test("an older failed refresh cannot restore a recovered connection error", { timeout: 10_000 }, async (t) => {
  const pending = [];
  const view = mount(t, (url, options) => {
    if (options.method === "POST" && url.endsWith("/focus")) return { ok: true };
    assert.equal(options.method, "GET");
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  });
  const newer = view.state.refresh();
  pending[1].resolve({ messages: [], status: "ready", error: "" });
  await newer;
  pending[0].reject(new Error("Old network failure"));
  await flush();
  assert.equal(view.state.connectionError.value, "");
  assert.equal(view.notices.length, 0);
});

test("renaming updates conversation and composer labels without losing the draft", async (t) => {
  const props = vue.reactive({ name: "Colleague" });
  const view = mount(t, async () => ({ messages: [], status: "ready" }), props);
  await flush();
  view.state.draft.value = "Keep my question";
  props.name = "Ada";
  await flush();
  assert.equal(view.state.adapter.value.conversation.assistantLabel, "Ada");
  assert.equal(view.state.adapter.value.composer.ariaLabel, "Message Ada");
  assert.equal(view.state.adapter.value.composer.submitAriaLabel, "Send to Ada");
  assert.equal(view.state.draft.value, "Keep my question");
});

function conversationSnapshot(response = {}, streamRevision = response.streamRevision || 0) {
  const messages = response.messages || [];
  const conversationLog = conversationTurnsFromMessages(messages).map(turn => ({ ...turn,
    metadata: { runtime: { status: turn.assistant || response.status !== "working" ? "complete" : "running", origin: "user" } }
  }));
  const reply = response.streamingReply;
  const live = reply?.text ? conversationTurnsFromMessages([...messages, reply]).at(-1) : null;
  return {
    id: response.conversationId || "conversation", status: response.status || "ready", error: response.error || "",
    capabilities: { steering: true, goals: false, attachments: false, ...response.capabilities }, pendingRequest: null, conversationLog,
    streaming: { revision: streamRevision, messages: live ? [{ ...live.assistant,
      turnId: live.turnId, origin: "user", status: "inProgress" }] : [] }
  };
}

// node:test runs a test's after hooks first in, first out. A test that mounts twice therefore gets one teardown:
// it unmounts every app while the stand-in window is still there, then puts back the globals this file found. One
// hook per mount would take the window away before the second app unmounts, and leave the first mount's stand-ins.
const originalWindow = globalThis.window;
const originalConfig = globalThis.__JSKIT_CLIENT_APP_CONFIG__;
const mountedApps = new WeakMap();

function mount(t, request, props = vue.reactive({ name: "Colleague" }), viewer = null, sessionStorage = null, voiceHost = null, { learning = null, companionView = null } = {}) {
  const notices = [];
  const events = [];
  const requests = [];
  const focusUpdates = [];
  const listeners = new Map();
  const subscriptions = new Map();
  let canonical = conversationSnapshot();
  let initialized = false;
  function dispatch(event, payload) {
    for (const listener of [...(listeners.get(event) || [])]) listener(payload);
  }
  const socket = {
    connected: true,
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
    },
    off(event, listener) { listeners.get(event)?.delete(listener); },
    emit(event, input) {
      if (event === COLLEAGUE_FOCUS_RELEASE) return;
      assert.equal(event, ASSISTANT_CONVERSATION_UNSUBSCRIBE);
      subscriptions.delete(input.subscriptionId);
    },
    timeout() {
      return { emit(event, input, acknowledge) {
        if (event === COLLEAGUE_FOCUS_UPDATE) {
          focusUpdates.push(JSON.parse(JSON.stringify(input)));
          acknowledge(null, { ok: true });
          return;
        }
        assert.equal(event, ASSISTANT_CONVERSATION_SUBSCRIBE);
        const subscription = { ...input, epoch: crypto.randomUUID(), revision: 0 };
        subscriptions.set(input.subscriptionId, subscription);
        acknowledge(null, { ok: true, subscriptionId: input.subscriptionId,
          streamEpoch: subscription.epoch, state: structuredClone(canonical) });
      } };
    }
  };
  function publish(event, { streamRevision, streamEpoch } = {}) {
    for (const subscription of [...subscriptions.values()]) {
      const revision = streamRevision ?? subscription.revision + 1;
      subscription.revision = Math.max(subscription.revision, revision);
      dispatch(ASSISTANT_CONVERSATION_EVENT, { subscriptionId: subscription.subscriptionId,
        conversationId: subscription.conversationId, streamEpoch: streamEpoch || subscription.epoch,
        streamRevision: revision, event: { conversationId: subscription.conversationId, ...structuredClone(event) } });
    }
  }
  function setConversation(response, streamRevision) {
    initialized = true;
    canonical = conversationSnapshot(response, streamRevision);
    return structuredClone(canonical);
  }
  async function requestHost(url, options = {}) {
    requests.push({ url, options });
    // Canonical reads have their own controlled response. In particular, they
    // must not consume either deferred product request in the stale-read case.
    if (url === `/api/assistant/app/conversations/${canonical.id}` && options.method === "GET") return structuredClone(canonical);
    const result = await request(url, options);
    if (url.startsWith("/api/vibe64/colleague?") && result) {
      if (!initialized) setConversation(result);
      return { ...result, conversationId: result.conversationId || canonical.id };
    }
    return result;
  }
  const display = { xs: vue.ref(false) };
  const voiceState = vue.shallowReactive({ binding: null, session: null, visible: false });
  const avatarPreferences = vue.reactive({ colleague: {} });
  const voice = voiceHost || {
    launcher: vue.ref(null),
    avatarPreferences,
    avatarVisibleFor: target => avatarPreferences[target] ? avatarPreferences[target].avatarVisible !== false : null,
    setAvatarVisible(target, visible) { events.push(["avatar-visibility-change", target, visible]); },
    controller: {
      state: voiceState,
      minimize() { voiceState.visible = false; },
      reveal() { voiceState.visible = true; },
      async end() { voiceState.binding = null; voiceState.session = null; voiceState.visible = false; }
    },
    async open(binding) {
      voiceState.binding = binding;
      voiceState.visible = true;
      const composerBlocked = vue.ref(false);
      voiceState.session = {
        voice: { listening: vue.ref(false) }, microphoneMuted: vue.ref(true), readAloud: vue.ref(true),
        pendingTranscript: vue.ref(null), sending: vue.ref(false), canTakeTranscript: () => true,
        hasUnsentSpeech: composerBlocked, composerBlocked, avatarVisual: vue.ref({ state: "idle" }),
        startHeldRecording() { events.push(["voice-hold-start"]); },
        finishHeldRecording() { events.push(["voice-hold-end"]); },
        discardHeldRecording() { events.push(["voice-hold-cancel"]); },
        inviteSpeech() {},
        stopSpeech() { events.push(["voice-stop-speech"]); }
      };
      return true;
    }
  };
  const module = { exports: {} };
  const imports = {
    "./colleagueFocusBinding.js": { createColleagueFocusBinding },
    "./colleagueLearningRequests.js": { watchColleagueLearningRequests },
    "./colleagueText.js": { HISTORY_UNCONFIRMED_DELIVERY_NOTE, composerNotice, historyConversationLabel },
    "@local/vibe64-training/shared/learner-events": { VIBE64_TRAINING_LEARNER_CHANGED_EVENT: "vibe64.training.learner.changed" },
    "@local/vibe64-core/shared/pageRandomUUID": { pageRandomUUID },
    "/src/lib/vibe64ColleagueModelBridge.js": { useVibe64ColleagueModel: () => ({ register: () => () => {} }) },
    "./colleagueModel.js": { createColleagueModel },
    "./useColleagueConversation.js": { isColleagueBinding, useColleagueConversation },
    "./useColleagueFreshStart.js": { useColleagueFreshStart },
    "./useColleagueHistory.js": { useColleagueHistory },
    "./useColleagueLearning.js": { useColleagueLearning },
    "./useColleagueTeachMe.js": { useColleagueTeachMe },
    "./useColleagueWatchesAndOperations.js": { useColleagueWatchesAndOperations },
    "./ColleagueFreshDialog.vue": { default: {} },
    "./ColleagueOperationsDialog.vue": { default: {} },
    "./ColleagueWatchesDialog.vue": { default: {} },
    "@local/vibe64-accounts/client": { AiOnboardingNudge: {}, requestVibe64AiOnboarding: () => events.push(["ai-onboarding"]) },
    vue,
    vuetify: { useDisplay: () => display },
    "vuetify/components": { VNavigationDrawer: {} },
    "@local/vibe64-voice/client": { useVibe64Voice: () => voice },
    "./colleagueNavigation.js": { createColleagueNavigation, navigateColleagueBrowser },
    "@jskit-ai/assistant-voice/client": { ConversationDialog: {}, VoiceConversationControls: {},
      useVoiceLauncher: launcherModule.exports.useVoiceLauncher },
    "@jskit-ai/realtime/client/composables/useRealtimeEvent": realtimeComposables,
    "/src/lib/vibe64AssistantHost.js": assistantHostKeys,
    "@jskit-ai/shell-web/client/error": { useShellWebErrorRuntime: () => ({ report: notice => notices.push(notice) }) },
    "@jskit-ai/assistant-core/client/conversation": { AssistantConversationElement: {}, AssistantConversationStatus: {}, AssistantPromptInput: {}, AssistantTranscript: {} },
    "/src/components/studio/vibe64-session/Vibe64SessionAssistantMenu.vue": { default: {} },
    "/src/components/studio/Vibe64SecureRequests.vue": { default: {} },
    "/src/lib/vibe64AccountConnectionsDialog.js": {
      requestVibe64AccountConnectionsDialog: options => { events.push(["account-setup", options]); return true; }
    }
  };
  new Function("require", "module", "exports", code)(name => {
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  }, module, module.exports);
  const windowEvents = new EventTarget();
  globalThis.window = {
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    dispatchEvent: windowEvents.dispatchEvent.bind(windowEvents), sessionStorage
  };
  globalThis.__JSKIT_CLIENT_APP_CONFIG__ = {
    surfaceDefinitions: { app: { requiresWorkspace: false } },
    assistantSurfaces: { app: { settingsSurfaceId: "app", configScope: "global" } }
  };
  let state;
  let element;
  const renderer = vue.createRenderer({
    createComment: () => ({}), createElement: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, patchProp() {}, setElementText() {}, setText() {},
    parentNode: () => null, nextSibling: () => null
  });
  const app = renderer.createApp({ setup() {
    Object.assign(props, { request: requestHost, focus: {}, navigate: async () => ({}) });
    state = module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) });
    // The moved preview belongs to the actual element display after delivery,
    // never the canonical turns observed by admission reconciliation.
    const elementProps = vue.reactive({ get adapter() { return state.adapter.value; } });
    element = elementModule.exports.default.setup(elementProps, { expose() {} });
    return () => null;
  } });
  const placement = createWebPlacementRuntime({ components: new Map(), logger: silentLogger });
  placement.setContext({ surfaceConfig: { defaultSurfaceId: "app", surfacesById: {
    app: { id: "app", routeBase: "/", requiresWorkspace: false }
  } } });
  app.provide("jskit.shell-web.runtime.web-placement.client", placement);
  if (viewer) app.provide(assistantHostKeys.VIBE64_ASSISTANT_VIEWER_KEY, viewer);
  // What every host's shell context provides; a test passes its own learning controller or selected view.
  app.provide(assistantHostKeys.VIBE64_LEARNING_KEY, learning || vue.reactive({ colleagueRequest: { value: null }, consumeColleagueRequest: () => null }));
  app.provide(assistantHostKeys.VIBE64_COLLEAGUE_VIEW_KEY, companionView || vue.shallowRef(null));
  app.provide(assistantHostKeys.VIBE64_COLLEAGUE_LAUNCHER_KEY, vue.shallowRef(null));
  app.provide(assistantHostKeys.VIBE64_PAGE_ACTIVITY_KEY, { report() {}, subscribe: () => () => {} });
  app.provide(routeLocationKey, vue.reactive({ path: "/" }));
  app.provide("jskit.realtime.runtime.client.socket", socket);
  app.mount({});
  if (!mountedApps.has(t)) {
    mountedApps.set(t, []);
    t.after(() => {
      for (const mounted of mountedApps.get(t).reverse()) mounted.unmount();
      if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
      if (originalConfig === undefined) delete globalThis.__JSKIT_CLIENT_APP_CONFIG__; else globalThis.__JSKIT_CLIENT_APP_CONFIG__ = originalConfig;
    });
  }
  mountedApps.get(t).push(app);
  return { state, notices, events, requests, focusUpdates, socket, subscriptions, publish, setConversation, dispatch, display: element.conversation, voice,
    reconnect() {
      socket.connected = false;
      dispatch("disconnect");
      socket.connected = true;
      dispatch("connect");
    }
  };
}

test("avatar tap stays a tap; holding emits one recording gesture and suppresses its trailing click", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mount(t, async () => ({ messages: [], status: "ready" }), vue.reactive({ name: "Colleague", holdToTalk: true }));
  await flush();
  const press = { pointerId: 1, button: 0, isPrimary: true, currentTarget: { setPointerCapture() {} } };
  view.state.startAvatarPress(press);
  t.mock.timers.tick(100);
  view.state.endAvatarPress(press);
  t.mock.timers.tick(400);
  assert.deepEqual(view.events, []);
  view.state.startAvatarPress(press);
  t.mock.timers.tick(350);
  await flush();
  assert.deepEqual(view.events, [["voice-hold-start"]]);
  view.state.endAvatarPress(press);
  view.state.cancelAvatarPress();
  assert.deepEqual(view.events, [["voice-hold-start"], ["voice-hold-end"]]);
  // A click as the browser dispatches it: the page's capture listeners first, then the launcher's own handler.
  const click = detail => {
    const event = Object.assign(new Event("click", { cancelable: true }), { detail });
    globalThis.window.dispatchEvent(event);
    if (!event.defaultPrevented) view.state.avatarClick(event);
    return event;
  };
  assert.equal(click(1).defaultPrevented, true);
  assert.equal(click(0).defaultPrevented, false, "Keyboard activation remains available.");
});

test("cancelled avatar holds stop once and do not complete a recording", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mount(t, async () => ({ messages: [], status: "ready" }), vue.reactive({ name: "Colleague", holdToTalk: true }));
  await flush();
  const press = { pointerId: 2, button: 0, currentTarget: { setPointerCapture() {} } };
  view.state.startAvatarPress(press);
  t.mock.timers.tick(350);
  await flush();
  view.state.cancelAvatarPress();
  view.state.endAvatarPress(press);
  assert.deepEqual(view.events, [["voice-hold-start"], ["voice-hold-cancel"]]);
});

async function flush() { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick(); }


test("live replies precede polling, reject stale projections and reconcile completion once", async (t) => {
  const response = { messages: [{ id: "u", role: "user", text: "Hi" }], status: "working",
    streamEpoch: "runtime", streamRevision: 1, conversationId: "conversation" };
  const view = mount(t, async () => structuredClone(response));
  await flush();
  await view.state.openVoice();
  const message = { messageId: "answer", turnId: "u", origin: "user",
    text: "Enough to start speaking. ", role: "assistant", status: "inProgress" };
  const projection = { type: "message", ...message, streaming: { revision: 3, messages: [message] } };
  view.publish(projection, { streamRevision: 3 });
  assert.equal(view.state.voice.controller.state.binding.state.streamingReply.text, projection.text);
  await view.state.refresh();
  view.state.adapter.value.actions.reload();
  await flush();
  view.publish({ type: "message-complete", turnId: "u", messageId: "answer",
    streaming: { revision: 2, messages: [] } }, { streamRevision: 2 });
  assert.equal(view.state.voice.controller.state.binding.state.streamingReply.text, projection.text, "a late HTTP response or event cannot rewind speech");
  const final = { id: "answer", text: "Enough to start speaking. Finished.", role: "assistant" };
  const completed = view.setConversation({ ...response, status: "ready", messages: [...response.messages, final] }, 4);
  view.publish({ type: "message", ...message, text: final.text, status: "complete", streaming: completed.streaming }, { streamRevision: 4 });
  view.publish({ type: "settled", turnId: "u", status: "complete" });
  await flush();
  assert.equal(view.state.voice.controller.state.binding.state.messages.filter(message => message.id === "u:assistant").length, 1);
  assert.equal(view.state.voice.controller.state.binding.state.streamingReply, null);
  view.publish(projection, { streamRevision: 3 });
  assert.equal(view.state.voice.controller.state.binding.state.streamingReply, null, "late tokens cannot replay a completed reply");
});


test("live user transcription shares chat and is replaced once by its admitted message", async (t) => {
  const props = vue.reactive({ name: "Colleague" });
  const response = { messages: [], status: "ready" };
  const view = mount(t, async () => structuredClone(response), props);
  await flush();
  await view.state.openVoice();
  view.state.draft.value = "My independent typed draft";
  view.state.voiceTranscript.value = { id: "voice-1", text: "I meant A" };
  assert.equal(view.display.value.turns[0].user.text, "I meant A");
  assert.equal(view.display.value.turns[0].optimistic.status, "pending");
  view.state.voiceTranscript.value.text = "I meant A with sugar";
  assert.equal(view.display.value.turns[0].user.text, "I meant A with sugar");
  assert.equal(view.state.voice.controller.state.binding.state.messages.length, 0, "partial words are not canonical history");
  response.messages = [{ id: "voice-1", role: "user", text: view.state.voiceTranscript.value.text }];
  await view.state.refresh();
  view.setConversation(response);
  view.publish({ type: "accepted", turnId: "voice-1", messageId: "voice-1" });
  await flush();
  assert.equal(view.display.value.turns.length, 1);
  assert.equal(view.display.value.turns[0].optimistic, undefined);
  view.state.voiceTranscript.value = null;
  assert.equal(view.display.value.turns.length, 1);
  assert.equal(view.state.draft.value, "My independent typed draft");
});

test("fresh confirmation leaves old voice and drafts intact until exact archive success and retries a lost response unchanged", async t => {
  let completeFresh;
  let current = "original";
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) return new Promise((resolve, reject) => { completeFresh = { resolve, reject, body: options.body }; });
    if (url.startsWith("/api/assistant/")) return conversationSnapshot({ conversationId: current });
    return { ok: true, conversationId: current, messages: [], status: "ready", watches: [{ watchId: "watch", status: "active" }] };
  });
  await flush();
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  const runtime = view.state.conversation.runtime.value;
  const focus = { projectSlug: "tea", sessionId: "old-session" };
  await runtime.delivery.send({ message: "Original unknown words", request: { text: "Original unknown words", data: { clientId: "original-client", focus } } },
    { messageId: "unknown-a", deliver: async () => ({ ok: false, status: "uncertain", error: "Admission response was lost." }) });
  session.pendingTranscript.value = { messageId: "unknown-a", text: "Original unknown words", focus };
  view.state.draft.value = "Keep typed draft";
  view.state.showFreshConfirmation();
  view.state.closeFreshConfirmation();
  assert.equal(view.requests.some(request => request.url.endsWith("/conversations/fresh")), false, "Cancel cannot start the server operation");
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.state.draft.value, "Keep typed draft");
  view.state.showFreshConfirmation();
  const first = view.state.startFresh();
  await flush();
  assert.equal(view.state.voice.controller.state.session, session, "HTTP in flight is not archive acceptance");
  const originalBody = JSON.parse(JSON.stringify(completeFresh.body));
  assert.equal(originalBody.expectedConversationId, "original");
  assert.deepEqual(originalBody.unconfirmedMessages, [{ messageId: "unknown-a", text: "Original unknown words", clientId: "original-client", focus }]);
  assert.equal(view.state.adapter.value.composer.canSend, false);
  view.state.draft.value = "Latest editable typed draft";
  completeFresh.reject(new Error("Fresh response was lost."));
  assert.equal(await first, false);
  assert.match(view.state.freshError.value, /Nothing was resent/);
  assert.equal(view.state.product.value.conversationId, "original");
  assert.equal(view.state.voice.controller.state.binding, binding);
  assert.equal(runtime.delivery.find("unknown-a").status, "uncertain");
  const reads = view.requests.length;
  await view.state.refresh();
  assert.equal(view.requests.length, reads, "background refresh cannot silently retarget an unresolved fresh operation");
  // An exact canonical acceptance may arrive late. The original annotation body
  // remains stable; the server's history reader owns accepted-ID deduplication.
  view.setConversation({ conversationId: "original", messages: [{ id: "unknown-a", role: "user", text: "Original unknown words" }], status: "ready" });
  view.publish({ type: "accepted", turnId: "unknown-a", messageId: "unknown-a" });
  await flush();
  assert.equal(runtime.delivery.find("unknown-a")?.status === "uncertain", false, "the original runtime reconciles the canonical accepted receipt");
  session.pendingTranscript.value = null;
  const retry = view.state.startFresh();
  await flush();
  assert.deepEqual(completeFresh.body, originalBody);
  current = "latest-current";
  completeFresh.resolve({ ok: true, conversationId: current, status: "ready", watches: [{ watchId: "watch", status: "active" }],
    fresh: { operationId: originalBody.operationId, previousConversationId: "original", conversationId: "first-successor", duplicate: true } });
  assert.equal(await retry, true);
  assert.equal(view.state.product.value.conversationId, "latest-current", "a later server pointer must not reopen a historical receipt successor");
  assert.notEqual(view.state.voice.controller.state.session, session, "the retired session is not reused for the fresh conversation");
  assert.equal(view.state.voice.controller.state.binding.conversationId, "latest-current");
  assert.equal(view.state.voiceSession.value, view.state.voice.controller.state.session);
  assert.equal(view.state.draft.value, "Latest editable typed draft");
  assert.equal(view.state.freshOperation.value, null);
  assert.equal(view.state.watches.value[0].watchId, "watch");
  assert.equal(view.requests.some(({ options }) => options.method === "POST" && options.body?.text), false, "fresh recovery submits no AI message");
});

test("uncertain A does not trap newer known-unsent B: pause then its X reaches the fresh precondition without losing A", async t => {
  let current = "original";
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) {
      current = "new";
      return { ok: true, conversationId: current, fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: current } };
    }
    if (url.startsWith("/api/assistant/")) return conversationSnapshot({ conversationId: current });
    return { ok: true, conversationId: current, messages: [], status: "ready" };
  });
  await flush();
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  const runtime = view.state.conversation.runtime.value;
  await runtime.delivery.send({ message: "Unknown A", request: { text: "Unknown A", data: { clientId: "client-a", focus: { projectSlug: "a" } } } },
    { messageId: "unknown-a", deliver: async () => ({ ok: false, status: "uncertain" }) });
  session.pendingTranscript.value = { messageId: "unknown-a", text: "Unknown A" };
  session.capturing = vue.ref(true);
  session.microphoneMuted.value = false;
  binding.onTranscript({ id: "unsent-b", text: "Newer B" }, { canTake: true });
  session.takeTranscript = async id => {
    assert.equal(id, "unsent-b");
    assert.equal(session.microphoneMuted.value, true, "person explicitly pauses before using the original capture discard");
    session.capturing.value = false;
    binding.onTranscript({ id: "unknown-a", text: "Unknown A" }, { canTake: true });
    return true;
  };
  view.state.draft.value = "Keep typed words";
  const [a, b] = view.state.adapter.value.conversation.previewMessages;
  assert.equal(a.actions.canDiscard, false);
  assert.equal(a.actions.canSend, false);
  assert.equal(b.actions.canDiscard, true);
  assert.equal(b.actions.canEdit, false, "pending A owns the existing edit slot");
  assert.equal(await view.state.startFresh(), false);
  assert.equal(view.requests.some(request => request.url.endsWith("/conversations/fresh")), false);
  session.microphoneMuted.value = true;
  assert.equal(await b.actions.discard("unsent-b"), true);
  assert.equal(session.pendingTranscript.value.messageId, "unknown-a");
  assert.equal(runtime.delivery.find("unknown-a").status, "uncertain");
  assert.equal(view.state.freshBlocked.value, "");
  assert.equal(await view.state.startFresh(), true);
  const fresh = view.requests.find(request => request.url.endsWith("/conversations/fresh"));
  assert.deepEqual(fresh.options.body.unconfirmedMessages.map(message => message.messageId), ["unknown-a"], "known unsent B is never silently archived as uncertain");
  assert.equal(view.state.draft.value, "Keep typed words");
});

for (const changedScope of ["actor", "conversation", "voice"]) {
  test(`fresh completion cannot retire or copy a draft into a changed ${changedScope} scope`, async t => {
    const viewer = vue.ref({ actorKey: "person-a" });
    let finish;
    const view = mount(t, async (url, options) => {
      if (url.endsWith("/conversations/fresh")) return new Promise(resolve => { finish = () => resolve({ ok: true, conversationId: "fresh-a",
        fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: "fresh-a" } }); });
      if (url.startsWith("/api/assistant/")) return conversationSnapshot({ conversationId: "other" });
      return { ok: true, conversationId: viewer.value.actorKey === "person-a" ? "original" : "other", messages: [], status: "ready" };
    }, vue.reactive({ name: "Colleague" }), viewer);
    await flush();
    await view.state.openVoice();
    const originalSession = view.state.voice.controller.state.session;
    view.state.draft.value = "Person A's draft";
    const pending = view.state.startFresh();
    await flush();
    if (changedScope === "actor") {
      viewer.value = { actorKey: "person-b" };
      await flush();
    } else if (changedScope === "conversation") {
      view.state.product.value = { conversationId: "other" };
      await flush();
    } else {
      view.state.voice.controller.state.session = { hasUnsentSpeech: vue.ref(true) };
      view.state.voice.controller.state.binding = { id: "unrelated-main", presentation: "inline" };
    }
    const currentSession = view.state.voice.controller.state.session;
    if (changedScope !== "voice") view.state.draft.value = "New scope's own draft";
    finish();
    assert.equal(await pending, false);
    assert.equal(view.state.voice.controller.state.session, currentSession);
    assert.equal(view.state.product.value.conversationId, changedScope === "voice" ? "original" : "other");
    assert.equal(view.state.draft.value, changedScope === "voice" ? "Person A's draft" : "New scope's own draft");
    assert.equal(originalSession.pendingTranscript.value, null);
  });
}

test("speech starting during held fresh admission remains recoverable and the same operation can finish after explicit resolution", async t => {
  let complete;
  let current = "original";
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) return new Promise(resolve => { complete = () => resolve({ ok: true, conversationId: "fresh",
      fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: "fresh", duplicate: true } }); });
    if (url.startsWith("/api/assistant/")) return conversationSnapshot({ conversationId: current });
    return { ok: true, conversationId: current, messages: [], status: "ready" };
  });
  await flush();
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  session.capturing = vue.ref(false);
  const first = view.state.startFresh();
  await flush();
  const operationId = view.state.freshOperation.value.body.operationId;
  session.capturing.value = true;
  binding.onTranscript({ id: "new-b", text: "Preserve these newer words" }, { canTake: true });
  complete();
  assert.equal(await first, false);
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.state.voiceTranscript.value.text, "Preserve these newer words");
  assert.equal(view.state.product.value.conversationId, "original");
  // Explicit Stop voice resolves capture through the existing owner. The
  // original HTTP operation is checked again; no speech is automatically sent.
  await view.state.closeText();
  const retry = view.state.startFresh();
  await flush();
  assert.equal(view.state.freshOperation.value.body.operationId, operationId);
  current = "fresh";
  complete();
  assert.equal(await retry, true);
  assert.equal(view.requests.filter(request => request.url.endsWith("/messages")).length, 0);
});

test("previous conversations use read-only original cursor pages and never open a runtime or expose delivery actions", async t => {
  const view = mount(t, async url => {
    if (url.includes("/history/page")) {
      const older = url.includes("beforeTurnId=filtered-cursor");
      return { ok: true, id: "archived", readOnly: true,
        conversationLog: older ? [{ turnId: "old", user: { role: "user", messageId: "accepted", text: "Saved words" }, messages: [{ role: "user", messageId: "accepted", text: "Saved words" }] }] : [],
        pagination: { hasMoreBefore: !older, nextBeforeTurnId: older ? "" : "filtered-cursor" },
        unconfirmedMessages: [{ messageId: "unknown", text: "Reported unknown words", clientId: "old-client", source: "client-reported", status: "unconfirmed" }],
        unconfirmedDelivery: { messageId: "unknown", status: "unconfirmed" } };
    }
    if (url.includes("/history?")) return { ok: true, conversations: [{ conversationId: "archived", archivedAt: "2026-10-06T00:00:00Z", unconfirmedCount: 1 }], nextOffset: 20, hasMore: !url.includes("offset=20") };
    return { ok: true, conversationId: "current", messages: [], status: "ready" };
  });
  await flush();
  view.state.draft.value = "Current draft";
  const runtime = view.state.conversation.runtime.value;
  const subscriptionIds = [...view.subscriptions.keys()];
  await view.state.loadHistory();
  await view.state.loadHistory({ more: true });
  assert.ok(view.requests.some(request => request.url.includes("history?offset=20")));
  await view.state.readHistoryPage("archived");
  assert.equal(view.state.historyTurns.value.length, 0);
  assert.equal(view.state.historyPagination.value.nextBeforeTurnId, "filtered-cursor", "filtered internal-only page retains original paging cursor");
  await view.state.readHistoryPage("archived", { more: true });
  assert.ok(view.requests.some(request => request.url.includes("beforeTurnId=filtered-cursor")));
  assert.equal(view.state.historyTurns.value[0].user.text, "Saved words");
  assert.equal(view.state.historyUnconfirmed.value[0].status, "unconfirmed");
  assert.equal(view.state.conversation.runtime.value, runtime);
  assert.deepEqual([...view.subscriptions.keys()], subscriptionIds);
  assert.equal(view.state.voice.controller.state.session, null);
  assert.equal(view.state.draft.value, "Current draft");
  assert.equal(nonFocusPosts(view.requests).length, 0);
  const historyTemplate = descriptor.template.content.split('<ConversationDialog :model-value="historyOpen"')[1];
  assert.ok(historyTemplate.includes("<AssistantTranscript"));
  assert.equal(/AssistantPromptInput|VoiceConversation|@check-delivery|@retry|@send|modelMenu/.test(historyTemplate), false);
  view.state.closeHistory();
  assert.equal(view.state.historyTurns.value.length, 0);
  assert.equal(view.state.historyUnconfirmed.value.length, 0);
});

test("late archived history cannot leak into a changed actor or closed dialog", async t => {
  const viewer = vue.ref({ actorKey: "person-a" });
  let finish;
  const view = mount(t, async url => {
    if (url.includes("/history?")) return new Promise(resolve => { finish = resolve; });
    return { ok: true, conversationId: viewer.value.actorKey, messages: [], status: "ready" };
  }, vue.reactive({ name: "Colleague" }), viewer);
  await flush();
  const read = view.state.loadHistory();
  await flush();
  viewer.value = { actorKey: "person-b" };
  await flush();
  finish({ ok: true, conversations: [{ conversationId: "private-a" }], hasMore: false });
  await read;
  assert.equal(view.state.historyOpen.value, false);
  assert.deepEqual(view.state.historyConversations.value, []);
  const closedRead = view.state.loadHistory();
  await flush();
  view.state.closeHistory();
  finish({ ok: true, conversations: [{ conversationId: "private-b" }], hasMore: false });
  await closedRead;
  assert.deepEqual(view.state.historyConversations.value, []);
});

test("a mismatched fresh receipt cannot end voice or publish a new conversation", async t => {
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) return { ok: true, conversationId: "wrong", fresh: {
      operationId: "different-operation", previousConversationId: options.body.expectedConversationId, conversationId: "wrong" } };
    return { ok: true, conversationId: "original", messages: [], status: "ready" };
  });
  await flush();
  await view.state.openVoice();
  const session = view.state.voice.controller.state.session;
  view.state.draft.value = "Still mine";
  assert.equal(await view.state.startFresh(), false);
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.state.product.value.conversationId, "original");
  assert.equal(view.state.draft.value, "Still mine");
  assert.match(view.state.freshError.value, /receipt did not match/);
  assert.ok(view.state.freshOperation.value.body.operationId);
});

test("a product refresh already in flight cannot retarget the binding during a held fresh operation", async t => {
  let holdRead = false;
  let finishRead;
  let finishFresh;
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) return new Promise(resolve => { finishFresh = () => resolve({ ok: true, conversationId: "fresh",
      fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: "fresh" } }); });
    if (url.startsWith("/api/vibe64/colleague?")) {
      if (holdRead) return new Promise(resolve => { finishRead = resolve; });
      return { ok: true, conversationId: "original", messages: [], status: "ready" };
    }
    return conversationSnapshot({ conversationId: "fresh" });
  });
  await flush();
  await view.state.openVoice();
  const runtime = view.state.conversation.runtime.value;
  const session = view.state.voice.controller.state.session;
  view.state.draft.value = "Preserve while waiting";
  holdRead = true;
  const staleRead = view.state.refresh();
  await flush();
  const fresh = view.state.startFresh();
  await flush();
  finishRead({ ok: true, conversationId: "fresh", status: "ready" });
  await staleRead;
  assert.equal(view.state.product.value.conversationId, "original");
  assert.equal(view.state.conversation.runtime.value, runtime);
  assert.equal(view.state.voice.controller.state.session, session);
  assert.equal(view.state.draft.value, "Preserve while waiting");
  assert.equal(view.state.freshOperation.value.body.expectedConversationId, "original");
  finishFresh();
  assert.equal(await fresh, true);
  assert.equal(view.state.product.value.conversationId, "fresh");
  assert.equal(view.state.draft.value, "Preserve while waiting");
  assert.equal(view.state.freshOperation.value, null);
});

test("another tab's held product refresh retains old recognized words and requires explicit resolved retarget with the same actor draft", async t => {
  let current = "original";
  let holdRead = false;
  let finishRead;
  const view = mount(t, async url => {
    if (url.startsWith("/api/vibe64/colleague?")) {
      if (holdRead) return new Promise(resolve => { finishRead = resolve; });
      return { ok: true, conversationId: current, messages: [], status: "ready" };
    }
    return conversationSnapshot({ conversationId: current });
  });
  await flush();
  await view.state.openVoice();
  const { binding, session } = view.state.voice.controller.state;
  const original = view.state.conversation.runtime.value;
  session.hasUnsentSpeech.value = true;
  binding.onTranscript({ id: "old-recognized-b", text: "Keep these original words" }, { canTake: true });
  view.state.draft.value = "Keep same-person typed draft";
  holdRead = true;
  const read = view.state.refresh();
  await flush();
  current = "other-tab-current";
  finishRead({ ok: true, conversationId: current, status: "ready" });
  await read;
  assert.equal(view.state.product.value.conversationId, "original");
  assert.equal(view.state.conversation.runtime.value, original);
  assert.equal(view.state.voiceSession.value, session);
  assert.equal(view.state.voiceTranscript.value.text, "Keep these original words");
  assert.equal(binding.available, true, "retarget guard does not invent or override runtime availability");
  assert.match(view.state.pointerNotice.value, /Resolve the old speech first/);
  const unresolved = view.state.refresh({ allowRetarget: true });
  await flush();
  finishRead({ ok: true, conversationId: current });
  await unresolved;
  assert.equal(view.state.product.value.conversationId, "original", "even an explicit refresh cannot discard retained unsent speech");
  assert.equal(await view.state.startFresh(), false, "a known external rotation is resolved by refresh, not a stale predecessor fresh request");
  assert.equal(view.requests.some(request => request.url.endsWith("/conversations/fresh")), false);
  // The person explicitly resolves the old voice owner. No new transport,
  // controller availability override or implicit speech transfer is involved.
  await view.state.closeText();
  view.state.voiceTranscript.value = null;
  view.state.draft.value = "Latest same-person draft while waiting";
  holdRead = false;
  await view.state.refresh();
  assert.equal(view.state.product.value.conversationId, "original", "after the notice, retarget still requires the explicit refresh control");
  await view.state.refresh({ allowRetarget: true });
  assert.equal(view.state.product.value.conversationId, "other-tab-current");
  assert.equal(view.state.draft.value, "Latest same-person draft while waiting");
  assert.equal(view.state.voice.controller.state.session, null);
  assert.equal(view.state.pointerNotice.value, "");
  assert.equal(nonFocusPosts(view.requests).length, 0);
});

// Rev 4 (C3): L switches between Develop's conversation and a Learn thread.
// That is the person's own choice: no "changed in another tab" notice, and
// each thread keeps its own draft.
test("switching between Develop and a Learn thread follows the learner's mode without the other-tab notice", async t => {
  let product = { conversationId: "develop", thread: { kind: "develop" } };
  const view = mount(t, async url => {
    if (url.startsWith("/api/vibe64/colleague?")) return { ok: true, ...product, messages: [], status: "ready" };
    return conversationSnapshot({ conversationId: product.conversationId });
  });
  await flush();
  await view.state.openVoice();
  view.state.voice.controller.state.session.hasUnsentSpeech.value = true;
  view.state.draft.value = "Develop draft";
  const reads = () => view.requests.filter(request => request.url.startsWith("/api/vibe64/colleague?")).length;
  const before = reads();
  product = { conversationId: "teacher", thread: { kind: "learn", attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } };
  view.dispatch("vibe64.training.learner.changed", { learnerId: "local", reason: "notes" });
  await flush();
  assert.equal(reads(), before, "a notes change keeps the thread");
  view.dispatch("vibe64.training.learner.changed", { learnerId: "local", reason: "learning-mode" });
  await flush();
  assert.equal(reads(), before + 1, "a mode change reads the server's thread");
  assert.equal(view.state.product.value.conversationId, "teacher");
  assert.deepEqual(view.state.product.value.thread, product.thread);
  assert.equal(view.state.pointerNotice.value, "", "a thread switch is never another tab's change");
  assert.notEqual(view.state.draft.value, "Develop draft", "Develop's draft stays with Develop");
  // Another lesson is another thread too.
  product = { conversationId: "lobby", thread: { kind: "learn" } };
  view.dispatch("vibe64.training.learner.changed", { learnerId: "local", reason: "lesson" });
  await flush();
  assert.equal(view.state.product.value.conversationId, "lobby");
  assert.equal(view.state.pointerNotice.value, "");
});

// A shown Colleague follows L to the other thread; its voice controls never
// keep the hidden previous thread's conversation.
test("a shown Colleague stays shown on the new thread after L and a minimised one reopens there", async t => {
  let product = { conversationId: "develop", thread: { kind: "develop" } };
  const view = mount(t, async url => {
    if (url.startsWith("/api/vibe64/colleague?")) return { ok: true, ...product, messages: [], status: "ready" };
    return conversationSnapshot({ conversationId: product.conversationId });
  });
  await flush();
  await view.state.toggleConversation();
  await flush();
  const state = view.state.voice.controller.state;
  assert.equal(state.binding.conversationId, "develop");
  assert.equal(view.state.bodyVisible.value, true);
  product = { conversationId: "teacher", thread: { kind: "learn", attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } };
  view.dispatch("vibe64.training.learner.changed", { learnerId: "local", reason: "learning-mode" });
  await flush();
  assert.equal(state.binding.conversationId, "teacher", "the voice controls follow the Learn thread");
  assert.equal(view.state.bodyVisible.value, true, "Colleague stays shown");
  assert.equal(view.state.shown.value, true);
  await view.state.toggleConversation();
  assert.equal(view.state.shown.value, false);
  product = { conversationId: "develop", thread: { kind: "develop" } };
  view.dispatch("vibe64.training.learner.changed", { learnerId: "local", reason: "learning-mode" });
  await flush();
  assert.equal(state.binding.conversationId, "teacher", "a minimised Colleague changes nothing until it opens");
  assert.equal(view.state.shown.value, false);
  await view.state.toggleConversation();
  await flush();
  assert.equal(state.binding.conversationId, "develop", "opening shows the current thread, not the old one");
  assert.equal(view.state.bodyVisible.value, true);
});

test("explicit external retarget retains the original uncertain UUID/payload in the original tab draft owner", async t => {
  const records = new Map();
  const storage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key) };
  const viewer = vue.ref({ actorKey: "person-a" });
  let current = "original";
  const view = mount(t, async url => url.startsWith("/api/assistant/") ? conversationSnapshot({ conversationId: current })
    : { ok: true, conversationId: current, messages: [], status: "ready" }, vue.reactive({ name: "Colleague" }), viewer, storage);
  await flush();
  await view.state.openVoice();
  const runtime = view.state.conversation.runtime.value;
  const messageId = crypto.randomUUID();
  const payload = { message: "Unknown captured words", request: { text: "Unknown captured words", data: { clientId: "original-client", focus: { projectSlug: "original-project" } }, steer: true } };
  await runtime.delivery.send(payload, { messageId, deliver: async () => ({ ok: false, status: "uncertain" }) });
  view.state.draft.value = "Current unsent typed draft";
  view.state.voice.controller.state.session.pendingTranscript.value = { messageId, text: payload.message };
  view.state.voice.controller.state.session.hasUnsentSpeech.value = true;
  current = "latest";
  await view.state.refresh();
  assert.equal(view.state.product.value.conversationId, "original");
  assert.equal(runtime.delivery.find(messageId).status, "uncertain");
  await view.state.closeText();
  await view.state.refresh({ allowRetarget: true });
  assert.equal(view.state.product.value.conversationId, "latest");
  assert.equal(view.state.draft.value, "Current unsent typed draft");
  const previousKey = `vibe64:colleague-composer:v1:${JSON.stringify(["person-a", "original"])}`;
  const saved = JSON.parse(records.get(previousKey));
  assert.equal(saved.messages[0].id, messageId);
  assert.equal(saved.messages[0].status, "uncertain");
  assert.deepEqual(saved.messages[0].payload, payload);
  const currentKey = `vibe64:colleague-composer:v1:${JSON.stringify(["person-a", "latest"])}`;
  assert.deepEqual(JSON.parse(records.get(currentKey)).messages, [], "old uncertainty never moves into the new delivery owner");
  assert.equal(nonFocusPosts(view.requests).length, 0);
});

test("Colleague reload restores the original uncertain tab record without resend and isolates it from another actor", async t => {
  const messageId = crypto.randomUUID();
  const payload = { message: "Retain original words", request: { text: "Retain original words", data: { clientId: "saved-client", focus: { projectSlug: "saved-project" } }, steer: true } };
  const key = `vibe64:colleague-composer:v1:${JSON.stringify(["person-a", "original"])}`;
  const records = new Map([[key, JSON.stringify({ draft: "Person A's typed draft", attachments: [], messages: [{ id: messageId,
    text: payload.message, status: "uncertain", payload, createdAtMs: 1 }] })]]);
  const storage = { getItem: id => records.get(id) ?? null, setItem: (id, value) => records.set(id, value), removeItem: id => records.delete(id) };
  const viewer = vue.ref({ actorKey: "person-a" });
  const view = mount(t, async () => ({ ok: true, conversationId: "original", messages: [], status: "ready" }),
    vue.reactive({ name: "Colleague" }), viewer, storage);
  await flush();
  assert.equal(view.state.draft.value, "Person A's typed draft");
  const restored = view.state.conversation.runtime.value.delivery.find(messageId);
  assert.equal(restored.id, messageId);
  assert.equal(restored.status, "uncertain");
  assert.deepEqual(restored.payload, payload);
  assert.equal(view.state.adapter.value.composer.canSend, true);
  assert.equal(nonFocusPosts(view.requests).length, 0, "restoration is not resend");
  // No turn runs, so Send stays offered for the same words (JSKIT 0.2.230, 20 Dec 2026: a grey Send left a person
  // stuck); pressing it asks for their receipt first and, with none, never sends them again.
  view.state.draft.value = payload.message;
  assert.equal(view.state.adapter.value.composer.canSend, true);
  await view.state.submit();
  await flush();
  assert.deepEqual(nonFocusPosts(view.requests).map(({ url }) => url.replace(/^.*(?=\/deliveries\/)/u, "")),
    [`/deliveries/${messageId}/inspect`], "The uncertain words cannot be resent");
  assert.equal(view.state.conversation.runtime.value.delivery.find(messageId).status, "uncertain");
  view.state.draft.value = "Person A's typed draft";
  view.requests.length = 0;
  viewer.value = { actorKey: "person-b" };
  await flush();
  assert.equal(view.state.draft.value, "");
  assert.equal(view.state.conversation.runtime.value.delivery.find(messageId), null);
  assert.deepEqual(JSON.parse(records.get(key)).messages[0].payload, payload);
  viewer.value = { actorKey: "person-a" };
  await flush();
  assert.equal(view.state.draft.value, "Person A's typed draft");
  assert.equal(view.state.conversation.runtime.value.delivery.find(messageId).status, "uncertain");
  assert.equal(nonFocusPosts(view.requests).length, 0);
});


// Learning v2 (C4): the shared navigate wrapper runs guide commands in both hosts.
test("Colleague guide commands point without navigating and show me through the host navigator, reporting only what was drawn", async t => {
  const acks = [];
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/navigation/ack")) { acks.push(options.body); return { ok: true }; }
    return { conversationId: "conversation", messages: [], status: "ready", assistantSelection: {} };
  });
  await flush();
  const navigated = [];
  view.state.props.navigate = async command => { navigated.push(command); return { projectSlug: "alpha", sessionId: "session-1", pane: "database" }; };
  const pointed = trainingGuideCommand(trainingGuideRequest({ target: "database-erd", caption: "Find the ERD" }), { id: "guide-point" });
  await view.state.handleNavigation(pointed);
  assert.deepEqual(navigated, [], "point-only changes no view");
  assert.deepEqual(acks.at(-1), { commandId: "guide-point", clientId: acks.at(-1).clientId, ok: true,
    guide: { shown: false, reason: "overlay-unavailable" } }, "no mounted overlay means nothing was drawn");
  const shown = trainingGuideCommand(trainingGuideRequest({ target: "database-erd", navigate: true }),
    { id: "guide-show", projectSlug: "alpha", sessionId: "session-1" });
  await view.state.handleNavigation(shown);
  const { guide: _guide, ...navigation } = shown;
  assert.deepEqual(navigated, [navigation], "show me runs the ordinary host navigation without the guide");
  assert.equal(acks.at(-1).commandId, "guide-show");
  assert.deepEqual(acks.at(-1).focus, { projectSlug: "alpha", sessionId: "session-1", pane: "database" });
  assert.deepEqual(acks.at(-1).guide, { shown: false, reason: "overlay-unavailable" });
});

test("Colleague opening an app place minimises Learning, and a phone minimises its own dialog for guides and Learning", async t => {
  const acks = [];
  const calls = [];
  const learning = vue.reactive({ coursesOpen: true, surface: "courses",
    mode: { on: true, currentAttemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, stepId: "open-preview", lesson: null, results: [],
    colleagueRequest: { value: null }, consumeColleagueRequest: () => null,
    show(input) { calls.push(["show", input]); this.coursesOpen = true; },
    minimise(by = "") { calls.push(["minimise", by]); this.coursesOpen = false; } });
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/navigation/ack")) { acks.push(options.body); return { ok: true }; }
    return { conversationId: "conversation", messages: [], status: "ready", assistantSelection: {} };
  }, undefined, null, null, null, { learning });
  await flush();
  view.state.props.navigate = async command => ({ projectSlug: command.projectSlug || "", learningOpen: learning.coursesOpen });
  await view.state.handleNavigation({ id: "open-preview", status: "pending", projectSlug: "alpha", sessionId: "", pane: "preview" });
  assert.deepEqual(calls, [["minimise", ""]], "the app place becomes visible; Courses keeps its state, not as the learner's close");
  assert.equal(acks.at(-1).focus.learningOpen, false);
  calls.length = 0;
  learning.coursesOpen = true;
  await view.state.handleNavigation({ id: "open-learning", status: "pending", learning: { open: true } });
  assert.deepEqual(calls, [], "a Learning command is the host navigator's own selection");

  view.state.xs.value = true;
  view.state.open.value = true;
  await flush();
  assert.equal(view.state.shown.value, true);
  await view.state.handleNavigation({ id: "phone-guide", status: "pending",
    guide: trainingGuideCommand(trainingGuideRequest({ target: "preview" }), { id: "unused" }).guide });
  assert.equal(view.state.shown.value, false, "the phone dialog minimises so the ring is visible");
  view.state.open.value = true;
  await flush();
  await view.state.handleNavigation({ id: "phone-learning", status: "pending", learning: { open: true } });
  assert.equal(view.state.shown.value, false, "the phone dialog minimises so Learning is visible");
  view.state.open.value = true;
  await flush();
  await view.state.handleNavigation({ id: "phone-plain", status: "pending", projectSlug: "alpha", pane: "settings", sessionId: "" });
  assert.equal(view.state.shown.value, true, "ordinary navigation keeps the original phone behaviour");
});

test("the header's current-step button follows the shared Learning controller and shows that exact step in the Lesson pane", async t => {
  const calls = [];
  const controller = vue.reactive({ coursesOpen: false, surface: "courses", mode: { on: true, currentAttemptId: "" }, stepId: "",
    lesson: { title: "Your first change", steps: [{ id: "read", title: "Read the greeting" }, { id: "change", title: "Change the greeting" }] },
    results: [], colleagueRequest: { value: null }, consumeColleagueRequest: () => null,
    show() { throw new Error("the step button never opens Courses"); }, openLesson(input) { calls.push(input); }, minimise() {} });
  const view = mount(t, async () => ({ conversationId: "conversation", messages: [], status: "ready", assistantSelection: {} }),
    undefined, null, null, null, { learning: controller });
  await flush();
  assert.equal(view.state.learningStep.value, null, "no attempt, no step button");
  const attemptId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  controller.mode = { on: false, currentAttemptId: attemptId };
  controller.stepId = "change";
  await flush();
  assert.equal(view.state.learningStep.value, null, "Develop's Colleague shows no lesson step, even with a lesson in progress");
  controller.mode = { on: true, currentAttemptId: attemptId };
  await flush();
  assert.deepEqual(view.state.learningStep.value, { attemptId, stepId: "change",
    lessonTitle: "Your first change", title: "Change the greeting", position: 2, total: 2, passed: false });
  controller.results = [{ stepId: "change", outcome: "not-yet-passed" }, { stepId: "read", outcome: "passed" }];
  await flush();
  assert.equal(view.state.learningStep.value.passed, false, "only this step's own pass counts");
  controller.results = [...controller.results, { stepId: "change", outcome: "passed" }];
  await flush();
  assert.equal(view.state.learningStep.value.passed, true);
  view.state.open.value = true;
  view.state.showLearningStep();
  await flush();
  assert.deepEqual(calls, [{ attemptId, stepId: "change" }]);
  assert.equal(view.state.shown.value, true, "on a desktop Colleague stays beside the Lesson pane");
  // On a phone the full-screen dialog would cover the Lesson pane: it minimises first.
  view.state.xs.value = true;
  await flush();
  assert.equal(view.state.shown.value, true);
  view.state.showLearningStep();
  await flush();
  assert.equal(view.state.shown.value, false, "the phone dialog minimises so the lesson is visible");
  assert.deepEqual(calls.at(-1), { attemptId, stepId: "change" });
  assert.equal(calls.length, 2);
  view.state.xs.value = false;
  controller.stepId = "missing";
  await flush();
  assert.equal(view.state.learningStep.value, null, "an unknown step shows no step button");
  controller.stepId = "change";
  await flush();
  controller.lesson = { ...controller.lesson, attempt: { ended: { reason: "restart" } } };
  await flush();
  assert.equal(view.state.learningStep.value, null, "an ended lesson shows no step button");
  // Drawer and eager phone dialog both stay mounted: only the one in use carries the button.
  const template = descriptor.template.content;
  assert.match(template, /<v-btn v-if="learningStep && !xs" v-bind="stepButton"/u);
  assert.match(template, /<template v-if="learningStep && xs" #header-actions>/u);
  assert.equal(template.match(/v-bind="stepButton"/gu).length, 2);
});

test("previous-conversation list offers explicit fresh recovery after a terminal provider failure without uncertain delivery", async t => {
  let current = "failed-conversation";
  const view = mount(t, async (url, options) => {
    if (url.includes("/history?")) return { ok: true, conversations: [], hasMore: false };
    if (url.endsWith("/conversations/fresh")) {
      current = "fresh-conversation";
      return { ok: true, conversationId: current,
        fresh: { operationId: options.body.operationId, previousConversationId: "failed-conversation", conversationId: current } };
    }
    const state = { conversationId: current, messages: [], status: "ready",
      error: current === "failed-conversation" ? "The provider refused compaction." : "" };
    return url.startsWith("/api/assistant/") ? conversationSnapshot(state) : { ok: true, ...state };
  });
  await flush();
  view.state.draft.value = "Keep my next request unsent.";
  const runtime = view.state.conversation.runtime.value;
  assert.equal(runtime.delivery.state.messages.some(message => message.status === "uncertain"), false);
  await view.state.loadHistory();
  assert.equal(view.state.historyOpen.value, true);
  assert.deepEqual(view.state.historyConversations.value, []);
  const list = descriptor.template.content.split('<ConversationDialog :model-value="historyOpen"')[1]
    .split('<template v-if="!historyId">')[1].split('<template v-else>')[0];
  assert.match(list, /:disabled="freshBusy \|\| Boolean\(freshBlocked\)" @click="showFreshConfirmation">Start fresh/);
  assert.ok(list.includes('<p v-if="freshBlocked" role="status">{{ freshBlocked }}</p>'));
  runtime.snapshot.value = { ...runtime.snapshot.value, status: "working" };
  assert.match(view.state.freshBlocked.value, /Wait for the current request/);
  view.state.showFreshConfirmation();
  assert.equal(view.state.historyOpen.value, false, "the existing close owner retires the history dialog before confirmation");
  assert.equal(view.state.freshConfirm.value, true);
  assert.equal(await view.state.startFresh(), false, "existing busy admission blocks even a direct confirmation attempt");
  assert.equal(nonFocusPosts(view.requests).length, 0);
  runtime.snapshot.value = { ...runtime.snapshot.value, status: "ready" };
  view.state.closeFreshConfirmation();
  await view.state.loadHistory();
  view.state.showFreshConfirmation();
  assert.equal(view.state.historyOpen.value, false);
  assert.equal(view.state.freshConfirm.value, true);
  assert.equal(nonFocusPosts(view.requests).length, 0, "opening confirmation never executes fresh or resends messages");
  assert.equal(view.state.conversation.runtime.value, runtime);
  assert.equal(view.state.draft.value, "Keep my next request unsent.");
  assert.equal(await view.state.startFresh(), true);
  const posts = nonFocusPosts(view.requests);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/vibe64/colleague/conversations/fresh");
  assert.equal(posts[0].options.body.expectedConversationId, "failed-conversation");
  assert.deepEqual(posts[0].options.body.unconfirmedMessages, []);
  assert.equal(view.state.product.value.conversationId, "fresh-conversation");
  assert.equal(view.state.draft.value, "Keep my next request unsent.");
  assert.equal(view.state.voice.controller.state.binding.conversationId, "fresh-conversation");
  assert.equal(view.state.voiceSession.value, view.state.voice.controller.state.session, "fresh recovery restores the original controls");
  assert.equal(view.state.voiceSession.value.voice.listening.value, false, "restoring controls does not start recording");
});

test("an uncertain delivery of your own message offers Start fresh on that message", async t => {
  const view = mount(t, async url => url.startsWith("/api/assistant/")
    ? conversationSnapshot({ conversationId: "original" }) : { ok: true, conversationId: "original", messages: [], status: "ready" });
  await flush();
  // The shared transcript shows a delivery that belongs to a user message on that
  // message, not as a system message, so Colleague's Start fresh follows it there.
  const slot = descriptor.template.content.split('<template #user-message-actions="{ turn }">')[1].split("</template>")[0];
  const [, condition] = slot.match(/<v-btn v-if="([^"]+)"[^>]*@click="showFreshConfirmation">Start fresh<\/v-btn>/u);
  const offersFresh = new Function("turn", `return Boolean(${condition});`);
  const runtime = view.state.conversation.runtime.value;
  await runtime.delivery.send({ message: "Unknown A", request: { text: "Unknown A", data: { clientId: "client-a" } } },
    { messageId: "unknown-a", deliver: async () => ({ ok: false, status: "uncertain" }) });
  await flush();
  const uncertain = view.display.value.turns.find(turn => turn.user?.messageId === "unknown-a");
  assert.equal(uncertain.system.delivery.messageId, "unknown-a");
  assert.equal(offersFresh(uncertain), true);
  assert.equal(offersFresh({ ...uncertain, system: undefined }), false, "a confirmed message offers no Start fresh");
  assert.equal(offersFresh({ ...uncertain, system: { delivery: { messageId: "another" } } }), false, "another message's delivery stays its own");
});

test("fresh recovery binds a new paused original voice session without transport, capture, playback or submission", async t => {
  const { createVoiceConversationController } = await import(new URL("./voiceController.js", import.meta.resolve("@jskit-ai/assistant-voice/client")));
  const { useVoiceConversation } = await import(new URL("./voiceConversation.js", import.meta.resolve("@jskit-ai/assistant-voice/client")));
  const { useVoiceTransport } = await import(new URL("./voiceTransport.js", import.meta.resolve("@jskit-ai/assistant-voice/client")));
  let current = "original";
  const effects = [];
  const preferences = { readAloud: true, voiceId: "kitten_jasper" };
  const controller = createVoiceConversationController({
    connectSpeech: binding => binding.socketUrl,
    createSession(binding, options) {
      return useVoiceConversation(binding, { ...options, createTransport(configuration) {
        const transport = useVoiceTransport(configuration);
        for (const name of ["connect", "startListening", "preparePlayback", "speak"]) {
          const original = transport[name];
          transport[name] = (...args) => { effects.push(name); return original(...args); };
        }
        return transport;
      } });
    }
  });
  t.after(() => controller.dispose());
  const voiceHost = { launcher: vue.ref(null), controller, open(binding) {
    binding.defaults = preferences;
    return controller.open({ conversation: binding });
  } };
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) {
      current = "fresh-paused";
      return { ok: true, conversationId: current,
        fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: current } };
    }
    const state = { conversationId: current, messages: [], status: "ready" };
    return url.startsWith("/api/assistant/") ? conversationSnapshot(state) : { ok: true, ...state };
  }, vue.reactive({ name: "Colleague" }), null, null, voiceHost);
  await flush();
  await view.state.openVoice();
  const old = controller.state.session;
  let closed = 0;
  const close = old.close;
  old.close = async () => { closed += 1; await close(); };
  view.state.draft.value = "Leave this next request unsent.";
  assert.equal(await view.state.startFresh(), true);
  await flush();
  const paused = controller.state.session;
  assert.notEqual(paused, old);
  assert.equal(closed, 1);
  assert.equal(controller.state.binding.conversationId, current);
  assert.equal(controller.state.binding.id, JSON.stringify(["colleague", view.state.actorKey.value]));
  assert.equal(view.state.voiceSession.value, paused, "the original controls receive the new matching session");
  assert.equal(view.state.bodyVisible.value, true);
  assert.equal(paused.live.value, false);
  assert.equal(paused.starting.value, false);
  assert.equal(paused.capturing.value, false);
  assert.equal(paused.voice.captureState.value, "idle");
  assert.equal(paused.voice.listening.value, false);
  assert.equal(paused.voice.speaking.value, false);
  assert.equal(paused.voice.ready.value, false);
  assert.equal(paused.pendingTranscript.value, null);
  assert.equal(paused.readAloud.value, preferences.readAloud);
  assert.equal(paused.voice.selectedVoice.value, preferences.voiceId);
  assert.equal(view.state.draft.value, "Leave this next request unsent.");
  assert.deepEqual(effects, [], "actual original voice lifecycle invokes no connect/capture/playback on paused binding");
  assert.equal(nonFocusPosts(view.requests).length, 1, "only the original fresh operation was submitted");
  assert.match(descriptor.template.content, /v-if="voiceSession"[^>]*:session="voiceSession"/);
  assert.ok(descriptor.template.content.includes('<VoiceConversationSettings :voice="voiceSession.voice"'));
});

test("fresh paused controls preserve competing root targets, busy activation and pending target switches", async t => {
  for (const obstacle of ["session", "binding", "busy", "nextTarget"]) {
    await t.test(obstacle, async t => {
      let current = "original";
      const view = mount(t, async (url, options) => {
        if (url.endsWith("/conversations/fresh")) {
          current = "fresh";
          return { ok: true, conversationId: current,
            fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: current } };
        }
        return { ok: true, conversationId: current, messages: [], status: "ready" };
      });
      await flush();
      const state = view.state.voice.controller.state;
      const retained = { id: "unrelated-main" };
      state[obstacle] = obstacle === "busy" ? true : retained;
      let opened = 0, ended = 0;
      view.state.voice.open = async () => { opened += 1; return true; };
      view.state.voice.controller.end = async () => { ended += 1; };
      view.state.draft.value = "Keep this personal draft.";
      const blocked = obstacle === "busy" || obstacle === "nextTarget";
      assert.equal(await view.state.startFresh(), !blocked);
      assert.equal(state[obstacle], obstacle === "busy" ? true : retained);
      assert.equal(opened, 0);
      assert.equal(ended, 0);
      assert.equal(view.state.open.value, !blocked);
      assert.equal(view.state.draft.value, "Keep this personal draft.");
      assert.equal(view.state.freshOperation.value, null);
      if (blocked) {
        assert.equal(view.requests.filter(value => value.url.endsWith("/conversations/fresh")).length, 0);
        assert.match(view.state.freshError.value, /pending voice switch/);
      }
    });
  }
});

test("late paused presentation failure leaves fresh archive committed and text recovery usable without another archive", async t => {
  let current = "original";
  const view = mount(t, async (url, options) => {
    if (url.endsWith("/conversations/fresh")) {
      current = "fresh";
      return { ok: true, conversationId: current,
        fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: current } };
    }
    return { ok: true, conversationId: current, messages: [], status: "ready" };
  });
  await flush();
  const open = view.state.voice.open;
  view.state.voice.open = async () => { throw new Error("The voice presentation failed."); };
  view.state.draft.value = "Keep my draft.";
  assert.equal(await view.state.startFresh(), true);
  assert.equal(view.state.product.value.conversationId, "fresh");
  assert.equal(view.state.freshOperation.value, null);
  assert.equal(view.state.freshError.value, "");
  assert.equal(view.state.freshBusy.value, false);
  assert.equal(view.state.open.value, true);
  assert.equal(view.state.draft.value, "Keep my draft.");
  assert.equal(view.notices.length, 1);
  assert.match(view.notices[0].message, /fresh conversation is ready.*voice controls could not open/i);
  view.state.voice.open = open;
  await view.state.openVoice();
  assert.equal(view.state.voiceSession.value, view.state.voice.controller.state.session);
  assert.equal(view.requests.filter(value => value.url.endsWith("/conversations/fresh")).length, 1);
});

for (const changedScope of ["actor", "pointer"]) {
  test(`paused fresh activation cannot hide another ${changedScope} scope after its open settles`, async t => {
    let current = "original";
    const viewer = vue.ref({ actorKey: "person-a" });
    const view = mount(t, async (url, options) => {
      if (url.endsWith("/conversations/fresh")) {
        current = "fresh";
        return { ok: true, conversationId: current,
          fresh: { operationId: options.body.operationId, previousConversationId: "original", conversationId: current } };
      }
      return { ok: true, conversationId: current, messages: [], status: "ready" };
    }, vue.reactive({ name: "Colleague" }), viewer);
    await flush();
    let finishOpen;
    view.state.voice.open = () => new Promise(resolve => { finishOpen = resolve; });
    const pending = view.state.startFresh();
    await flush();
    assert.equal(view.state.product.value.conversationId, "fresh");
    assert.equal(view.state.freshOperation.value, null, "archive success is committed before voice presentation starts");
    if (changedScope === "actor") viewer.value = { actorKey: "person-b" };
    current = "other";
    view.state.product.value = { conversationId: current, status: "ready", messages: [] };
    await flush();
    view.state.open.value = true;
    view.state.draft.value = "New scope's own draft.";
    finishOpen(false);
    assert.equal(await pending, false);
    assert.equal(view.state.open.value, true, "obsolete openVoice must not close the new scope's text view");
    assert.equal(view.state.draft.value, "New scope's own draft.");
    assert.equal(view.state.freshOperation.value, null);
    assert.equal(view.notices.length, 0);
  });
}


test("archived Colleague pagination completes each shared request before render and releases failed requests", async t => {
  let page = 0;
  let rejectPage = false;
  const view = mount(t, async url => {
    if (url.includes("/history/page")) {
      if (rejectPage) throw new Error("History unavailable");
      page += 1;
      return { ok: true, id: "archived", readOnly: true,
        conversationLog: [{ turnId: `saved-${page}`, user: { role: "user", messageId: `saved-${page}`, text: `Saved page ${page}` },
          messages: [{ role: "user", messageId: `saved-${page}`, text: `Saved page ${page}` }] }],
        pagination: { hasMoreBefore: true, nextBeforeTurnId: `cursor-${page}` } };
    }
    if (url.includes("/history?")) return { ok: true, conversations: [], nextOffset: 0, hasMore: false };
    return { ok: true, conversationId: "current", messages: [], status: "ready" };
  });
  await flush();
  await view.state.loadHistory();
  await view.state.readHistoryPage("archived");
  const order = [];
  const stop = vue.watch(view.state.historyPages, () => order.push("render"), { flush: "post" });
  t.after(stop);
  for (const expected of [2, 3]) {
    order.length = 0;
    const completed = [];
    await view.state.readHistoryPage("archived", { more: true, complete: result => {
      completed.push(result);
      order.push("complete");
      assert.equal(view.state.historyPages.value.length, expected);
      assert.equal(view.state.historyLoading.value, false);
    } });
    await vue.nextTick();
    assert.deepEqual(completed, [{ changed: true }]);
    assert.deepEqual(order, ["complete", "render"], "freeze the shared anchor before the reactive page renders");
  }
  const completed = [];
  rejectPage = true;
  await view.state.readHistoryPage("archived", { more: true, complete: result => completed.push(result) });
  assert.deepEqual(completed, [{ changed: false }]);
  assert.equal(view.state.historyError.value, "History unavailable");
  assert.equal(view.state.historyPages.value.length, 3);
  assert.equal(nonFocusPosts(view.requests).length, 0);
});


for (const invalidation of ["closed view", "changed actor"]) {
  test(`archived Colleague pagination releases busy and late requests after ${invalidation}`, async t => {
    const viewer = vue.ref({ actorKey: "person-a" });
    let finish;
    const view = mount(t, async url => {
      if (url.includes("/history/page")) return new Promise(resolve => { finish = resolve; });
      if (url.includes("/history?")) return { ok: true, conversations: [], nextOffset: 0, hasMore: false };
      return { ok: true, conversationId: viewer.value.actorKey, messages: [], status: "ready" };
    }, vue.reactive({ name: "Colleague" }), viewer);
    await flush();
    await view.state.loadHistory();
    const completed = [];
    const held = view.state.readHistoryPage("archived", { more: true, complete: result => completed.push(result) });
    await flush();
    const busy = [];
    await view.state.readHistoryPage("archived", { more: true, complete: result => busy.push(result) });
    assert.deepEqual(busy, [{ changed: false }]);
    assert.equal(view.requests.filter(request => request.url.includes("/history/page")).length, 1);
    if (invalidation === "closed view") view.state.closeHistory();
    else viewer.value = { actorKey: "person-b" };
    await flush();
    finish({ ok: true, id: "archived", readOnly: true,
      conversationLog: [{ turnId: "old", messages: [{ role: "user", messageId: "old", text: "Private old words" }] }],
      pagination: { hasMoreBefore: false, nextBeforeTurnId: "" } });
    await held;
    assert.deepEqual(completed, [{ changed: false }]);
    assert.deepEqual(view.state.historyPages.value, []);
    assert.equal(nonFocusPosts(view.requests).length, 0);
  });
}

test("watch details preserve the conversation and use existing resume/cancel admission", async t => {
  const viewer = vue.ref({ actorKey: "person-a" });
  let watches = [{ watchId: "paused-watch", status: "paused", question: "Tell me when it replies" }];
  const assignments = [{ assignmentId: "assignment", status: "waiting", summary: "Finish the change" }];
  const view = mount(t, async url => {
    if (url.endsWith("/watches/resume")) watches = [{ ...watches[0], status: "active" }];
    if (url.endsWith("/watches/cancel")) watches = [];
    return { ok: true, conversationId: viewer.value.actorKey, messages: [], status: "ready",
      watches: viewer.value.actorKey === "person-a" ? watches : [],
      assignments: viewer.value.actorKey === "person-a" ? assignments : [] };
  }, vue.reactive({ name: "Colleague" }), viewer);
  await flush();
  const original = view.state.conversation.runtime.value;
  view.state.draft.value = "Keep this draft";
  view.state.watchDetails.value = true;
  await view.state.changeWatch(view.state.watches.value[0], "resume");
  assert.equal(view.state.watches.value[0].status, "active");
  await view.state.changeWatch(view.state.watches.value[0], "cancel");
  assert.equal(view.state.watches.value.length, 0);
  assert.equal(view.state.assignments.value.length, 1);
  assert.equal(view.state.watchDetails.value, true);
  assert.equal(view.state.conversation.runtime.value, original);
  assert.equal(view.state.draft.value, "Keep this draft");
  assert.deepEqual(view.requests.filter(({ url, options }) => options.method === "POST" && url.includes("/watches/"))
    .map(({ url, options }) => [url, options.body]), [
    ["/api/vibe64/colleague/watches/resume", { watchId: "paused-watch" }],
    ["/api/vibe64/colleague/watches/cancel", { watchId: "paused-watch" }]
  ]);
  assert.equal(view.subscriptions.size, 1);
  viewer.value = { actorKey: "person-b" };
  await flush();
  assert.equal(view.state.watchDetails.value, false);
  assert.equal(view.state.watches.value.length, 0);
  assert.equal(view.state.assignments.value.length, 0);
});


test("Colleague application completion refreshes its canonical ready state after an earlier native settlement", async t => {
  const response = { conversationId: "conversation", status: "working", capabilities: { steering: false },
    messages: [{ id: "question", role: "user", text: "Remember this reply." }] };
  const view = mount(t, async () => structuredClone(response));
  await flush();
  const runtime = view.state.conversation.runtime.value;
  const subscriptions = [...view.subscriptions.keys()];
  view.state.draft.value = "Keep my next request unsent.";
  view.publish({ type: "settled", turnId: "question", status: "complete" });
  await flush();
  assert.equal(runtime.snapshot.value.status, "working", "The native settlement precedes product worker completion");
  assert.equal(view.state.working.value, true);
  const readsBefore = view.requests.filter(({ url, options }) =>
    url === "/api/assistant/app/conversations/conversation" && options.method === "GET").length;
  response.status = "ready";
  response.messages.push({ id: "final", role: "assistant", text: "The exact completed reply." });
  view.setConversation(response);
  view.publish({ type: "application", interimReply: null });
  await flush();
  assert.equal(runtime.snapshot.value.status, "ready");
  assert.equal(view.state.working.value, false, "Model and Stop controls use the same canonical ready state");
  assert.equal(view.state.conversation.runtime.value, runtime);
  assert.deepEqual([...view.subscriptions.keys()], subscriptions, "Completion retains the original subscription");
  assert.equal(view.state.draft.value, "Keep my next request unsent.");
  assert.deepEqual(runtime.turns.value.flatMap(turn => turn.messages || []).filter(message => message.role === "assistant")
    .map(message => message.text), ["The exact completed reply."]);
  assert.equal(view.requests.filter(({ url, options }) =>
    url === "/api/assistant/app/conversations/conversation" && options.method === "GET").length, readsBefore + 1,
  "The existing application invalidation triggers one canonical read");
  assert.equal(nonFocusPosts(view.requests).length, 0, "Completion never resends or starts work");
});


test("window focus and clicks never refresh Colleague while explicit refresh still works", async t => {
  const requests = [];
  const view = mount(t, async (url) => {
    requests.push(url);
    return { messages: [], status: "ready", error: "" };
  });
  await flush();
  const before = requests.length;
  for (let i = 0; i < 10; i++) {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("click"));
  }
  await flush();
  assert.equal(requests.length, before);
  await view.state.refresh();
  assert.ok(requests.length > before);
});


// The local host and its shared navigation composable, compiled from source once for the file; each mount loads them.
const hostKeys = await import("../../src/lib/vibe64AssistantHost.js");
const hostFilename = new URL("../../src/components/Vibe64LocalColleagueHost.vue", import.meta.url);
const { descriptor: hostDescriptor } = parse(await readFile(hostFilename, "utf8"), { filename: String(hostFilename) });
const { code: hostCode } = await transform(compileScript(hostDescriptor, { id: "local-colleague-host", inlineTemplate: true }).content, { format: "cjs" });
const navigationCode = (await transform(await readFile(new URL("../../src/composables/useVibe64ColleagueNavigation.js", import.meta.url), "utf8"), { format: "cjs" })).code;

async function mountLocalColleagueHost(t, { route, push = async target => { Object.assign(route, typeof target === "string" ? { path: target } : target); },
  projectSlugFromRoute = () => "demo", provide = () => {} } = {}) {
  let received = null;
  const imports = {
    vue, "vue-router": { useRoute: () => route, useRouter: () => ({ push, replace: push }),
      isNavigationFailure: () => false, NavigationFailureType: { duplicated: 16 } },
    "@local/vibe64-voice/client": { Vibe64ColleagueAvatar: {} },
    "@/composables/useVibe64LocalAvatarPreferences.js": { useVibe64LocalAvatarPreferences: () => ({ avatars: vue.ref({ colleague: "merc", coding: "yu" }) }) },
    "@local/vibe64-colleague/shared/learning-focus": learningFocus,
    "@local/vibe64-colleague/shared/navigation-panes": navigationPanes,
    "@local/vibe64-pages/shared": pagesShared,
    "@local/vibe64-colleague/client": { Vibe64Colleague: { props: ["focus", "navigate", "request"],
      setup(props) { received = props; return () => null; } } },
    "@jskit-ai/http-web/client/lib/httpClient": { getHttpWebClient: () => ({ request: async () => ({}) }) },
    "@/lib/vibe64ProjectScope.js": { projectAppPath: (slug, suffix = "") => `/app/project/${slug}${suffix}`, projectSlugFromRoute },
    "@/lib/studioUrls.js": { resolveStudioRequestUrl: value => value, requestStudio: async () => ({}) },
    "@/lib/vibe64AssistantHost.js": hostKeys
  };
  const load = (source) => {
    const module = { exports: {} };
    new Function("require", "module", "exports", source)(name => {
      assert.ok(Object.hasOwn(imports, name), name); return imports[name];
    }, module, module.exports);
    return module.exports;
  };
  imports["@/composables/useVibe64ColleagueNavigation.js"] = load(navigationCode);
  const component = load(hostCode).default;
  const renderer = vue.createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const navigation = vue.shallowRef(null);
  const host = renderer.createApp(component);
  for (const key of Object.values(hostKeys)) host.provide(key, vue.ref(null));
  host.provide(hostKeys.VIBE64_BROWSER_NAVIGATION_KEY, navigation);
  host.provide(hostKeys.VIBE64_ASSISTANT_VIEWER_KEY, { actorKey: "local" });
  provide(host, hostKeys);
  let mounted = true;
  const unmount = () => { if (mounted) { mounted = false; host.unmount(); } };
  host.mount({}); t.after(unmount);
  await flush();
  return { navigation, received: () => received, unmount };
}

test("the local Colleague host hands Colleague its own browser navigator", async t => {
  const route = vue.reactive({ path: "/app/project/demo", query: {} });
  const pushed = [];
  const { navigation, received } = await mountLocalColleagueHost(t, { route,
    push: async target => { pushed.push(target); Object.assign(route, typeof target === "string" ? { path: target } : target); } });
  assert.equal(typeof received()?.navigate, "function", "Colleague must receive a callable navigator");
  assert.equal(received().navigate, navigation.value);
  const focus = await received().navigate({ route: "/app/manage/accounts" });
  assert.deepEqual(pushed, ["/app/manage/accounts"], "the router was pushed to the studio place");
  assert.equal(focus.route, "/app/manage/accounts", "and the focus it returns reports that place");
});

test("the local Colleague host never carries this project's session to another project, and a newer navigation supersedes an older one", async t => {
  const route = vue.reactive({ path: "/app/project/demo", query: { session: "demo-session", chat: "main" } });
  const pushed = [];
  const { navigation } = await mountLocalColleagueHost(t, { route,
    push: async target => { pushed.push(target); Object.assign(route, typeof target === "string" ? { path: target } : target); },
    projectSlugFromRoute: value => /^\/app\/project\/([^/]+)/u.exec(value.path)?.[1] || "" });
  const opening = navigation.value({ id: "other", status: "pending", projectSlug: "other" }).catch(error => error);
  await flush();
  assert.deepEqual(pushed.at(-1), { path: "/app/project/other", query: {} });
  await navigation.value({ route: "/app/manage/accounts" });
  assert.match((await opening).message, /changed before it opened/u);
});

test("the local Colleague host opens a session's Main chat itself, without carrying the conversation in the URL", async t => {
  const route = vue.reactive({ path: "/app/project/demo", query: {} });
  const opened = [];
  const view = vue.ref(null);
  const layout = vue.reactive({ ready: true, projectSlug: "demo", projectVisible: true, chatVisible: false, lessonVisible: false,
    showChat() { this.chatVisible = true; this.projectVisible = false; }, showProject() { this.projectVisible = true; this.chatVisible = false; } });
  const pushed = [];
  const { navigation } = await mountLocalColleagueHost(t, { route,
    push: async target => { pushed.push(target); Object.assign(route, target); },
    provide(host, keys) {
      host.provide(keys.VIBE64_COLLEAGUE_VIEW_KEY, view);
      host.provide(keys.VIBE64_COLLEAGUE_LAYOUT_KEY, vue.ref(layout));
    } });
  const pending = navigation.value({ projectSlug: "demo", sessionId: "s1" });
  await flush();
  assert.deepEqual(pushed.at(-1), { path: "/app/project/demo", query: { session: "s1" } });
  view.value = vue.reactive({ projectSlug: "demo", sessionId: "s1", ready: true, conversationId: "",
    temporarySelected: true, async openConversation(id) { opened.push(id); this.temporarySelected = false; } });
  const focus = await pending;
  assert.deepEqual(opened, [""]);
  assert.equal(focus.pane, "chat");
  assert.equal(focus.sessionId, "s1");
});

test("the local Colleague host opens every project view that navigation.open offers, and unmounting it releases the last one at once", async t => {
  const offered = createColleagueActions({ colleague: {}, usage: createColleagueUsageKnowledge(), navigationPanes: navigationPanes.NO_HOST_PANES }).find(({ id }) => id === "vibe64.colleague.navigation.open").input.schema.structure.pane.enum;
  assert.deepEqual(offered, [...navigationPanes.VIBE64_COLLEAGUE_PANES]);
  const route = vue.reactive({ path: "/app/project/demo", query: {} });
  const pushed = [];
  const { navigation, unmount } = await mountLocalColleagueHost(t, { route, push: async target => { pushed.push(target); } });
  const openings = [];
  for (const pane of offered) {
    const sessionId = navigationPanes.VIBE64_COLLEAGUE_SESSION_PANES.includes(pane) ? { sessionId: "s1" } : {};
    openings.push(navigation.value({ projectSlug: "demo", pane, ...sessionId }).catch(error => error));
    await flush();
    assert.equal(pushed.at(-1)?.path, pane === "preview" ? "/app/project/demo" : `/app/project/demo/dashboard/${pane}`, pane);
  }
  // The views never show (push moves no route), so each opening waits until a newer one supersedes it; the last
  // one has none, and the host's unmount must release it, its watcher and its 15 s limit, without waiting.
  unmount();
  const stillWaiting = Symbol("still waiting");
  const results = await Promise.race([Promise.all(openings), flush().then(() => stillWaiting)]);
  assert.notEqual(results, stillWaiting, "unmounting the host must end its pending navigation at once");
  for (const result of results) assert.match(result.message, /changed before it opened/u);
});

test("the local Colleague host refuses views it has no page for, and invalid combinations before routing", async t => {
  const route = vue.reactive({ path: "/app/project/demo", query: {} });
  const pushed = [];
  const { navigation } = await mountLocalColleagueHost(t, { route, push: async target => { pushed.push(target); } });
  await assert.rejects(navigation.value({ projectSlug: "demo", pane: "made-up-view" }), /This project view is unavailable/u);
  await assert.rejects(navigation.value({ projectSlug: "demo", pane: "database", databaseView: "data", databaseTable: "public.users" }),
    /exact session and Database Data view/u);
  await assert.rejects(navigation.value({ projectSlug: "demo", pane: "integrations", integrationEnvironment: "development" }),
    /development session or the staging environment/u);
  await assert.rejects(navigation.value({ projectSlug: "demo", sessionId: "s1", pane: "files", planView: "current" }),
    /plan viewer requires/u);
  assert.deepEqual(pushed, []);
});

test("the local Colleague host reports the shared Learning state, opens Courses and shows its exact lesson step in the Lesson pane", async t => {
  const route = vue.reactive({ path: "/app/project/demo", query: {} });
  const attemptId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const layout = vue.ref({ ready: true, projectSlug: "demo", projectVisible: true, lessonVisible: false, showProject() {} });
  const controller = vue.reactive({ coursesOpen: false, surface: "courses", mode: { on: true, currentAttemptId: attemptId }, stepId: "one",
    async show() { await Promise.resolve(); this.coursesOpen = true; },
    async openLesson({ stepId } = {}) {
      await Promise.resolve();
      Object.assign(this, { coursesOpen: false, ...(stepId ? { stepId } : {}) });
      layout.value = { ...layout.value, lessonVisible: true };
    },
    minimise() { this.coursesOpen = false; } });
  const { navigation, received } = await mountLocalColleagueHost(t, { route, provide(host, keys) {
    host.provide(keys.VIBE64_LEARNING_KEY, controller);
    host.provide(keys.VIBE64_COLLEAGUE_LAYOUT_KEY, layout);
  } });
  assert.equal(received().focus.learningOpen, false);
  assert.equal(received().focus.pane, "preview");
  assert.equal(received().focus.learningSurface, undefined, "closed Courses shows no surface");
  assert.equal(received().focus.learningAttemptId, attemptId, "the current step stays known while Courses is closed");
  assert.equal(received().focus.learningStepId, "one");
  const courses = await navigation.value({ id: "courses", status: "pending", learning: { open: true } });
  assert.deepEqual([courses.learningOpen, courses.learningSurface], [true, "courses"]);
  const opened = await navigation.value({ id: "learning", status: "pending", learning: { attemptId, stepId: "two" } });
  assert.deepEqual([opened.learningOpen, opened.pane, opened.learningAttemptId, opened.learningStepId],
    [false, "lesson", attemptId, "two"], "the step shows in the Lesson pane, with Courses closed");
  const minimised = await navigation.value({ id: "minimise", status: "pending", learning: { open: false } });
  assert.equal(minimised.learningOpen, false);
});

test("a test that mounts the Colleague twice puts back the window and client config it found", async t => {
  const found = [globalThis.window, globalThis.__JSKIT_CLIENT_APP_CONFIG__];
  await t.test("two mounts, as a reload does", async mounts => {
    mount(mounts, async () => ({ ok: true, messages: [], status: "ready" }));
    mount(mounts, async () => ({ ok: true, messages: [], status: "ready" }));
    await flush();
  });
  assert.equal(globalThis.window, found[0]);
  assert.equal(globalThis.__JSKIT_CLIENT_APP_CONFIG__, found[1]);
});

// The launcher as its template draws it, from the mounted Colleague's own state: Vuetify's button is a plain button
// carrying its attributes.
const launcherRender = (() => {
  const source = descriptor.template.content.match(/<v-btn\s+ref="launcher"[\s\S]*?<\/v-btn>/u)[0];
  const compiled = compileTemplate({ source, filename: String(filename), id: "colleague-launcher" });
  assert.deepEqual(compiled.errors, []);
  const loaded = { exports: {} };
  new Function("require", "module", "exports", transformSync(compiled.code, { format: "cjs" }).code)(() => vue, loaded, loaded.exports);
  return loaded.exports.render;
})();
function renderLauncher(state) {
  const app = vue.createSSRApp({ setup: () => ({ ...state, name: "Colleague" }), render: launcherRender });
  app.component("VBtn", { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => vue.h("button", attrs, slots.default?.()) });
  app.component("VIcon", { render: () => null });
  return renderToString(app);
}

// A screen reader reads the launcher's name, never what is inside it, so the working dot's own label was never heard.
// The launcher says it in its description, keeping its name (Open Colleague, Minimize Colleague) for the people and
// voice commands that use it by name.
test("Colleague's launcher tells a screen reader it is working, in its description, and keeps its name", async t => {
  const response = { conversationId: "conversation", status: "working", capabilities: { steering: false },
    messages: [{ id: "question", role: "user", text: "Remember this reply." }] };
  const view = mount(t, async () => structuredClone(response));
  await flush();
  assert.equal(view.state.working.value, true);
  const working = await renderLauncher(view.state);
  const button = working.match(/<button[^>]*>/u)[0];
  const describedBy = button.match(/aria-describedby="([^"]+)"/u)?.[1];
  assert.ok(describedBy, button);
  assert.match(working, new RegExp(`id="${describedBy}"[^>]*>(?:<[^>]*>)*Colleague is working<`, "u"));
  assert.doesNotMatch(button.match(/aria-label="([^"]*)"/u)[1], /working/u, "its name stays as it was");
  assert.match(working, /class="vibe64-colleague__working"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*class="vibe64-colleague__working"/u);

  response.status = "ready";
  view.setConversation(response);
  view.publish({ type: "application", interimReply: null });
  await flush();
  assert.equal(view.state.working.value, false);
  const idle = await renderLauncher(view.state);
  assert.doesNotMatch(idle, /aria-describedby|is working/u);
});
