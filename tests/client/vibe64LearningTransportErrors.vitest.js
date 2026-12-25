// A learner reads words, never the HTTP client's own text: a status-only failure, a request past its deadline or a
// dropped connection shows each surface's own sentence, while a refusal the server worded is shown as it was worded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Vue from "vue";
import { VIBE64_LEARNING_ROUTES, createVibe64Learning } from "../../src/lib/vibe64Learning.js";
import { learningErrorText } from "../../src/lib/vibe64LearningErrorText.js";
import { learningHostParts } from "./helpers/learningHostParts.js";

const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const LEARN = Object.freeze({ on: true, currentAttemptId: ATTEMPT, lessonCode: "V64-START-01", lessonTitle: "Orientation", practiceSlug: "practice-one", lessonStage: "project" });
const lessonResult = () => ({
  ok: true, available: true,
  attempt: { attemptId: ATTEMPT, ended: false, practiceSlug: "practice-one" },
  lesson: { schemaVersion: 2, code: "V64-START-01", title: "Orientation", notesText: "Notes.",
    steps: [{ id: "quiz", title: "Quiz", bodyText: "Pick.", required: true, check: { kind: "choice", question: "Which?", options: ["A", "B"] } }] },
  results: []
});

const statusOnly = status => Object.assign(new Error(`Request failed with status ${status}.`), { status, code: null });
const timeout = () => Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
const dropped = () => new TypeError("Failed to fetch");

const controllers = [];
beforeEach(() => {
  vi.stubGlobal("window", { sessionStorage: { getItem: () => null, setItem: () => {} } });
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
});
afterEach(() => {
  for (const learning of controllers.splice(0)) learning.setViewer("");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async () => { for (let i = 0; i < 4; i += 1) { await Promise.resolve(); await Vue.nextTick(); } };

// `fail(url, method)` returns the error a request throws, or nothing to let it answer.
function controller(fail = () => null) {
  const request = vi.fn(async (url, { method } = {}) => {
    const failure = fail(url, method || "GET");
    if (failure) throw failure;
    if (url.includes("/learning-mode")) return { ok: true, available: true, learningMode: LEARN };
    if (url === VIBE64_LEARNING_ROUTES.learning) return { ok: true, available: true, revision: 3 };
    if (url === VIBE64_LEARNING_ROUTES.practice) return { ok: true, current: null, archived: [] };
    if (url === VIBE64_LEARNING_ROUTES.notes) return { ok: true, notes: { text: "", revision: 0, updatedAt: null, updatedBy: null } };
    if (method === "POST") return { ok: true };
    return lessonResult();
  });
  const learning = createVibe64Learning({ ...learningHostParts(), request });
  controllers.push(learning);
  return learning;
}

describe("learningErrorText", () => {
  it("keeps what the server worded and replaces the transport's own text", () => {
    expect(learningErrorText(Object.assign(new Error("Finish your lesson first."), { code: "lesson_in_progress" }), "x")).toBe("Finish your lesson first.");
    expect(learningErrorText(new Error("Archive delete refused."), "x")).toBe("Archive delete refused.");
    expect(learningErrorText(statusOnly(504), "x")).toBe("x");
    expect(learningErrorText(timeout(), "x")).toBe("x");
    expect(learningErrorText(dropped(), "x")).toBe("x");
    expect(learningErrorText(new Error("Request failed with status 502."), "x")).toBe("x");
    expect(learningErrorText(new Error(""), "x")).toBe("x");
    expect(learningErrorText(null, "x")).toBe("x");
  });
});

describe("the Learning controller's failures", () => {
  it("says the lessons could not be read, not the status of the read", async () => {
    const learning = controller(url => url === VIBE64_LEARNING_ROUTES.practice ? statusOnly(504) : null);
    learning.setViewer("member");
    await flush();
    await learning.readPractice();
    expect(learning.state.attemptsError).toBe("Your lessons could not be read. Try again.");
  });

  it("says the lesson could not be read when its read times out", async () => {
    const learning = controller(url => url === VIBE64_LEARNING_ROUTES.lessonRead(ATTEMPT) ? timeout() : null);
    learning.setViewer("member");
    await learning.loadLesson(ATTEMPT);
    expect(learning.state.lessonError).toBe("This lesson could not be read.");
  });

  it("says the notes could not be read or saved when the connection drops", async () => {
    let failing = true;
    const learning = controller(url => failing && url === VIBE64_LEARNING_ROUTES.notes ? dropped() : null);
    learning.setViewer("member");
    await learning.readNotes();
    expect(learning.notesState.error).toBe("The notes could not be read.");
    failing = false;
    await learning.readNotes();
    failing = true;
    await learning.saveNotes("Likes diagrams.");
    expect(learning.notesState.error).toBe("The notes save was not confirmed. Try again.");
  });

  it("tells the learner the L switch was not confirmed, not the status", async () => {
    let failing = false;
    const learning = controller((url, method) => failing && method === "POST" && url.includes("/learning-mode") ? statusOnly(502) : null);
    learning.setViewer("member");
    await learning.show({ attemptId: ATTEMPT });
    failing = true;
    expect(await learning.setMode(false)).toBeNull();
    expect(learning.notice).toBe("The switch was not confirmed. Press L again.");
  });

  it("says an action on an archived lesson was not confirmed, not the status", async () => {
    const other = "22222222-2222-4222-8222-222222222222";
    const learning = controller((url, method) => method === "POST" && url === VIBE64_LEARNING_ROUTES.archiveDelete(other) ? statusOnly(504) : null);
    learning.setViewer("member");
    await learning.show({ attemptId: ATTEMPT });
    expect(await learning.deleteArchived(other)).toBeNull();
    expect(learning.state.attemptsError).toBe("Deleting the archived lesson was not confirmed. Try again.");
  });
});
