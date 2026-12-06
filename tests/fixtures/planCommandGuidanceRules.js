// What every engine's session guidance, built when its process starts or resumes a conversation, must tell the agent
// about the plan commands' inputs, and that a Genesis pass's checklist is the plan it runs in. A plan's pass turn
// carries only its pass instructions and an earlier turn's plan guidance may be from an older release, so this is how
// every turn that may use a plan command has the current ones.
const PLAN_COMMAND_GUIDANCE_RULES = Object.freeze([
  ["a JSON object with only the operation's fields", /`vibe64-helper plan` operation takes a JSON object on stdin with only the fields `vibe64-helper plan --help` gives it/u],
  ["the Plan's one name both ways", /a read returns the Plan as text and the Progress as progressText; new and write take the Plan as text/u],
  ["the Progress's one name both ways", /progress-write takes the whole new Progress as progressText, the name a read returns it under; text is always the Plan/u],
  ["the paired revisions", /Writes require expectedRevision and expectedProgressRevision from the latest paired read/u],
  ["whole documents and readThrough", /write and progress-write replace the whole Plan or Progress, so build them from every page and pass readThrough/u],
  ["the refusal", /A field an operation does not read, or a missing required one, is refused and changes nothing: correct the input as the refusal says/u],
  ["current over earlier wording", /These are the plan commands' current inputs; they replace any different ones earlier in this conversation/u],
  // 2026-11-30: a UI masterclass pass's skill said to keep its plan in a file in Git's own directory, this guidance
  // that every plan is the one saved with the plan command; the agent split the two itself and wrote the split into
  // the project's AGENTS.md. Vibe64, the host, says which: the plan, even where an older Genesis names a file.
  ["a Genesis pass's checklist is the plan it runs in", /A Genesis pass's checklist \(a deep run's, or a UI masterclass pass's plan\) is the plan it runs in, saved with `vibe64-helper plan` even where Genesis names a file for it, never as a second copy; the folder Genesis names in Git's own directory keeps only the pass's working files/u],
  // 2026-12-06: helper agents only searched a deep run's part and the session agent ticked it anyway. A part's tick is
  // Vibe64's proof that its files were read in full; the plan names the run and each part's files so it can be checked.
  ["a deep run's plan names its run and each part's files", /A deep run's plan starts with a line `Deep run: <the run's request, word for word>`, and each part is a checklist item with an indented `Files:` line/u],
  ["a part is ticked only once read in full", /Vibe64 refuses a part's tick until every one of its files is read in full.*helper agent whose brief carries the `Deep run:` line.*a part too big to read is split, never searched\. Only the person accepts a part as it is\./u]
]);

/**
 * @param {import("node:assert/strict")} assert
 * @param {string} guidance
 * @param {string} engine
 */
function assertPlanCommandGuidance(assert, guidance, engine) {
  for (const [rule, pattern] of PLAN_COMMAND_GUIDANCE_RULES) assert.match(guidance, pattern, `${engine}: ${rule}`);
}

export { assertPlanCommandGuidance, PLAN_COMMAND_GUIDANCE_RULES };
