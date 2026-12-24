// Source explanations as the editor shows them: an older record with only a body and follow-ups becomes a
// conversation, a record with messages keeps its streaming placeholder, and the local record has the person's question
// and a thinking answer until the real one arrives.
import { describe, expect, it } from "vitest";
import {
  appendSourceEditorExplanationMessages,
  localSourceExplanation,
  normalizeExplanation,
  sourceEditorClientId,
  sourceEditorExplanationWithMessage
} from "../../src/lib/vibe64SourceEditorExplanations.js";

const record = (overrides = {}) => ({ id: "exp_1", sourceRange: { path: "src/a.js", startLine: 3, endLine: 5 }, ...overrides });

describe("normalizeExplanation", () => {
  it("refuses a value with no id", () => {
    expect(normalizeExplanation(null)).toBeNull();
    expect(normalizeExplanation([])).toBeNull();
    expect(normalizeExplanation({ body: "x" })).toBeNull();
    expect(normalizeExplanation({ id: "   " })).toBeNull();
  });

  it("turns an older record's body and follow-ups into messages, the body first", () => {
    const explanation = normalizeExplanation(record({
      body: "It adds.",
      followups: [
        { id: "f1", role: "user", text: "Why?" },
        { id: "f2", role: "assistant", text: "Because." },
        { id: "f3", role: "user", text: "" },
        { id: "", role: "user", text: "no id" },
        { id: "f4", role: "system", text: "not shown" }
      ]
    }));
    expect(explanation.messages.map((message) => [message.id, message.role, message.text, message.status]))
      .toEqual([
        ["body", "assistant", "It adds.", "complete"],
        ["f1", "user", "Why?", "complete"],
        ["f2", "assistant", "Because.", "complete"]
      ]);
    expect(explanation.followups.map((entry) => entry.id)).toEqual(["f1", "f2"]);
  });

  it("has no messages for an older record with no body and no follow-ups", () => {
    expect(normalizeExplanation(record({ body: "  " })).messages).toEqual([]);
  });

  it("uses the record's messages over its body, keeping a thinking message with no text and dropping an empty finished one", () => {
    const explanation = normalizeExplanation(record({
      body: "ignored",
      messages: [
        { id: "m1", role: "user", status: "complete", text: "Explain" },
        { id: "m2", role: "assistant", status: "thinking", text: "" },
        { id: "m3", role: "assistant", status: "complete", text: "" },
        { id: "m4", role: "assistant", text: "" }
      ]
    }));
    expect(explanation.messages.map((message) => [message.id, message.status])).toEqual([["m1", "complete"], ["m2", "thinking"]]);
  });

  it("clamps the source range and defaults its scope", () => {
    const explanation = normalizeExplanation({ id: "e", sourceRange: { path: "./src\\a.js", startLine: 0, endLine: -2, startColumn: 4 } });
    expect(explanation.sourceRange).toEqual({
      endColumn: 1,
      endLine: 1,
      language: "",
      path: "src/a.js",
      scope: "selection",
      startColumn: 4,
      startLine: 1
    });
    expect(explanation).toMatchObject({ stale: false, status: "", body: "", error: "" });
  });
});

describe("localSourceExplanation", () => {
  it("holds the question and a thinking answer for a selection", () => {
    const explanation = localSourceExplanation({
      assistantMessageId: "a1",
      explanationId: "exp_local",
      filePath: "src/app/main.js",
      range: { startLine: 3, endLine: 9 },
      userMessageId: "u1"
    });
    expect(explanation).toMatchObject({ id: "exp_local", status: "running", engine: "agent-chat", title: "main.js lines 3-9" });
    expect(explanation.messages).toEqual([
      expect.objectContaining({ id: "u1", role: "user", status: "complete", text: "Explain src/app/main.js:3-9." }),
      expect.objectContaining({ id: "a1", role: "assistant", status: "thinking", text: "" })
    ]);
  });

  it("names the whole file for a file scope", () => {
    const explanation = localSourceExplanation({ filePath: "src/main.js", range: { scope: "file", startLine: 1, endLine: 40 } });
    expect(explanation.title).toBe("main.js full file");
    expect(explanation.messages[0].text).toBe("Explain the whole file src/main.js.");
  });

  it("draws distinct ids when none are given", () => {
    const first = localSourceExplanation({ filePath: "a.js" });
    const second = localSourceExplanation({ filePath: "a.js" });
    expect(first.id).not.toBe(second.id);
    expect(first.messages[0].id).not.toBe(first.messages[1].id);
    expect(sourceEditorClientId("msg")).toMatch(/^msg_/u);
  });
});

describe("sourceEditorExplanationWithMessage", () => {
  const local = () => localSourceExplanation({ assistantMessageId: "a1", explanationId: "e1", filePath: "a.js", userMessageId: "u1" });

  it("patches one message and leaves the others", () => {
    const patched = sourceEditorExplanationWithMessage(local(), "a1", { status: "complete", text: "Done." });
    expect(patched.messages.map((message) => [message.id, message.status, message.text]))
      .toEqual([["u1", "complete", "Explain a.js:1-1."], ["a1", "complete", "Done."]]);
  });

  it("returns the explanation unchanged for an unknown message and null for no explanation", () => {
    const base = local();
    expect(sourceEditorExplanationWithMessage(base, "nope", { text: "x" })).toEqual(normalizeExplanation(base));
    expect(sourceEditorExplanationWithMessage(null, "a1", { text: "x" })).toBeNull();
  });
});

describe("appendSourceEditorExplanationMessages", () => {
  it("adds messages after the existing ones, and drops an empty finished one", () => {
    const appended = appendSourceEditorExplanationMessages(
      localSourceExplanation({ assistantMessageId: "a1", explanationId: "e1", filePath: "a.js", userMessageId: "u1" }),
      [
        { id: "u2", role: "user", status: "complete", text: "And then?" },
        { id: "a2", role: "assistant", status: "thinking", text: "" },
        { id: "a3", role: "assistant", status: "complete", text: "" }
      ]
    );
    expect(appended.messages.map((message) => message.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(appendSourceEditorExplanationMessages(null, [])).toBeNull();
  });
});
