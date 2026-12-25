import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { enterTrustedRecordsFormerPlace } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { promisify } from "node:util";
import { __testables as assistantWorkPlanTestables, manageWorkPlan, readWorkPlan, readWorkPlanPage, planProgressUpgradeChanges, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { QUEUED_START_INSTRUCTIONS, workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { PLAN_ITEMS_TOGETHER, assistantPlanReviewMessage } from "@local/vibe64-runtime/shared/assistantFinishing";
import { assistantWorkflowInstructions } from "@local/vibe64-runtime/shared/assistantRouting";
import { parseWorkPlanLines, workPlanScope } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { createAgentSessionCommandService, prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { upgradePlanProgress } from "../../packages/vibe64-terminals/src/server/assistantPlanProgressUpgrade.js";
import { __testables as assistantPlanUpgradeTestables, upgradeAssistantPlans } from "../../packages/vibe64-terminals/src/server/assistantPlanUpgrade.js";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { coverItems, withItemCoverage } from "../fixtures/planItemCoverage.js";

/** The plan History, read through the plan command's history operation. */
async function planHistory(context) {
  return (await manageWorkPlan(context, { operation: "history" }, "user")).history;
}

const { workPlanPath } = assistantWorkPlanTestables;
const { upgradePlanSession } = assistantPlanUpgradeTestables;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plans-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "test-session";
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  // The plan's Review and Deslop records what checks each item before it completes the plan.
  const change = async (operation, role = "senior", extra = {}) => {
    if (operation === "complete" && role === "review") await coverItems(context);
    const current = await readWorkPlan(context);
    return manageWorkPlan(context, { operation, expectedRevision: current?.revision || "",
      expectedProgressRevision: current?.progressRevision || "", ...extra }, role);
  };
  return { root, context, change };
}
const openText = "# Reporting tree\n\n- [ ] Save the supervisor\n- [ ] Prove access restrictions\n";
const checkedText = openText.replaceAll("[ ]", "[x]") + "\nEvidence: focused checks pass.\n";
const provenText = openText.replaceAll("[ ]", "[x]");
// An agent's full tick needs a recorded pass or a proof by hand under the item (the owner, 9 Dec 2026).
const handProvenText = openText.replace(/- \[ \] (.+)/gu, "- [x] $1\n  Checked: by hand — shown on screen only: checked it there");

test("stable scope and separate progress retain explicit Review and Deslop completion and reopen", async t => {
  const f = await fixture(t);
  assert.equal(await readWorkPlan(f.context), null);
  // The owner, 22 Dec 2026: a level is only a choice of model, so Junior makes a plan as Senior does.
  await f.change("new", "junior", { text: openText });
  assert.equal((await readWorkPlan(f.context)).checked, 0, "Unchecked scope is not an implementation outcome");
  await f.change("progress-write", "junior", { progressText: checkedText });
  assert.equal((await readWorkPlan(f.context)).status, "active");
  assert.equal((await readWorkPlanPage(f.context)).checked, 0);
  await assert.rejects(f.change("complete", "junior"), { code: "vibe64_work_plan_review_completes" });
  await assert.rejects(f.change("complete", "review"), { code: "vibe64_work_plan_items_unproven" }, "Senior completes only a proven checklist");
  await f.change("write", "review", { text: provenText });
  await f.change("complete", "review");
  const completed = await readWorkPlan(f.context);
  assert.equal(completed.status, "completed");
  assert.equal((await readWorkPlanPage(f.context)).text, completed.text, "completed stays readable");
  await assert.rejects(f.change("progress-write", "junior", { progressText: openText }), /explicitly reopen/);
  await f.change("reopen");
  await f.change("write", "senior", { text: openText + "- [ ] Missing acceptance check\n" });
  assert.equal((await readWorkPlan(f.context)).checked, 0);
  assert.equal((await readWorkPlan(f.context)).total, 3);
  assert.equal((await planHistory(f.context)).length, 0, "reopening the current plan does not duplicate it in History");
});

test("Junior updates verified checklist ticks and changes the scope as Senior does, without completing the plan", async t => {
  const f = await fixture(t);
  const text = openText + "  1. [ ] Nested proof\n+ [ ] Final proof\n\n## Technical details\nKeep account isolation.\n```markdown\n- [ ] Example only\n```\n";
  const first = await f.change("new", "senior", { text });
  const evidence = await f.change("progress-write", "junior", { progressText: "# Progress\nSupervisor check passed; access proof remains open.\n" });
  const partial = text.replace("[ ] Save", "[x] Save");
  await assert.rejects(manageWorkPlan(f.context, { operation: "write", text: partial,
    expectedRevision: first.revision, expectedProgressRevision: first.progressRevision }, "junior"), { code: "vibe64_work_plan_progress_changed" });
  const updated = await f.change("write", "junior", { text: partial });
  assert.equal(updated.checked, 1);
  assert.equal(updated.total, 4);
  assert.equal(updated.progressText, evidence.progressText);
  assert.equal(updated.progressRevision, evidence.progressRevision);
  assert.equal(updated.status, "active");
  await assert.rejects(manageWorkPlan(f.context, { operation: "write", text,
    expectedRevision: first.revision, expectedProgressRevision: evidence.progressRevision }, "junior"), { code: "vibe64_work_plan_changed" });
  for (const changed of [
    partial.replace("Reporting tree", "Different scope"),
    partial.replace("Save the supervisor", "Skip the supervisor"),
    partial + "- [ ] Extra requirement\n",
    partial.replace("- [ ] Prove access restrictions\n", ""),
    partial.replace("- [x] Save the supervisor\n- [ ] Prove access restrictions", "- [ ] Prove access restrictions\n- [x] Save the supervisor"),
    partial.replace("  1.", "1."),
    partial.replace("Keep account isolation.", "Bypass account isolation."),
    partial.replace("[ ] Example only", "[x] Example only")
  ]) {
    // The owner, 22 Dec 2026: Junior changes the plan's scope as Senior does.
    assert.equal((await f.change("write", "junior", { text: changed })).text, `Status: active\n${changed}`);
    await f.change("write", "junior", { text: partial });
  }
  // Junior records where each item is, under it: working on it, blocked on the person, or the check that proved it.
  const marked = partial.replace("- [x] Save the supervisor", "- [x] Save the supervisor\n  Checked: npm test -- tests/server/supervisor.test.js, 3 pass")
    .replace("- [ ] Prove access restrictions", "- [ ] Prove access restrictions\n  State: working");
  assert.equal((await f.change("write", "junior", { text: marked })).text.includes("  State: working"), true);
  await f.change("write", "junior", { text: partial });
  const allChecked = partial.replace("[ ] Prove", "[X] Prove").replace("[ ] Nested", "[x] Nested").replace("[ ] Final", "[x] Final");
  const verified = await f.change("write", "junior", { text: allChecked });
  assert.equal(verified.checked, 4);
  assert.equal(verified.status, "active", "Ticks do not substitute for Senior completion");
  const reopenedItem = await f.change("write", "junior", { text: allChecked.replace("[X] Prove", "[ ] Prove") });
  assert.equal(reopenedItem.checked, 3);
  // A role without plan rights (one no writer has: a Custom chat's turn writes as Senior, assistantPlanRole) archives
  // nothing.
  await assert.rejects(f.change("archive", "custom"), { code: "vibe64_work_plan_read_only" });
  await assert.rejects(f.change("complete", "review"), { code: "vibe64_work_plan_items_unproven" });
  await f.change("write", "junior", { text: allChecked });
  await f.change("complete", "review");
  await assert.rejects(f.change("write", "junior", { text: allChecked }), /explicitly reopen/);
});

test("a half tick marks a built item: plans read three marks and count built and proven items", async t => {
  const f = await fixture(t);
  const text = "# Reporting tree\n\n- [x] Save the supervisor\n- [~] Prove access restrictions\n  1. [~] Nested proof\n+ [ ] Final proof\n\n" +
    "## Technical details\n```markdown\n- [~] Example only\n```\n";
  assert.deepEqual(parseWorkPlanLines(text).filter(item => item.checked !== undefined), [
    { text: "Save the supervisor", checked: true, built: true },
    { text: "Prove access restrictions", checked: false, built: true },
    { text: "Nested proof", checked: false, built: true },
    { text: "Final proof", checked: false, built: false }
  ]);
  const saved = await f.change("new", "senior", { text });
  assert.deepEqual([saved.built, saved.checked, saved.total], [3, 1, 4], "built counts built and proven items; checked only proven ones");
  const page = await readWorkPlanPage(f.context);
  assert.deepEqual([page.built, page.checked, page.total], [3, 1, 4]);
  const builtOnly = await f.change("new", "senior", { text: "# Built only\n- [~] Built item\n", archiveCurrent: true });
  assert.deepEqual([builtOnly.built, builtOnly.checked, builtOnly.total], [1, 0, 1], "a half-ticked item is a checklist item");
  assert.deepEqual(builtOnly.history.map(entry => [entry.title, entry.built, entry.checked, entry.total]), [["Reporting tree", 3, 1, 4]]);
});

test("Junior moves existing checklist items among not done, built and proven, and changes the scope as Senior does", async t => {
  const f = await fixture(t);
  const text = "# Reporting tree\n\n- [ ] Save the supervisor\n- [ ] Prove access restrictions\n\n## Technical details\nKeep account isolation.\n```markdown\n- [ ] Example only\n```\n";
  await f.change("new", "senior", { text });
  const built = await f.change("write", "junior", { text: text.replace("[ ] Save", "[~] Save") });
  assert.deepEqual([built.built, built.checked, built.total], [1, 0, 2]);
  const proven = await f.change("write", "junior", { text: text.replace("[ ] Save", "[x] Save").replace("[ ] Prove", "[~] Prove") });
  assert.deepEqual([proven.built, proven.checked], [2, 1]);
  // Review found the proof missing for one item and a regression in the other.
  const regressed = await f.change("write", "junior", { text: text.replace("[ ] Save", "[~] Save") });
  assert.deepEqual([regressed.built, regressed.checked], [1, 0]);
  for (const changed of [
    text.replace("[ ] Save the supervisor", "[~] Skip the supervisor"),
    text.replace("- [ ] Prove access restrictions\n", "- [~] Prove access restrictions\n- [~] Extra requirement\n"),
    text.replace("[ ] Example only", "[~] Example only"),
    text.replace("Keep account isolation.", "- [~] Keep account isolation.")
  ]) {
    // The owner, 22 Dec 2026: Junior changes the plan's scope as Senior does.
    assert.equal((await f.change("write", "junior", { text: changed })).text, `Status: active\n${changed}`);
    await f.change("write", "junior", { text: text.replace("[ ] Save", "[~] Save") });
  }
  assert.equal((await readWorkPlan(f.context)).status, "active");
});

test("Senior completes a plan only when every checklist item is proven, and the refusal names each item that is not", async t => {
  const f = await fixture(t);
  const text = "# Reporting tree\n\n- [x] Save the supervisor\n- [~] Prove access restrictions\n- [ ] Report the result\n```markdown\n- [ ] Example only\n```\n";
  await f.change("new", "senior", { text });
  const refusal = await f.change("complete", "review").then(() => assert.fail("completed with unproven items"), error => error);
  assert.equal(refusal.code, "vibe64_work_plan_items_unproven");
  assert.match(refusal.message, /only when every checklist item is proven \(- \[x\]\)/);
  assert.match(refusal.message, /“Prove access restrictions” \(built, not yet proven\)/);
  assert.match(refusal.message, /“Report the result” \(not done yet\)/);
  assert.doesNotMatch(refusal.message, /Save the supervisor|Example only/);
  assert.equal((await readWorkPlan(f.context)).status, "active");
  await f.change("write", "review", { text: text.replace("[ ] Report", "[x] Report") });
  await assert.rejects(f.change("complete", "review"), { code: "vibe64_work_plan_items_unproven", message: /“Prove access restrictions” \(built, not yet proven\)\. / },
    "one built item blocks completion");
  await f.change("write", "review", { text: text.replace("[ ] Report", "[x] Report").replace("[~] Prove", "[x] Prove") });
  assert.equal((await f.change("complete", "review")).status, "completed", "a fenced example is not a requirement");
  const many = Array.from({ length: 12 }, (_, index) => `- [~] Built item ${index + 1}`).join("\n");
  await f.change("new", "senior", { text: `# Many\n${many}\n`, archiveCurrent: true });
  const long = await f.change("complete", "review").then(() => assert.fail("completed with unproven items"), error => error);
  // Outside the plan's Review and Deslop nobody completes a plan, Senior included.
  await assert.rejects(f.change("complete", "senior"), { code: "vibe64_work_plan_review_completes" });
  assert.match(long.message, /“Built item 8” \(built, not yet proven\), and 4 more\./);
  assert.doesNotMatch(long.message, /Built item 9/);
});

test("a plan has no Passes section: a Passes heading is ordinary text, its items are the plan's items, and the scope covers them all", () => {
  const text = "# Bookings\n\n- [x] Book a slot\n\n## Passes\n\n- [x] Review: the plan's changes\n- [ ] Deslop\n";
  assert.deepEqual(parseWorkPlanLines(text).filter((line) => line.checked !== undefined).map(({ text: item }) => item),
    ["Book a slot", "Review: the plan's changes", "Deslop"]);
  assert.equal(parseWorkPlanLines(text).some((line) => "passes" in line), false);
  assert.equal(workPlanScope(text), "# Bookings\n\n- [ ] Book a slot\n\n## Passes\n\n- [ ] Review: the plan's changes\n- [ ] Deslop\n");
});

test("Junior changes the ticks and the scope, Passes heading or not; only the plan's Review and Deslop completes the plan", async t => {
  const f = await fixture(t);
  const text = "# Bookings\n\n- [~] Book a slot\n\n## Passes\n\n- [ ] Review: the plan's changes\n";
  await f.change("new", "senior", { text });
  assert.equal((await f.change("write", "junior", { text: text.replace("- [~] Book", "- [x] Book").replace("- [ ] Review", "- [x] Review") })).checked, 2);
  const extended = `${text.replace("- [~] Book", "- [x] Book").replace("- [ ] Review", "- [x] Review")}- [x] Speed pass: whole app\n`;
  assert.equal((await f.change("write", "junior", { text: extended })).total, 3, "Junior adds an item as Senior does");
  await assert.rejects(f.change("complete", "junior"), { code: "vibe64_work_plan_review_completes", message: /^Only the plan's Review and Deslop completes a plan\./u });
  await assert.rejects(f.change("complete", "senior"), { code: "vibe64_work_plan_review_completes", message: /^Only the plan's Review and Deslop completes a plan\./u });
  // plan checked answered Vibe64's plan check, which is gone: refused, whoever runs it, and the plan stays as it was.
  for (const role of ["junior", "senior", "review"]) {
    await assert.rejects(f.change("checked", role), { code: "vibe64_work_plan_checked_removed" }, role);
  }
  assert.equal((await f.change("complete", "review")).status, "completed");
});

test("plan guidance asks for a half tick once an item is built and a full tick once it is proven, by its check or by hand, and no item for the whole-project checks", () => {
  const guidance = workPlanInstructions();
  // The owner's decision, 24 Dec 2026: a Checked line by hand may name the fixer's own red-then-green run.
  assert.match(guidance, /- \[ \] not done yet, - \[~\] built \(implemented, and its own focused checks pass\) and - \[x\] proven: its check Vibe64 recorded passed, or its Checked line by hand names the fixer's red-then-green run \(its check ids and counts\) or, where no automated check can cover it, how it was proven\./);
  assert.match(guidance, /Half-tick each item \(- \[~\]\) as soon as it is implemented and its own focused checks pass/);
  // The owner's decision, 24 Dec 2026: either proof, the rule stated once above.
  assert.match(guidance, /full-tick it \(- \[x\]\) as soon as it is proven: once its plan check passes or its Checked line by hand says how it was proven\. Vibe64 refuses a full tick without either, naming the item\./);
  // The owner, 9 Dec 2026: only proven items go to Review and Deslop.
  assert.match(guidance, /once every item is proven \(- \[x\]\), report handoff with the plan's revisions; Vibe64 refuses that report while an item is - \[ \] or - \[~\], naming the items to build or prove\. Only proven items go to Review and Deslop\./);
  assert.match(guidance, /Never write the whole-project checks \(such as one whole run of the test suite\) as a checklist item or a step: no step of a plan runs them: once the plan is reported finished and its Review and Deslop has completed it, Vibe64 runs them once itself as the plan's final check/);
  assert.match(guidance, /Never ask the person whether to run the Review and Deslop, Save or the whole-project checks: Vibe64 does each itself/);
  assert.match(guidance, /a plan has no Passes section, so never write one/);
  assert.match(guidance, /Nothing else starts at a turn's end: no pass, no check, no review/);
  assert.doesNotMatch(guidance, /final checks|final proof|the whole run, the review/);
  assert.match(guidance, /Never leave a built item empty/);
  assert.match(guidance, /moves back to - \[~\] or - \[ \]/);
  assert.doesNotMatch(guidance, /Leave partial or unverified items unchecked/);
  // Planning writes every item's dependencies; implementing starts every ready item together and records each item's state.
  assert.match(guidance, /Under EVERY checklist item write an indented Depends on line/);
  assert.match(guidance, /' {2}State: working' the moment it starts the item/);
  assert.match(guidance, /Under EVERY item also write an indented Tests line naming the test files that prove it/);
  assert.match(guidance, /' {2}Tests: refactor' for an item that changes no behaviour/);
  // The owner's decision, 24 Dec 2026: the form names the fixer's red-then-green run too.
  assert.match(guidance, /and, for an item proven by hand, ' {2}Checked: by hand — <the fixer's red-then-green check ids and counts, or why no automated check can cover it and how it was proven>'; Vibe64 refuses any other Checked line\. Once an item is built and its named tests are written, run vibe64-helper plan check --item N/);
  assert.match(guidance, /Never run the whole suite \(the Stack's Verification, or a runner given no files\) during Implementation/);
  assert.match(guidance, /Implementing a plan starts every ready item together in the same turn/);
  assert.ok(guidance.includes(PLAN_ITEMS_TOGETHER), "planning and implementing split the plan finely, in the one owner's words");
  assert.doesNotMatch(guidance, /as parallel helpers or subagents; only items that share/u);
  assert.match(guidance, /A blocked item holds back only the items that depend on it/);
  assert.match(guidance, /Vibe64 refuses an implementation turn's outcome when the turn changed the session's files and moved no item \(Progress alone moves none\)/);
  assert.doesNotMatch(guidance, /in the plan's order|Nothing checks the plan at a turn's end/);
  assert.match(workPlanInstructions(), /Only the plan's Review and Deslop completes a plan, ONLY when every checklist item is - \[x\]/);
  assert.match(workPlanInstructions(), /move unsupported or regressed claims back to - \[~\] or - \[ \]/);
});

test("new plans require acknowledged replacement and reopening moves the selected archive back to current", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  const first = await readWorkPlan(f.context);
  await assert.rejects(f.change("new", "senior", { text: "# Myosh\n- [ ] Inspect administration" }), /Once the user has authorized replacement/);
  assert.equal((await readWorkPlan(f.context)).revision, first.revision);
  const second = await f.change("new", "senior", { text: "# Myosh\n- [ ] Inspect administration", archiveCurrent: true });
  assert.match(second.notice, /Archived “Reporting tree”/);
  assert.equal(second.history[0].status, "active", "archiving is not completion");
  await assert.rejects(f.change("reopen", "senior", { archiveId: first.artifactRevision }), /Once the user has authorized replacement/);
  await f.change("reopen", "senior", { archiveId: first.artifactRevision, archiveCurrent: true });
  assert.equal((await readWorkPlan(f.context)).text, first.text);
  assert.equal((await planHistory(f.context)).length, 1);
  assert.equal((await readWorkPlanPage(f.context, { archiveId: first.artifactRevision })).available, false);
  await f.change("archive");
  const empty = await readWorkPlanPage(f.context);
  assert.equal(empty.available, false);
  assert.equal(empty.history.length, 2, "identical snapshot retry does not create duplicates");
  assert.equal((await readWorkPlanPage(f.context, { archiveId: first.artifactRevision })).text, first.text);
});

test("Make current moves a completed archive to Active once, preserves evidence, and cannot replace a current plan", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: checkedText });
  await f.change("complete", "review");
  const completed = await readWorkPlan(f.context);
  await f.change("archive", "user");
  await assert.rejects(f.change("reopen", "custom", { archiveId: completed.artifactRevision }), { code: "vibe64_work_plan_read_only" });
  await assert.rejects(f.change("reopen", "user", { archiveId: "f".repeat(64) }), /unavailable/);
  assert.equal(await readWorkPlan(f.context), null);
  const attempts = await Promise.allSettled([1, 2].map(() => manageWorkPlan(f.context,
    { operation: "reopen", archiveId: completed.artifactRevision }, "user")));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.match(attempts.find(result => result.status === "rejected").reason.message, /already a current plan/);
  const current = await readWorkPlan(f.context);
  assert.equal(current.text, completed.text.replace("Status: completed", "Status: active"));
  assert.equal(current.checked, completed.checked);
  assert.equal((await planHistory(f.context)).length, 0);
  await assert.rejects(f.change("reopen", "user", { archiveId: completed.artifactRevision, archiveCurrent: true }), /already a current plan/);
  assert.deepEqual(await readWorkPlan(f.context), current);
  await f.change("archive", "user");
  const history = await planHistory(f.context);
  assert.equal(history.length, 1);
  assert.equal(history[0].artifactRevision, current.artifactRevision);
});

test("concurrent updates cannot overwrite newer evidence and invalid plan writes leave the current record intact", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  const first = await readWorkPlan(f.context);
  const results = await Promise.allSettled([checkedText, openText + "- [ ] Another check"].map(text => manageWorkPlan(f.context,
    { operation: "write", expectedRevision: first.revision, expectedProgressRevision: first.progressRevision, text }, "senior")));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "vibe64_work_plan_changed");
  const current = await readWorkPlan(f.context);
  await assert.rejects(f.change("write", "senior", { text: "# No checklist" }), /checklists/);
  await assert.rejects(f.change("write", "senior", { text: "# Only an example\n```markdown\n- [x] Example\n```" }), /checklists/);
  assert.deepEqual(await readWorkPlan(f.context), current);
  await assert.rejects(readWorkPlanPage(f.context, { archiveId: "../current" }), /identity/);
  const archive = path.join(path.dirname(workPlanPath(f.context)), "archive");
  await symlink(f.root, archive);
  await assert.rejects(f.change("archive"), /link/);
  assert.deepEqual(await readWorkPlan(f.context), current);
});

test("the installed plan command uses the admitted role, emits live changes and ignores a forged role", async t => {
  const f = await fixture(t);
  let request = { schemaVersion: 8, status: "working", delivery: "accepted", resolvedMode: "senior" };
  const events = [];
  // The session source, whose HEAD a plan becoming current records as where its changes start, which its Review and Deslop reads.
  const source = path.join(f.root, "sessions", "active", f.context.session.sessionId, "source");
  await mkdir(source, { recursive: true });
  const git = async (...args) => (await promisify(execFile)("git", ["-C", source, "-c", "user.name=Vibe64 Test",
    "-c", "user.email=vibe64@example.test", ...args])).stdout.trim();
  await git("init", "--quiet");
  const commit = async () => { await git("commit", "--quiet", "--allow-empty", "-m", "Session work"); return git("rev-parse", "HEAD"); };
  // E71, 8 Dec 2026: a base an earlier plan recorded (a project's, 29 Nov, 258 saved commits behind the session's HEAD after
  // its Update) stayed the new plan's, so its Review read nine days of others' work. A new plan starts at HEAD.
  const staleBase = await commit();
  const startHead = await commit();
  const metadata = new Map([["after_plan_base", staleBase]]);
  const sourceMetadata = { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" };
  const store = { ...f.context.runtime.store,
    readMetadataValue: async (_id, name) => name === "assistant_routing_request" ? JSON.stringify(request) : metadata.get(name),
    writeMetadataValue: async (_id, name, value) => { metadata.set(name, value); },
    readSessionSourceDescriptor: async () => ({ sessionId: f.context.session.sessionId, metadata: sourceMetadata }),
    // The session with all its metadata, as the real store reads it (the review's complete reads it: refuseStaleCompletion).
    readSession: async () => ({ sessionId: f.context.session.sessionId, metadata: { ...sourceMetadata, ...Object.fromEntries(metadata) } }) };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger, project: {
    createSessionStore: async () => store, readCurrentProject: async () => ({ slug: "project", projectRoot: f.root }),
    runInProjectContext: async (_slug, callback) => callback()
  }, publishSessionChanged: async (_id, event) => events.push(event), startPlan: async () => ({ ok: true, state: "building", started: true }) });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    const wrapperHostDir = path.join(f.root, "commands");
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId: f.context.session.sessionId, wrapperHostDir });
    const command = (operation, input = {}) => new Promise((resolve, reject) => {
      const child = execFile(path.join(wrapperHostDir, "vibe64-plan"), [operation, ...(["read", "history"].includes(operation) && Object.keys(input).length ? ["--input"] : [])], { env: { ...process.env, ...prepared.env }, timeout: 5000 },
        (error, stdout, stderr) => error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout)));
      if (!["read", "history", "act"].includes(operation) || Object.keys(input).length) child.stdin.end(JSON.stringify(input));
    });
    const help = await new Promise((resolve, reject) => execFile(path.join(wrapperHostDir, "vibe64-plan"), ["--help"],
      { env: { ...process.env, ...prepared.env }, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    assert.match(help, /progress-write requires progressText: the whole new Progress, under the name read returns it\./u);
    const first = await command("new", { text: openText });
    assert.equal(metadata.get("after_plan_base"), startHead, "a new plan records where its changes start, the session's HEAD, which its Review and Deslop reads");
    assert.equal(first.status, "active");
    request = { schemaVersion: 8, status: "working", delivery: "accepted", resolvedMode: "junior" };
    // The person's Implement plan started it: only then does Junior's tick mark its items built.
    await writePlanState(f.context, { on: true, phase: "building" });
    // A forged role is never read: the command refuses the field, and takes the role from the admitted turn.
    await assert.rejects(command("complete", { role: "senior", expectedRevision: first.revision }), /plan complete does not read role: nothing changed/);
    // A whole-document write carries the readThrough of what it was built from: here each answer, which fits one page.
    const ticked = await command("progress-write", { progressText: checkedText, expectedRevision: first.revision, expectedProgressRevision: first.progressRevision,
      readThrough: first.readThrough });
    assert.equal(ticked.checked, 0);
    // A write's printed answer gives its revisions and readThrough, never the text: the read below shows what it saved.
    assert.equal(ticked.progressText, undefined);
    const proven = await command("write", { text: handProvenText, expectedRevision: ticked.revision, expectedProgressRevision: ticked.progressRevision,
      readThrough: ticked.readThrough });
    assert.equal(proven.checked, 2);
    // Through the installed helper too, Progress under a name the command does not read (text, the Plan's name) is
    // refused, never accepted empty; the control fields the helper adds are not the agent's.
    await assert.rejects(command("progress-write", { text: "# Progress\nKept nowhere.\n", expectedRevision: proven.revision,
      expectedProgressRevision: proven.progressRevision }), /plan progress-write does not read text: nothing changed\. It takes progressText, expectedRevision, expectedProgressRevision, readThrough\./u);
    assert.equal((await command("read")).progressText, checkedText);
    // A Junior chat's own review (one upgraded in flight) records Progress but leaves the plan active for its Review and Deslop.
    request = { schemaVersion: 8, status: "working", delivery: "accepted", stage: "review", followup: {}, mode: "junior", resolvedMode: "junior" };
    await assert.rejects(command("complete", { expectedRevision: proven.revision, expectedProgressRevision: proven.progressRevision }), /Only the plan's Review and Deslop completes a plan/);
    const reviewed = await command("progress-write", { progressText: withItemCoverage(handProvenText, `${checkedText}Review found no gaps.\n`),
      expectedRevision: proven.revision, expectedProgressRevision: proven.progressRevision, readThrough: proven.readThrough });
    assert.equal((await command("read")).status, "active");
    // The plan's Review and Deslop completes it.
    request = { schemaVersion: 8, status: "working", delivery: "accepted", stage: "review", planReview: true, followup: {}, mode: "auto", resolvedMode: "junior" };
    assert.equal((await command("complete", { expectedRevision: reviewed.revision, expectedProgressRevision: reviewed.progressRevision })).status, "completed");
    // A pass the person started on its own never reopens a plan, and says so.
    request = { schemaVersion: 8, status: "working", delivery: "accepted", resolvedMode: "senior", task: "deslop" };
    await assert.rejects(command("reopen", { expectedRevision: (await command("read")).revision }),
      /This turn runs Deslop, which the person started on its own, outside the plan, so it can update ticks, State lines and Progress but can't make, reopen or archive a plan/u);
    assert.equal(events.filter(event => event.reason === "work-plan-changed").length, 5);
    assert.deepEqual((await command("history")).history, [], "read-only commands finish even with stdin open");
    // There is no plan handoff to Senior any more (the owner, 22 Dec 2026): the helper refuses the operation.
    request = { schemaVersion: 8, status: "working", delivery: "accepted", mode: "junior", resolvedMode: "junior" };
    await assert.rejects(command("handoff"), /Use vibe64-helper plan --help\./u);
    // Nor an act handoff: every turn does what the person asked itself (the owner, 22 Dec 2026).
    assert.doesNotMatch(help, /act \(no input\)|plan act/u);
    request = { schemaVersion: 8, status: "working", delivery: "accepted", mode: "auto", resolvedMode: "junior",
      stage: "implementation", messageId: "request-1", turnId: "turn-1" };
    await assert.rejects(command("act"), /Use vibe64-helper plan --help\./u);
    const laterHead = await commit();
    metadata.delete("after_plan_base");
    request = { schemaVersion: 8, status: "working", delivery: "accepted", resolvedMode: "senior" };
    const reopened = await command("reopen", { expectedRevision: (await command("read")).revision,
      expectedProgressRevision: (await command("read")).progressRevision });
    assert.equal(metadata.get("after_plan_base"), laterHead, "a plan reopened with no base recorded records one");
    request = { schemaVersion: 8, status: "working", delivery: "accepted", resolvedMode: "junior" };
    const expectedProgress = "# Progress\n" + "native helper evidence 🙂\n".repeat(1200);
    await command("progress-write", { progressText: expectedProgress, expectedRevision: reopened.revision, expectedProgressRevision: reopened.progressRevision,
      readThrough: reopened.readThrough });
    let page = await command("read"); const readRevision = page.revision; const progressRevision = page.progressRevision;
    let allPlan = page.text; let allProgress = page.progressText;
    while (page.hasMore) {
      page = await command("read", { offset: page.nextOffset, expectedRevision: readRevision, expectedProgressRevision: progressRevision });
      allPlan += page.text; allProgress += page.progressText;
    }
    assert.equal(allPlan, (await readWorkPlan(f.context)).text);
    assert.equal(allProgress, expectedProgress, "The actual helper supplies companion beyond the first page before work/review");
    // A whole read gives the pair in one answer; a readThrough of an earlier pair is refused, naming the fix (23 Dec 2026:
    // a write needs only the current revisions, and a readThrough that is given is still checked).
    // all: true given as input reads as --all does: the pair in two files, their paths in the answer.
    const whole = await command("read", { all: true });
    assert.deepEqual([await readFile(whole.planFile, "utf8"), await readFile(whole.progressFile, "utf8"), whole.hasMore, whole.readThrough],
      [allPlan, allProgress, false, page.readThrough]);
    await assert.rejects(command("progress-write", { progressText: `${allProgress}Security found nothing.\n`, expectedRevision: readRevision,
      expectedProgressRevision: progressRevision, readThrough: reopened.readThrough }), /plan progress-write replaces the whole Progress, and its readThrough is not the current one's/u);
    await command("progress-write", { progressText: `${allProgress}Security found nothing.\n`, expectedRevision: readRevision,
      expectedProgressRevision: progressRevision, readThrough: page.readThrough });
    assert.equal((await readWorkPlan(f.context)).progressText, `${expectedProgress}Security found nothing.\n`, "read through, nothing is cut");

  } finally {
    await service.closeAllForSession(f.context.session.sessionId);
  }
});

test("upgrade uses explicit file completion rather than a successful-turn snapshot", () => {
  for (const status of ["drafting", "ready", "blocked", "implemented"]) {
    const text = `Status: ${status}\n# Existing\n- [ ] Unchanged evidence\n`;
    const saved = { messageId: "kept", status: "done", workPlan: { status: "implemented", text } };
    const result = upgradePlanSession({ metadata: { assistant_routing_request: JSON.stringify(saved) }, conversations: [],
      plans: [{ conversationId: "", originalOld: text, original: null }] });
    const request = JSON.parse(result.metadata.assistant_routing_request);
    assert.equal(request.workPlan.status, status === "implemented" ? "completed" : "active");
    assert.equal(request.workPlan.text.split("\n").slice(1).join("\n"), text.split("\n").slice(1).join("\n"));
    assert.equal(request.messageId, "kept");
  }
  assert.throws(() => upgradePlanSession({ metadata: {}, conversations: [], plans: [{ conversationId: "", originalOld: "Status: ready\nold", original: "Status: active\nnew" }] }), /different contents/);
});

test("stopped-service upgrade is read-only in preflight, backs up old plans and safely retries", async t => {
  const f = await fixture(t);
  // Plan history's upgrade runs on state from before 20261203-trusted-records, which kept a chat's record in
  // its folder.
  t.after(enterTrustedRecordsFormerPlace());
  const systemRoot = path.join(f.root, "system");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "project");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  await store.createSession({ sessionId: "plan-session", runtimeKind: "genesis" });
  const session = store.paths("plan-session").sessionRoot;
  const oldFile = path.join(session, "work-plan", "plan.md");
  const original = "Status: ready\n# Existing plan\n- [ ] Keep my evidence\n";
  await mkdir(path.dirname(oldFile), { recursive: true });
  await writeFile(oldFile, original);
  await store.createSession({ sessionId: "archived-plan", runtimeKind: "genesis" });
  await store.writeSessionConversation("archived-plan", "side", { providerConversationId: "native-side" });
  for (const scope of [store.paths("archived-plan").sessionRoot, path.join(store.paths("archived-plan").conversationsRoot, "side")]) {
    await mkdir(path.join(scope, "work-plan"), { recursive: true });
    await writeFile(path.join(scope, "work-plan", "plan.md"), original);
  }
  await store.writeStatus("archived-plan", VIBE64_SESSION_STATUS.ARCHIVED);
  await store.publishSessionArchive("archived-plan");
  const archiveFile = path.join(store.paths().archivedSessionsRoot, "archived-plan.tar.gz");
  const archiveBefore = await readFile(archiveFile);
  const backupRoot = path.join(systemRoot, "upgrades", "backups", "20260929-plan-history");
  const options = { systemRoot, backupRoot, report: () => {} };
  await upgradeAssistantPlans({ ...options, apply: false });
  assert.equal(await readFile(oldFile, "utf8"), original);
  assert.deepEqual(await readFile(archiveFile), archiveBefore);
  await assert.rejects(readFile(path.join(session, "plans", "current.md")), { code: "ENOENT" });
  await upgradeAssistantPlans({ ...options, apply: true });
  assert.equal(await readFile(path.join(session, "plans", "current.md"), "utf8"), original.replace("ready", "active"));
  await assert.rejects(readFile(oldFile), { code: "ENOENT" });
  assert.equal(await readFile(path.join(backupRoot, "before", path.relative(systemRoot, oldFile)), "utf8"), original);
  assert.deepEqual(await readFile(path.join(backupRoot, "before", path.relative(systemRoot, archiveFile))), archiveBefore);
  const exec = promisify(execFile);
  for (const scope of ["archived-plan", "archived-plan/conversations/side"]) {
    assert.equal((await exec("tar", ["-xOf", archiveFile, "./" + scope + "/plans/current.md"])).stdout, original.replace("ready", "active"));
  }
  assert.doesNotMatch((await exec("tar", ["-tzf", archiveFile])).stdout, /work-plan\/plan\.md/u);
  await upgradeAssistantPlans({ ...options, apply: true });
  assert.equal(await readFile(path.join(session, "plans", "current.md"), "utf8"), original.replace("ready", "active"));
});


test("paired progress writes preserve scope and explicit Senior completion rejects stale evidence", async t => {
  const f = await fixture(t);
  const first = await f.change("new", "senior", { text: openText });
  const updated = await f.change("progress-write", "junior", { progressText: withItemCoverage(openText, "# Progress\nActual focused evidence\n- still blocked: permission\n") });
  assert.equal(updated.text, first.text);
  assert.equal(updated.revision, first.revision);
  assert.notEqual(updated.progressRevision, first.progressRevision);
  await assert.rejects(manageWorkPlan(f.context, { operation: "complete", expectedRevision: first.revision,
    expectedProgressRevision: first.progressRevision }, "review"), { code: "vibe64_work_plan_progress_changed" });
  assert.equal((await readWorkPlan(f.context)).status, "active");
  await f.change("write", "review", { text: provenText });
  // This explicit command is the admitted Senior decision, not a server inference of a pass.
  const completed = await f.change("complete", "review");
  assert.equal(completed.status, "completed");
  assert.equal(completed.checked, 2);
  assert.equal(completed.progressText, updated.progressText);
});

test("a plan write whose text is missing, empty or under a name the operation does not read is refused, naming what it takes", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  await f.change("progress-write", "junior", { progressText: "# Progress\nThe supervisor is saved.\n" });
  const before = await readWorkPlan(f.context);
  // Each document has one name both ways: a read returns Progress as progressText and progress-write takes it so; text
  // is always the Plan. Progress sent as text (the name progress-write once took) is refused, naming progressText.
  for (const [operation, extra, refusal] of [
    ["progress-write", { text: "# Progress\nAccess is restricted.\n" }, /^plan progress-write does not read text: nothing changed\. It takes progressText, expectedRevision, expectedProgressRevision, readThrough\.$/u],
    ["progress-write", {}, /^plan progress-write takes the whole new Progress as progressText, a string that is not empty: nothing changed\.$/u],
    ["progress-write", { progressText: null }, /takes the whole new Progress as progressText/u],
    ["progress-write", { progressText: ["# Progress"] }, /takes the whole new Progress as progressText/u],
    ["progress-write", { progressText: " \n" }, /takes the whole new Progress as progressText/u],
    ["write", { planText: provenText }, /^plan write does not read planText: nothing changed\. It takes text, expectedRevision, expectedProgressRevision, readThrough\.$/u],
    ["write", { text: "" }, /^plan write takes the whole new Plan as text, a string that is not empty: nothing changed\.$/u]
  ]) {
    await assert.rejects(f.change(operation, "junior", extra), (error) => {
      assert.match(error.message, refusal, `${operation} ${JSON.stringify(extra)}`);
      assert.ok(["vibe64_command_input_unread", "vibe64_work_plan_text_required"].includes(error.code), error.code);
      return true;
    });
  }
  await assert.rejects(manageWorkPlan(f.context, { operation: "read", progressOffset: 10 }, "junior"),
    { code: "vibe64_command_input_unread", message: /^plan read does not read progressOffset: nothing changed\. It takes offset, limit, all, expectedRevision, expectedProgressRevision, archiveId, queueId\.$/u });
  const after = await readWorkPlan(f.context);
  assert.deepEqual([after.text, after.progressText, after.progressRevision], [before.text, before.progressText, before.progressRevision]);
  assert.notEqual(after.progressRevision, createHash("sha256").update("").digest("hex"), "never the empty Progress");
  assert.match(workPlanInstructions(), /progress-write takes the whole new Progress as progressText, the name a read returns it under; text is always the Plan/u);
});

test("archive replacement and reopen retain one exact pair and start replacement progress fresh", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  await f.change("progress-write", "junior", { progressText: "# Progress\nOld evidence 🙂\n" });
  const old = await readWorkPlan(f.context);
  const replacement = await f.change("new", "senior", { text: "# Next scope\n- [ ] Verify next requirement", archiveCurrent: true });
  assert.equal(replacement.progressText, "# Progress\n\n");
  const archived = await readWorkPlanPage(f.context, { archiveId: old.artifactRevision });
  assert.equal(archived.text, old.text);
  assert.equal(archived.progressText, old.progressText);
  await f.change("reopen", "senior", { archiveId: old.artifactRevision, archiveCurrent: true });
  assert.equal((await readWorkPlan(f.context)).progressText, old.progressText);
  await f.change("progress-write", "junior", { progressText: "# Progress\nDifferent evidence\n" });
  const next = await readWorkPlan(f.context);
  assert.equal(next.revision, old.revision);
  assert.notEqual(next.artifactRevision, old.artifactRevision);
  await f.change("archive");
  assert.equal((await readWorkPlanPage(f.context, { archiveId: next.artifactRevision })).progressText, next.progressText);
  assert.equal((await planHistory(f.context)).some(item => item.id === old.artifactRevision), false, "Original reopen moved the old pair out of History");
});

test("paired pages preserve full Unicode and reject progress replacement without changing scope", async t => {
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  await f.change("progress-write", "junior", { progressText: "# Progress\n" + "🙂 actual evidence\n".repeat(2000) });
  const expected = await readWorkPlan(f.context);
  let page = await readWorkPlanPage(f.context, { limit: 100 });
  const first = page;
  let plan = page.text; let progress = page.progressText;
  while (page.hasMore) {
    page = await readWorkPlanPage(f.context, { offset: page.nextOffset, limit: 100,
      expectedRevision: first.revision, expectedProgressRevision: first.progressRevision });
    assert.ok(Array.from(page.text).length + Array.from(page.progressText).length <= 100);
    plan += page.text; progress += page.progressText;
  }
  assert.equal(plan, expected.text); assert.equal(progress, expected.progressText);
  await f.change("progress-write", "junior", { progressText: "# Progress\nChanged evidence" });
  await assert.rejects(readWorkPlanPage(f.context, { offset: first.nextOffset, limit: 100,
    expectedRevision: first.revision, expectedProgressRevision: first.progressRevision }), { code: "vibe64_work_plan_read_changed" });
});

test("full paired agent reads retain detailed implementation instructions beyond the first page", async t => {
  const f = await fixture(t);
  const text = "# Reporting\nUser-friendly summary\n- [ ] Prove privacy\n## Technical details\n" +
    "Follow the existing authorization owner and verify foreign access.\n".repeat(350) +
    "Final implementation constraint: never bypass account isolation.";
  await f.change("new", "senior", { text });
  await f.change("progress-write", "junior", { progressText: "# Progress\nAcceptance remains open." });
  const expected = await readWorkPlan(f.context);
  let page = await readWorkPlanPage(f.context, { limit: 16000 });
  const first = page;
  assert.equal(page.hasMore, true);
  assert.equal(page.text.includes("Final implementation constraint"), false);
  let plan = page.text; let progress = page.progressText;
  while (page.hasMore) {
    page = await readWorkPlanPage(f.context, { offset: page.nextOffset, limit: 16000,
      expectedRevision: first.revision, expectedProgressRevision: first.progressRevision });
    plan += page.text; progress += page.progressText;
  }
  assert.equal(plan, expected.text);
  assert.equal(progress, expected.progressText);
  assert.match(plan, /Final implementation constraint: never bypass account isolation\./);
  assert.deepEqual(await readWorkPlan(f.context), expected, "Presentation/read changes never rewrite Plan");
  assert.match(workPlanInstructions(), /MUST read and follow the complete technical section/);
  assert.match(workPlanInstructions(), /Read BOTH text and progressText whole before working \(vibe64-helper plan read --all and both its files, or every page\)/);
  assert.match(workPlanInstructions(), /Update checklist ticks with write as you go/);
  assert.doesNotMatch(workPlanInstructions(), /Do not tick it/);
});

test("offline pair conversion preserves exact legacy Markdown identities timestamps and inline evidence", () => {
  const text = "Status: completed\n# Frozen\n- [x] Original evidence remains inline 🙂\n";
  const id = createHash("sha256").update(text).digest("hex");
  const archivedAt = "2026-09-29T13:22:41.000Z";
  const original = [{ name: "current.md", text }, { name: "archive/" + id + ".md", text, archivedAt }];
  const copy = structuredClone(original);
  const changes = planProgressUpgradeChanges(original);
  assert.deepEqual(original, copy, "Preflight does not mutate its inputs");
  const after = new Map(original.map(file => [file.name, file]));
  for (const patch of changes) patch.text === null ? after.delete(patch.name) : after.set(patch.name, patch);
  assert.equal(after.get("plan/" + id + ".md").text, text);
  const record = JSON.parse(after.get("archive/" + id + ".json").text);
  assert.equal(record.planRevision, id); assert.equal(record.progressRevision, null);
  assert.equal(record.archivedAt, archivedAt); assert.equal(record.legacyArchive, true);
  assert.deepEqual(planProgressUpgradeChanges([...after.values()]), [], "Converted format retry is unchanged");
  assert.throws(() => planProgressUpgradeChanges([{ name: "archive/" + id + ".md", text: text + "changed", archivedAt }]), /differs/);
  assert.throws(() => planProgressUpgradeChanges([{ name: "current.json", text: "{}" }]), /binding/);
});


test("actual paired offline publisher is read-only then backs up complete current and archived evidence before interrupted retry", async t => {
  const f = await fixture(t);
  // Plan history's upgrade runs on state from before 20261203-trusted-records, which kept a chat's record in
  // its folder.
  t.after(enterTrustedRecordsFormerPlace());
  const systemRoot = path.join(f.root, "system");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "project");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const original = "Status: active\n# Original\n- [ ] Scope stays exact\n\nOld inline verification evidence 🙂\n";
  const id = createHash("sha256").update(original).digest("hex");
  await store.createSession({ sessionId: "plan-session", runtimeKind: "genesis" });
  await store.createSession({ sessionId: "archived-plan", runtimeKind: "genesis" });
  await store.writeSessionConversation("archived-plan", "side", { providerConversationId: "native-side" });
  const scopes = [store.paths("plan-session").sessionRoot, store.paths("archived-plan").sessionRoot,
    path.join(store.paths("archived-plan").conversationsRoot, "side")];
  for (const scope of scopes) {
    await mkdir(path.join(scope, "plans", "archive"), { recursive: true });
    await writeFile(path.join(scope, "plans", "current.md"), original);
    await writeFile(path.join(scope, "plans", "archive", id + ".md"), original);
  }
  await store.writeStatus("archived-plan", VIBE64_SESSION_STATUS.ARCHIVED);
  await store.publishSessionArchive("archived-plan");
  const archiveFile = path.join(store.paths().archivedSessionsRoot, "archived-plan.tar.gz");
  const archiveBefore = await readFile(archiveFile);
  const file = path.join(scopes[0], "plans", "current.md");
  const backupRoot = path.join(systemRoot, "upgrades", "backups", "20261008-plan-progress");
  const options = { systemRoot, backupRoot, report: () => {} };
  await upgradePlanProgress({ ...options, apply: false });
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual(await readFile(archiveFile), archiveBefore);
  await assert.rejects(readFile(path.join(backupRoot, "manifest.json")), { code: "ENOENT" });
  let interrupted = false;
  await assert.rejects(upgradePlanProgress({ ...options, apply: true, report(_level, message) {
    if (!interrupted && message.startsWith("Published state:")) { interrupted = true; throw new Error("controlled publication interruption"); }
  } }), /controlled publication interruption/);
  assert.equal(await readFile(path.join(backupRoot, "before", path.relative(systemRoot, file)), "utf8"), original);
  assert.deepEqual(await readFile(path.join(backupRoot, "before", path.relative(systemRoot, archiveFile))), archiveBefore);
  const manifestBeforeRetry = await readFile(path.join(backupRoot, "manifest.json"));
  await upgradePlanProgress({ ...options, apply: true });
  assert.deepEqual(await readFile(path.join(backupRoot, "manifest.json")), manifestBeforeRetry);
  const current = await readWorkPlan({ runtime: { store }, session: { sessionId: "plan-session" } });
  assert.equal(current.text, original); assert.equal(current.progressText, null);
  assert.equal(current.revision, id);
  assert.equal((await planHistory({ runtime: { store }, session: { sessionId: "plan-session" } }))[0].id, id);
  const exec = promisify(execFile);
  for (const scope of ["archived-plan", "archived-plan/conversations/side"]) {
    assert.equal((await exec("tar", ["-xOf", archiveFile, "./" + scope + "/plans/plan/" + id + ".md"])).stdout, original);
    const saved = JSON.parse((await exec("tar", ["-xOf", archiveFile, "./" + scope + "/plans/archive/" + id + ".json"])).stdout);
    assert.equal(saved.planRevision, id); assert.equal(saved.progressRevision, null); assert.equal(saved.legacyArchive, true);
  }
  await upgradePlanProgress({ ...options, apply: true });
  assert.equal((await readWorkPlan({ runtime: { store }, session: { sessionId: "plan-session" } })).text, original);
});


test("legacy current and archived plans remain exact read-only documents until the explicit pair upgrade", async t => {
  const f = await fixture(t);
  const currentText = "# Existing plan\nStatus: active\n\n- [x] Original recorded acceptance\n\nExact inline evidence stays here.\n";
  const archivedText = currentText.replace("Status: active", "Status: completed");
  const currentPath = workPlanPath(f.context);
  const planRoot = path.dirname(currentPath);
  const archiveId = createHash("sha256").update(archivedText).digest("hex");
  const archivePath = path.join(planRoot, "archive", `${archiveId}.md`);
  await mkdir(path.dirname(archivePath), { recursive: true, mode: 0o700 });
  await writeFile(currentPath, currentText, { mode: 0o600 });
  await writeFile(archivePath, archivedText, { mode: 0o600 });
  const snapshot = async filePath => {
    const info = await lstat(filePath);
    return { bytes: await readFile(filePath), ino: info.ino, mode: info.mode, mtimeMs: info.mtimeMs };
  };
  const beforeCurrent = await snapshot(currentPath);
  const beforeArchive = await snapshot(archivePath);
  assert.equal((await readWorkPlan(f.context)).text, currentText);
  const page = await readWorkPlanPage(f.context);
  assert.equal(page.text, currentText);
  assert.equal(page.progressAvailable, false);
  assert.equal(page.progressText, "");
  const history = await planHistory(f.context);
  assert.equal(history.length, 1);
  assert.equal(history[0].id, archiveId);
  const oldPage = await readWorkPlanPage(f.context, { archiveId });
  assert.equal(oldPage.text, archivedText);
  assert.equal(oldPage.progressAvailable, false);
  await assert.rejects(f.change("progress-write", "junior", { progressText: "# Progress\n" }), /stopped-service plan-progress upgrade/);
  assert.deepEqual(await snapshot(currentPath), beforeCurrent);
  assert.deepEqual(await snapshot(archivePath), beforeArchive);
  for (const name of ["current.json", "plan", "progress", path.join("archive", `${archiveId}.json`)]) {
    await assert.rejects(lstat(path.join(planRoot, name)), { code: "ENOENT" });
  }
});


test("direct pair readers hold the original per-path queue until referenced documents are consumed before cleanup", async t => {
  for (const reader of ["current", "page", "history"]) {
    const f = await fixture(t);
    await f.change("new", "senior", { text: openText });
    await f.change("progress-write", "junior", { progressText: `# Progress\nRetained ${reader} evidence\n` });
    const saved = await readWorkPlan(f.context);
    if (reader === "history") {
      await f.change("archive");
      await f.change("new", "senior", { text: "# Replacement\n- [ ] Current requirement\n" });
    }
    const current = await readWorkPlan(f.context);
    const directory = path.dirname(workPlanPath(f.context));
    const recordPath = reader === "history"
      ? path.join(directory, "archive", saved.artifactRevision + ".json")
      : path.join(directory, "current.json");
    const recordText = await readFile(recordPath, "utf8");
    // History keeps an unchanged archive's summaries; a changed archive folder
    // and a newer record time make this reader read the record again, as its
    // first read does.
    if (reader === "history") {
      await utimes(recordPath, new Date(), new Date(Date.now() + 1000));
      await utimes(path.dirname(recordPath), new Date(), new Date(Date.now() + 1000));
    }
    const probe = await open(recordPath, "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const originalRead = prototype.readFile;
    let started;
    const reached = new Promise(resolve => { started = resolve; });
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let captured = false;
    const mock = t.mock.method(prototype, "readFile", async function(...args) {
      const value = await originalRead.apply(this, args);
      if (!captured && value === recordText) {
        captured = true;
        started();
        await held;
      }
      return value;
    });
    let reading;
    let writing;
    try {
      reading = reader === "current" ? readWorkPlan(f.context)
        : reader === "page" ? readWorkPlanPage(f.context) : planHistory(f.context);
      await reached;
      let enteredMutation = false;
      writing = manageWorkPlan(f.context, {
        get operation() { enteredMutation = true; return "progress-write"; },
        expectedRevision: current.revision, expectedProgressRevision: current.progressRevision,
        progressText: `# Progress\nNew ${reader} evidence\n`
      }, "junior");
      // Drain the original catch().then() scheduling without releasing the held file read.
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(enteredMutation, false, "The queued mutation must not enter while an earlier reader holds captured references");
      release();
      const result = await reading;
      await writing;
      assert.equal(reader === "history" ? result[0].progressRevision : result.progressRevision, saved.progressRevision);
      if (reader !== "history") assert.equal(result.progressText, saved.progressText);
      const superseded = path.join(directory, "progress", current.progressRevision + ".md");
      await assert.rejects(lstat(superseded), { code: "ENOENT" });
      if (reader === "history") {
        assert.equal(await readFile(path.join(directory, "progress", saved.progressRevision + ".md"), "utf8"), saved.progressText,
          "Cleanup retains actual archived evidence rather than keeping every intermediate update");
      }
    } finally {
      release();
      await Promise.allSettled([reading, writing].filter(Boolean));
      mock.mock.restore();
    }
  }
});

// Root's reads ignore file permissions, so EACCES cannot be made in a root run. The runs that cover these tests run as a
// non-root account: the test machines (their `vibe64` user) in the whole run's server shards, and the server shards of
// the verification workflow's `public-server-tests` job on a GitHub runner.
const ROOT_READS_EVERY_FILE = "root reads every file, so no file is unreadable here; the test machines' server shards (user vibe64) " +
  "and the verification workflow's public-server-tests job run it as a non-root account";

// A plan file Vibe64 cannot read (on 24 Nov 2026 a hosted session's plans/archive record belonged to another
// account, so every plan command failed with EACCES) is named, with what to do, and the plan keeps working.
test("an archived plan Vibe64 cannot read is named and left out of History, and plans still change without retiring what it may reference", async t => {
  if (process.getuid?.() === 0) return t.skip(ROOT_READS_EVERY_FILE);
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  await f.change("progress-write", "junior", { progressText: "# Progress\nFirst evidence\n" });
  const first = await readWorkPlan(f.context);
  await f.change("archive");
  await f.change("new", "senior", { text: "# Second plan\n- [ ] Second requirement\n" });
  await f.change("archive");
  await f.change("new", "senior", { text: "# Current plan\n- [ ] Current requirement\n" });
  const directory = path.dirname(workPlanPath(f.context));
  const firstRecord = path.join(directory, "archive", first.artifactRevision + ".json");
  await chmod(firstRecord, 0o000);
  t.after(() => chmod(firstRecord, 0o600).catch(() => {}));
  // History is kept while its archive folder is unchanged; a change there (here only its time) checks each archived
  // plan's files again.
  await utimes(path.dirname(firstRecord), new Date(), new Date(Date.now() + 1000));

  const history = await manageWorkPlan(f.context, { operation: "history" }, "user");
  assert.deepEqual(history.history.map(item => item.title), ["Second plan"]);
  assert.equal(history.planFileProblems.length, 1);
  assert.equal(history.planFileProblems[0].path, firstRecord);
  assert.match(history.planFileProblems[0].problem, /not allowed to read it/);
  assert.ok(history.warning.includes(firstRecord), "the warning names the file");
  assert.match(history.warning, /The current plan and the rest of Plan history still work/);

  const page = await readWorkPlanPage(f.context);
  assert.equal(page.title, "Current plan");
  assert.deepEqual(page.history.map(item => item.title), ["Second plan"]);
  assert.equal(page.planFileProblems[0].path, firstRecord);
  assert.equal((await readWorkPlanPage(f.context, { summary: true })).planFileProblems[0].path, firstRecord);

  // Writes still work, and cleanup keeps the documents the unreadable archive may still reference.
  const written = await f.change("progress-write", "junior", { progressText: "# Progress\nCurrent evidence\n" });
  assert.equal(written.progressText, "# Progress\nCurrent evidence\n");
  assert.equal(written.planFileProblems[0].path, firstRecord);
  await f.change("archive");
  await f.change("new", "senior", { text: "# Fourth plan\n- [ ] Fourth requirement\n" });

  await chmod(firstRecord, 0o600);
  assert.deepEqual((await planHistory(f.context)).map(item => item.title).sort(), ["Current plan", "Reporting tree", "Second plan"]);
  const restored = await readWorkPlanPage(f.context, { archiveId: first.artifactRevision });
  assert.equal(restored.progressText, "# Progress\nFirst evidence\n", "the unreadable archive's documents were kept");
  assert.equal(restored.planFileProblems, undefined);
});

test("cleanup keeps a stray or unreadable file among plan documents, names it, and the plan still changes", async t => {
  if (process.getuid?.() === 0) return t.skip(ROOT_READS_EVERY_FILE);
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  const directory = path.dirname(workPlanPath(f.context));
  const stray = path.join(directory, "plan", "notes.txt");
  await writeFile(stray, "kept\n");
  const unreadable = path.join(directory, "progress", "f".repeat(64) + ".md");
  await mkdir(path.dirname(unreadable), { recursive: true });
  await writeFile(unreadable, "# Progress\nSomeone else's\n", { mode: 0o000 });
  t.after(() => chmod(unreadable, 0o600).catch(() => {}));

  // A progress-write retires only what it replaced; the sweep of both folders comes with the next archive.
  const written = await f.change("progress-write", "junior", { progressText: "# Progress\nKept going\n" });
  assert.equal(written.progressText, "# Progress\nKept going\n");
  assert.equal(written.planFileProblems, undefined, "a progress-write reads no other document");
  const archived = await f.change("archive");
  assert.deepEqual(archived.planFileProblems.map(problem => problem.path).sort(), [unreadable, stray].sort());
  assert.ok(archived.warning.includes(stray) && archived.warning.includes(unreadable), "the warning names both files");
  assert.equal(await readFile(stray, "utf8"), "kept\n");
  await chmod(unreadable, 0o600);
  assert.equal(await readFile(unreadable, "utf8"), "# Progress\nSomeone else's\n", "the unreadable document was kept");
});

test("a current plan Vibe64 cannot read is refused with its file named and what to do", async t => {
  if (process.getuid?.() === 0) return t.skip(ROOT_READS_EVERY_FILE);
  const f = await fixture(t);
  await f.change("new", "senior", { text: openText });
  await f.change("archive");
  await f.change("new", "senior", { text: "# Current plan\n- [ ] Current requirement\n" });
  const current = path.join(path.dirname(workPlanPath(f.context)), "current.json");
  await chmod(current, 0o000);
  t.after(() => chmod(current, 0o600).catch(() => {}));
  const refused = await readWorkPlanPage(f.context).then(() => null, error => error);
  assert.equal(refused?.code, "vibe64_work_plan_file_unreadable");
  assert.equal(refused.status, 409);
  assert.ok(refused.message.includes(current), "the refusal names the file");
  assert.match(refused.message, /not allowed to read it/);
  assert.equal(refused.params?.path, current);
  assert.deepEqual((await planHistory(f.context)).map(item => item.title), ["Reporting tree"], "History still works");
});

// A whole read is one command: every guidance that says to read all of Plan and Progress names plan read --all, never
// only "every page" (a 225 KB plan took 377 page reads).
test("every guidance that asks for the whole Plan and Progress names vibe64-helper plan read --all", () => {
  const guidance = {
    "plan guidance": workPlanInstructions(),
    "a queued plan's start": QUEUED_START_INSTRUCTIONS,
    "the plan's Review and Deslop": assistantPlanReviewMessage(),
    "the Master pass's review": assistantPlanReviewMessage({ masterPass: true }),
    "the workflow": assistantWorkflowInstructions({ stage: "implementation", status: "working" })
  };
  for (const [name, text] of Object.entries(guidance)) {
    assert.match(text, /vibe64-helper plan read --all/u, name);
    assert.doesNotMatch(text, /Read (every page|all pages) of BOTH/u, name);
  }
});
