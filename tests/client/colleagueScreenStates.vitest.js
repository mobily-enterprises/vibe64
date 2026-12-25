import { readFileSync } from "node:fs";
import { parse } from "@vue/compiler-sfc";
import { describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";
import { HISTORY_UNCONFIRMED_DELIVERY_NOTE, composerNotice, historyConversationLabel } from "../../packages/vibe64-colleague/src/client/colleagueText.js";
import { watchColleagueLearningRequests } from "../../packages/vibe64-colleague/src/client/colleagueLearningRequests.js";
import { useColleagueLearning } from "../../packages/vibe64-colleague/src/client/useColleagueLearning.js";
import { useColleagueWatchesAndOperations } from "../../packages/vibe64-colleague/src/client/useColleagueWatchesAndOperations.js";

// The states of Colleague's screen that its composables and wording hold: a refused read said in the server's words,
// a history list a person can tell apart, a draft that survives a recovery, one request per watch change, a Teach me
// refusal that keeps its reason, and a step button whose name starts with what it shows.

const colleagueSource = readFileSync(new URL("../../packages/vibe64-colleague/src/client/Vibe64Colleague.vue", import.meta.url), "utf8");
const colleagueTemplate = parse(colleagueSource).descriptor.template.content;

describe("the composer's notice", () => {
  it("shows a refused product read in the server's words, and Reconnecting only for a dropped connection", () => {
    const refusal = "Colleague's saved history is invalid. The file was left unchanged; restore or repair it, then retry.";
    expect(composerNotice({ productError: refusal, connectionError: refusal })).toEqual({ kind: "refused", text: refusal });
    expect(composerNotice({ connectionError: "The realtime socket closed." })).toEqual({ kind: "reconnecting", text: "Reconnecting…" });
    expect(composerNotice({ productError: "Failed to fetch", connectionError: "Failed to fetch" })).toEqual({ kind: "reconnecting", text: "Reconnecting…" });
  });

  it("puts a turn's failure first and says nothing for an error the conversation already shows", () => {
    expect(composerNotice({ turnError: "The turn failed.", productError: "Other." })).toEqual({ kind: "turn", text: "The turn failed." });
    expect(composerNotice({ productError: "Same.", connectionError: "Same.", conversationError: "Same." })).toBeNull();
    expect(composerNotice({})).toBeNull();
  });

  it("is rendered visibly with a retry that reads the product again", () => {
    expect(colleagueTemplate).toContain('data-test="colleague-refusal"');
    expect(colleagueTemplate).toMatch(/<v-btn[^>]*@click="refresh\(\)"[^>]*>Try again<\/v-btn>/u);
  });
});

describe("Previous conversations", () => {
  it("names a conversation by its local date and shows an unconfirmed count only above zero", () => {
    const archivedAt = "2026-12-20T03:14:00.000Z";
    const label = historyConversationLabel({ archivedAt, unconfirmedCount: 0 }, "en-US");
    expect(label).not.toContain("2026-12-20T");
    expect(label).not.toContain("unconfirmed");
    expect(label).toContain("2026");
    expect(historyConversationLabel({ archivedAt, unconfirmedCount: 1 }, "en-US")).toMatch(/ · 1 unconfirmed message$/u);
    expect(historyConversationLabel({ archivedAt, unconfirmedCount: 3 }, "en-US")).toMatch(/ · 3 unconfirmed messages$/u);
    expect(historyConversationLabel({ archivedAt: "not a date", unconfirmedCount: 0 }, "en-US")).toBe("Earlier conversation");
  });

  it("keeps the internal message id out of the delivery note", () => {
    expect(HISTORY_UNCONFIRMED_DELIVERY_NOTE).not.toMatch(/[0-9a-f]{4,}/u);
    expect(colleagueTemplate).not.toContain("historyUnconfirmedDelivery.messageId");
    expect(colleagueTemplate).not.toContain("item.archivedAt");
  });

  it("shows the loading skeleton only for an empty list, and a retry when the first read failed", () => {
    expect(colleagueTemplate).toMatch(/<v-skeleton-loader v-if="historyLoading && !historyId && !historyConversations\.length"/u);
    expect(colleagueTemplate).toMatch(/<v-btn v-if="historyHasMore"[^>]*:loading="historyLoading"/u);
    expect(colleagueTemplate).toMatch(/<v-btn v-if="historyError && !historyId && !historyConversations\.length[^"]*"[^>]*data-test="colleague-history-retry"[^>]*@click="loadHistory\(\)"/u);
  });
});

describe("the composer's touch targets", () => {
  // Material 3 in JSKIT: every button keeps a 48dp touch target around it, so the composer sets no height on one.
  it("are JSKIT's own 48dp targets, with no fixed size, a gap apart on a coarse pointer", () => {
    const style = colleagueSource.slice(colleagueSource.indexOf("<style"));
    const sizedButtons = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
      .filter(([, selectors, body]) => /v-btn/u.test(selectors) && /(^|[\s;])(min-)?height\s*:/u.test(body))
      .map(([found]) => found.trim());
    expect(sizedButtons).toEqual([]);
    expect(colleagueSource).toMatch(/@media \(pointer: coarse\)\s*\{[^}]*\.vibe64-colleague__composer-actions, \.vibe64-colleague__delivery \{ gap: 8px; \}/u);
  });
});

describe("Teach me and I'm stuck", () => {
  async function runRequest(kind, result) {
    const request = ref({ id: "r1" });
    const report = vi.fn();
    const learning = { colleagueRequest: request, consumeColleagueRequest: () => ({ kind, message: "Hello" }) };
    const stop = watchColleagueLearningRequests({ learning, actorKey: () => "a", reveal: async () => true, send: async () => result, report });
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    stop();
    return report.mock.calls[0][0].message;
  }

  it("keeps the server's reason and says what to do next", async () => {
    expect(await runRequest("teach", { ok: false, error: "Colleague is stopping its previous turn. Send again once it has stopped." }))
      .toBe("Colleague is stopping its previous turn. Send again once it has stopped. Open Colleague and ask it to teach this step.");
    expect(await runRequest("stuck", { ok: false, error: "Colleague is busy" })).toBe("Colleague is busy. Open Colleague and tell it where you are stuck.");
  });

  it("keeps the fixed sentence for a local refusal", async () => {
    expect(await runRequest("teach", false)).toBe("Colleague could not receive Teach me. Open Colleague and ask it to teach this step.");
    expect(await runRequest("stuck", false)).toBe("Colleague could not receive I'm stuck. Open Colleague and tell it where you are stuck.");
  });
});

describe("the current-step button", () => {
  it("is named by the text it shows", () => {
    const controller = { mode: { on: true, currentAttemptId: "t1" }, lessonAttemptId: "t1", stepId: "s2", results: [],
      lesson: { title: "Lesson", steps: [{ id: "s1", title: "One" }, { id: "s2", title: "Two" }] } };
    const { stepButton } = useColleagueLearning({ learningController: computed(() => controller), xs: ref(false), shown: computed(() => false),
      toggleConversation: async () => {}, reopenConversation() {}, reportFailure() {} });
    expect(stepButton.value["aria-label"]).toBe("Step 2/2: show the current lesson step, Two");
  });
});

function watchesAndOperations({ draft = ref(""), requestColleague = vi.fn(async () => ({ ok: true })), refresh = vi.fn(async () => {}) } = {}) {
  const reportFailure = vi.fn();
  const parts = useColleagueWatchesAndOperations({ product: ref({}), draft, requestColleague, refresh, reportFailure, navigate: async () => ({}) });
  return { ...parts, draft, requestColleague, refresh, reportFailure };
}

describe("watch and operation controls", () => {
  it("sends one request for a watch pressed twice, and again once the first is done", async () => {
    let release;
    const requestColleague = vi.fn(() => new Promise(resolve => { release = () => resolve({ ok: true }); }));
    const parts = watchesAndOperations({ requestColleague });
    const first = parts.changeWatch({ watchId: "w1" }, "pause");
    const second = parts.changeWatch({ watchId: "w1" }, "pause");
    await second;
    expect(requestColleague).toHaveBeenCalledTimes(1);
    expect(parts.changingWatches.value.has("w1")).toBe(true);
    release();
    await first;
    expect(parts.changingWatches.value.has("w1")).toBe(false);
    expect(parts.reportFailure).not.toHaveBeenCalled();
    const third = parts.changeWatch({ watchId: "w1" }, "resume");
    await vi.waitFor(() => expect(requestColleague).toHaveBeenCalledTimes(2));
    release();
    await third;
  });

  it("keeps what the person typed when it prepares a recovery", () => {
    const parts = watchesAndOperations({ draft: ref("Please also check the logs.") });
    expect(parts.prepareOperationRecovery({ id: "op1", status: "failed", label: "Deploy", target: { projectSlug: "shop" } })).toBe(true);
    expect(parts.draft.value.startsWith("Please also check the logs.\n\nRecheck the saved target for the failed Deploy receipt (op1)")).toBe(true);
    const empty = watchesAndOperations();
    empty.prepareOperationRecovery({ id: "op2", status: "unknown", label: "Deploy" });
    expect(empty.draft.value.startsWith("Inspect the saved target for the uncertain Deploy receipt (op2)")).toBe(true);
  });
});
