import assert from "node:assert/strict";
import test from "node:test";
import { assistantModePrompt } from "../../packages/vibe64-runtime/src/shared/assistantRouting.js";

test("a sole agent invites the user before continuing its own browser checks", () => {
  const prompt = assistantModePrompt("custom", "Implement the feature.");
  assert.match(prompt, /Preview is responding.*Ready to try.*give it a spin/);
  assert.match(prompt, /Do not claim full completion before verification/);
  assert.match(prompt, /You own the remaining verification, including relevant browser checks/);
  assert.ok(prompt.endsWith("Implement the feature."));
});

// The owner, 22 Dec 2026: a level is only a model, so Auto's Junior no longer leaves its browser checks to Senior.
// An implementation turn is a request's own (no intent) or a fix; the plan's instructions come with either.
test("every level's implementation owns its own browser verification: none is handed to Senior", () => {
  for (const mode of ["junior", "senior"]) {
    for (const options of [{}, { intent: "fix" }, { planInstructions: "Follow the plan." }]) {
      const prompt = assistantModePrompt(mode, "Implement the feature.", options);
      const label = `${mode} ${JSON.stringify(options)}`;
      assert.match(prompt, /You own the remaining verification, including relevant browser checks/, label);
      assert.doesNotMatch(prompt, /Senior review owns|Do not run those checks in this implementation turn|Senior will perform/, label);
    }
  }
});

test("Senior review explicitly owns functional browser and visual verification", () => {
  const prompt = assistantModePrompt("review", "Review the feature.", { intent: "review" });
  assert.match(prompt, /You own browser verification for this review/);
  assert.match(prompt, /implementer's code tests do not replace these checks/);
  assert.match(prompt, /do not claim verified completion while required checks remain unfinished/);
  assert.doesNotMatch(prompt, /Do not run those checks in this implementation turn/);
});

test("cleanup and a queued plan's first turn do not invite use of an unimplemented feature", () => {
  for (const intent of ["deslop", "queued-start"]) {
    assert.doesNotMatch(assistantModePrompt("junior", "Discuss the feature.", { intent }), /Ready to try|You own the remaining verification/);
  }
});
