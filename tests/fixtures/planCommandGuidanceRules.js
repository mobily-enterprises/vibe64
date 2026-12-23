// What every engine's session guidance, built when its process starts or resumes a conversation, must tell the agent
// about the plan commands' inputs, and that a Genesis pass's checklist is the plan it runs in. A plan's pass turn
// carries only its pass instructions and an earlier turn's plan guidance may be from an older release, so this is how
// every turn that may use a plan command has the current ones.
const PLAN_COMMAND_GUIDANCE_RULES = Object.freeze([
  ["a JSON object with only the operation's fields", /`vibe64-helper plan` operation takes a JSON object on stdin with only the fields `vibe64-helper plan --help` gives it/u],
  ["the Plan's one name both ways", /a read returns the Plan as text and the Progress as progressText; new and write take the Plan as text/u],
  ["the Progress's one name both ways", /progress-write takes the whole new Progress as progressText, the name a read returns it under; text is always the Plan/u],
  ["the paired revisions", /Writes require expectedRevision and expectedProgressRevision from the latest paired read/u],
  ["whole documents, read at once", /write and progress-write replace the whole Plan or Progress, so build them from all of it: `vibe64-helper plan read --all` writes the whole Plan and Progress to two files and answers their paths \(planFile, progressFile\) first, with the revisions: Read both files in full, in line ranges where an engine shows less than 30,000 characters of an answer \(Codex shows 10 KiB\)\. readThrough is optional; one that is given must be the current one, and a progress-write without one that drops a ## heading of the current Progress is refused/u],
  ["the refusal", /A field an operation does not read, or a missing required one, is refused and changes nothing: correct the input as the refusal says/u],
  ["current over earlier wording", /These are the plan commands' current inputs; they replace any different ones earlier in this conversation/u],
  // 2026-11-30: a UI masterclass pass's skill said to keep its plan in a file in Git's own directory, this guidance
  // that every plan is the one saved with the plan command; the agent split the two itself and wrote the split into
  // the project's AGENTS.md. Vibe64, the host, says which: the plan, even where an older Genesis names a file.
  ["a Genesis pass's checklist is the plan it runs in", /A Genesis pass's checklist \(a deep run's, or a UI masterclass pass's plan\) is the plan it runs in, saved with `vibe64-helper plan` even where Genesis names a file for it, never as a second copy; the folder Genesis names in Git's own directory keeps only the pass's working files/u]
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
