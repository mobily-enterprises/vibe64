import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import {
  manageWorkPlan, readWorkPlan, readWorkPlanPage, writeItemCheck
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PAGE_LIMIT } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";
import { workPlanItems } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

// A read returns Plan and Progress in pages. An agent that rewrote Progress from the first page alone cut the tail
// of its Review section, and nothing refused it: the revisions it sent were current. Since 23 Dec 2026 a write needs
// only the current revisions (a 225 KB plan took 377 page reads before every tick): readThrough is optional, a given
// one is still checked, and plan read --all returns the whole pair in one answer.
const PLAN = "# Contact moves\n\n- [~] Move the contact\n- [ ] Prove the move\n";
const REVIEW = "# Progress\n\n## Review\n" + "- A review finding a later pass must keep.\n".repeat(420) + "Review tail: the last finding.\n";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-read-through-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "read-through-session";
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  // The agent's plan command: its whole-document writes need the read's readThrough.
  const agent = (input) => manageWorkPlan(context, input, "junior", { agent: true });
  const readAll = async () => {
    let page = await readWorkPlanPage(context, { limit: 16000 });
    const paired = { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
    let [text, progressText] = [page.text, page.progressText];
    while (page.hasMore) {
      page = await readWorkPlanPage(context, { offset: page.nextOffset, limit: 16000, ...paired });
      text += page.text; progressText += page.progressText;
    }
    return { pair: { ...paired, readThrough: page.readThrough }, text, progressText };
  };
  return { context, agent, readAll };
}

test("a whole Plan or Progress written with a readThrough that is not the current pair's is refused, naming the fix, and nothing is cut", async (t) => {
  const f = await fixture(t);
  await manageWorkPlan(f.context, { operation: "new", text: PLAN }, "senior");
  const empty = await f.readAll();
  await f.agent({ operation: "progress-write", progressText: REVIEW, ...empty.pair });
  const first = await readWorkPlanPage(f.context, { limit: 16000 });
  assert.equal(first.hasMore, true);
  assert.equal(first.readThrough, undefined, "only the last page proves a read went to the end");
  // A readThrough of an earlier pair, sent with the current revisions.
  const fromFirstPage = { expectedRevision: first.revision, expectedProgressRevision: first.progressRevision, readThrough: empty.pair.readThrough };
  const refused = { code: "vibe64_work_plan_read_through_required",
    message: /replaces the whole Progress, and its readThrough is not the current one's.*read Plan and Progress again \(vibe64-helper plan read --all\).*Nothing changed\./u };
  await assert.rejects(f.agent({ operation: "progress-write", progressText: `${first.progressText}\n## Security\nNo findings.\n`, ...fromFirstPage }),
    refused, "a stale readThrough is refused");
  await assert.rejects(f.agent({ operation: "write", text: first.text.replace("- [ ] Prove", "- [~] Prove"), ...fromFirstPage }),
    { code: "vibe64_work_plan_read_through_required", message: /replaces the whole Plan/u });
  assert.equal((await readWorkPlan(f.context)).progressText, REVIEW, "the refused writes kept every line");

  // Read through, the same write keeps the tail; its answer lets the writer write again without another read.
  assert.ok(empty.pair.readThrough, "a read that fits one page is read through");
  const whole = await f.readAll();
  assert.equal(whole.progressText, REVIEW);
  const security = `${whole.progressText}\n## Security\nNo findings.\n`;
  const written = await f.agent({ operation: "progress-write", progressText: security, ...whole.pair });
  assert.equal(written.hasMore, false, "a write's answer is a 20 KB page, which holds this pair whole");
  assert.ok(written.readThrough);
  const ticked = await f.agent({ operation: "write", text: whole.text.replace("- [ ] Prove", "- [~] Prove"),
    expectedRevision: written.revision, expectedProgressRevision: written.progressRevision, readThrough: written.readThrough });
  assert.equal((await readWorkPlan(f.context)).progressText, security);
  assert.match((await readWorkPlan(f.context)).text, /- \[~\] Prove the move/u);
  // A readThrough from before other writes is stale with its revisions: refused, as any stale write is (the Plan
  // write came last, so the Plan's revision is the first to differ).
  await assert.rejects(f.agent({ operation: "progress-write", progressText: `${security}Later.\n`, ...whole.pair }), { code: "vibe64_work_plan_changed" });
  await assert.rejects(f.agent({ operation: "progress-write", progressText: `${security}Later.\n`, ...whole.pair, expectedRevision: ticked.revision }),
    { code: "vibe64_work_plan_progress_changed" });
  assert.notEqual(ticked.readThrough, written.readThrough, "each pair has its own readThrough");
});

// A plan over 20 KB: its first page holds the Plan alone, so a Progress written from that page alone is empty, or has
// only what the writer added. Without a readThrough, a new Progress that drops a heading the current one has is refused,
// naming it, and the writer hears to read the whole pair with read --all.
test("a progress-write without readThrough that drops a ## heading of the current Progress is refused, naming it; one keeping every heading is written", async (t) => {
  const f = await fixture(t);
  const bigPlan = PLAN + "\n## Technical details\n\n" + "- The contact moves with its history, its notes and its owner.\n".repeat(400);
  await manageWorkPlan(f.context, { operation: "new", text: bigPlan }, "senior");
  const start = await readWorkPlan(f.context);
  const progress = `${REVIEW}\n## Security\n\nNo findings.\n`;
  await f.agent({ operation: "progress-write", progressText: progress, expectedRevision: start.revision, expectedProgressRevision: start.progressRevision });
  const first = await readWorkPlanPage(f.context);
  assert.ok(Buffer.byteLength(bigPlan) > 20 * 1024 && first.hasMore && first.progressText === "", "page 1 holds only the Plan");
  const pair = { expectedRevision: first.revision, expectedProgressRevision: first.progressRevision };
  for (const progressText of [`${first.progressText}## Security\n\nNo findings, again.\n`, "# Progress\n\nPart 2 is next.\n"]) {
    await assert.rejects(f.agent({ operation: "progress-write", progressText, ...pair }), {
      code: "vibe64_work_plan_progress_heading_dropped",
      message: /drops “## Review”.*vibe64-helper plan read --all.*Nothing changed\./su
    });
  }
  assert.equal((await readWorkPlan(f.context)).progressText, progress, "the refused writes kept every line");
  const kept = `${progress}\n## Next\n\nPart 2.\n`;
  await f.agent({ operation: "progress-write", progressText: kept, ...pair });
  assert.equal((await readWorkPlan(f.context)).progressText, kept);
});

// The Master pass review (23 Dec 2026): with readThrough optional, a Plan over 20 KB written back from its first page
// alone went through and dropped its later items and Technical details, and a Progress whose ## Review ran past the first
// page lost that section's tail though every heading stayed. Without a readThrough, a write that drops a line no first
// page shows is refused, naming it and the fix; one that keeps them all (ticks and State lines may change anywhere) is
// written, and Vibe64's own writes are not the agent's, so nothing checks them.
const BIG_PLAN = PLAN + "\n## Technical details\n\n" + "- The contact moves with its history, its notes and its owner.\n".repeat(400);
const unreadDropped = (document, line) => ({
  code: "vibe64_work_plan_unread_dropped",
  message: new RegExp(`^plan ${document === "Plan" ? "write" : "progress-write"} replaces the whole ${document}, and this one drops \\d+ lines? ` +
    `that only a later page of a read holds.*“${line.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}”.*read the rest first \\(vibe64-helper plan read --all\\).*` +
    "give the readThrough that read answers.*Nothing changed\\.$", "su")
});

test("a whole Plan written without readThrough from its first page alone is refused, naming what it drops; one keeping it all is written", async (t) => {
  const f = await fixture(t);
  await manageWorkPlan(f.context, { operation: "new", text: BIG_PLAN }, "senior");
  const first = await readWorkPlanPage(f.context);
  assert.ok(first.hasMore && Buffer.byteLength(BIG_PLAN) > 20 * 1024, "the Plan runs past its first page");
  const pair = { expectedRevision: first.revision, expectedProgressRevision: first.progressRevision };
  await assert.rejects(f.agent({ operation: "write", text: first.text.replace("- [ ] Prove", "- [~] Prove"), ...pair }),
    unreadDropped("Plan", "- The contact moves with its history, its notes and its owner."));
  const before = await readWorkPlan(f.context);
  assert.equal(before.text, `Status: active\n${BIG_PLAN.trim()}\n`, "the refused write kept every line");
  // The whole Plan with a tick, and no readThrough: nothing is dropped, so it is written as before.
  await f.agent({ operation: "write", text: before.text.replace("- [ ] Prove", "- [~] Prove"), ...pair });
  const ticked = await readWorkPlan(f.context);
  assert.equal(ticked.text, before.text.replace("- [ ] Prove", "- [~] Prove"));
  // Vibe64's own write (no agent option) is not checked.
  await manageWorkPlan(f.context, { operation: "write", text: first.text, expectedRevision: ticked.revision,
    expectedProgressRevision: ticked.progressRevision }, "senior");
  assert.equal((await readWorkPlan(f.context)).text, `Status: active\n${first.text.replace(/^Status: .*\n/u, "").trim()}\n`);
});

test("a whole Progress written without readThrough from a first page that cuts its ## Review is refused, naming the tail; one keeping it is written", async (t) => {
  const f = await fixture(t);
  await manageWorkPlan(f.context, { operation: "new", text: PLAN }, "senior");
  const review = "# Progress\n\n## Review\n" + "- A review finding a later pass must keep.\n".repeat(600) + "Review tail: the last finding.\n";
  const start = await readWorkPlan(f.context);
  await f.agent({ operation: "progress-write", progressText: review, expectedRevision: start.revision, expectedProgressRevision: start.progressRevision });
  const first = await readWorkPlanPage(f.context);
  assert.ok(first.hasMore && first.progressText.includes("## Review") && !first.progressText.includes("Review tail"),
    "the first page holds ## Review but not its tail");
  const pair = { expectedRevision: first.revision, expectedProgressRevision: first.progressRevision };
  await assert.rejects(f.agent({ operation: "progress-write", progressText: `${first.progressText}\n## Security\nNo findings.\n`, ...pair }),
    unreadDropped("Progress", "Review tail: the last finding."));
  assert.equal((await readWorkPlan(f.context)).progressText, review, "the refused write kept every line");
  const kept = `${review}\n## Security\nNo findings.\n`;
  await f.agent({ operation: "progress-write", progressText: kept, ...pair });
  assert.equal((await readWorkPlan(f.context)).progressText, kept);
});

// A Review's reread (23 Dec 2026): the guard above counted every line ending within PAGE_LIMIT characters
// as seen, but the plan command prints a shorter first page once its whole answer would pass 28,000 characters, and a
// big plan's first page also carries its item checks, history and pass counts. A Progress written from that printed
// page, dropping only the lines between its end and PAGE_LIMIT, went through. The agent's real command, against the
// session command service, prints that page; the guard counts as seen only what it printed.
async function printedFirstPage(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-printed-page-"));
  // One hook, in the order that matters: the socket server and the command service close first, and only then is the
  // folder they write in removed (hooks run in the order they were added).
  const closers = [];
  t.after(async () => {
    try {
      for (const close of closers.reverse()) await close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const sessionId = "printed-page-session";
  const sessionRoot = path.join(root, sessionId);
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const paths = () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") });
  const context = { session: { sessionId }, runtime: { store: { paths } } };
  const store = { paths, readMetadataValue: async () => undefined, writeMetadataValue: async () => {},
    readSessionSourceDescriptor: async () => ({ sessionId,
      metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" } }) };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger, project: {
    createSessionStore: async () => store, readCurrentProject: async () => ({ slug: "project", projectRoot: root }),
    runInProjectContext: async (_slug, callback) => callback()
  }, publishSessionChanged: async () => {}, startPlan: async () => ({ ok: true, state: "building", started: true }) });
  closers.push(() => service.closeAllForSession(sessionId));
  await service.bindSession(sessionId, { wrapperHostDir: path.join(root, "commands") });
  // The agent's plan command, its control answered by the session command service itself.
  const socketPath = path.join(root, "control.sock");
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const { token: _token, sessionId: _session, generationId: _generation, ...input } = JSON.parse(body);
      const answer = await service.managePlan(sessionId, input).catch((error) => ({ ok: false, error: error.message }));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  closers.push(() => new Promise((resolve) => { server.close(resolve); }));
  const helper = path.join(root, "vibe64-plan.mjs");
  await writeFile(helper, planCommandSource("VIBE64_TEST_PLAN_CONTROL", ""));
  const run = (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH,
      VIBE64_TEST_PLAN_CONTROL: JSON.stringify({ socketPath, token: "token-1", sessionId, generationId: "generation-1" }) } });
    let [stdout, stderr] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
    child.stdin.end(input);
  });
  return { context, run };
}

// Ten items, each with a failing check whose reason quotes the failure: the first page's itemChecks print about 10,000
// characters before the text.
const CHECKED_PLAN = "# Ledger checks\n\n" + Array.from({ length: 10 }, (_, index) =>
  `- [~] ${index + 1}. Keep part ${index + 1} of the ledger in order\n  Tests: \`tests/server/ledger${index + 1}.test.js\`\n`).join("");
const FAILURE = "not ok 3 - a change re-checks every total it touches: expected 1240.50 to equal 1240.05 (the entry's amount, " +
  "date and account as entered). ".repeat(20);
const FINDINGS = "# Progress\n\n## Review\n" + Array.from({ length: 420 }, (_, index) =>
  `- Finding ${index + 1}: the ledger keeps entry ${index + 1}'s amount, date and account.\n`).join("");

test("a Progress written without readThrough from the first page the plan command printed, dropping lines before 20 KB, is refused; one keeping them is written", async (t) => {
  const f = await printedFirstPage(t);
  await manageWorkPlan(f.context, { operation: "new", text: CHECKED_PLAN }, "senior");
  const start = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "progress-write", progressText: FINDINGS, expectedRevision: start.revision,
    expectedProgressRevision: start.progressRevision }, "senior");
  for (const [index, entry] of workPlanItems(start.text).items.entries()) {
    await writeItemCheck(f.context, { item: index + 1, title: entry.title, files: entry.tests?.files || [], passed: false,
      reason: FAILURE, fix: "Fix the totals, then run vibe64-helper plan check --item " + (index + 1) + " again.",
      command: `npm run verify -- tests/server/ledger${index + 1}.test.js`, exit: 1, runId: `run-${index + 1}`, at: "2026-12-23T22:00:00.000Z" });
  }
  const read = await f.run(["read"]);
  assert.equal(read.exitCode, 0, read.stderr);
  const page = JSON.parse(read.stdout);
  const saved = await readWorkPlan(f.context);
  const planCharacters = Array.from(saved.text).length;
  assert.ok(page.hasMore && page.readThrough === undefined && page.itemChecks.length === 10, "a first page, item checks and all");
  assert.ok(page.nextOffset > planCharacters + 2_000 && page.nextOffset < PAGE_LIMIT - 2_000,
    `the printed page ends at ${page.nextOffset}, inside Progress and well before the server's ${PAGE_LIMIT}-character page`);
  assert.equal(page.text + page.progressText, (saved.text + saved.progressText).slice(0, page.nextOffset));

  // The Progress as built from that page: every line it printed, and every line past PAGE_LIMIT, which the guard already
  // protected; only the lines between the printed end and PAGE_LIMIT are dropped.
  let offset = planCharacters;
  const kept = [];
  const dropped = [];
  for (const line of saved.progressText.split("\n")) {
    const end = offset + Array.from(line).length;
    offset = end + 1;
    (end <= page.nextOffset || end > PAGE_LIMIT ? kept : dropped).push(line);
  }
  assert.ok(dropped.length > 30, `${dropped.length} lines end between the printed page's end and ${PAGE_LIMIT}`);
  const pair = { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
  const refused = await f.run(["progress-write", "--input"], JSON.stringify({ progressText: kept.join("\n"), ...pair }));
  assert.equal(refused.exitCode, 1, refused.stdout);
  assert.match(refused.stderr.trim(), new RegExp(`^plan progress-write replaces the whole Progress, and this one drops ${dropped.length} lines ` +
    `that only a later page of a read holds \\(past its first ${page.nextOffset} characters\\), among them “${dropped[0].replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}”.*` +
    "Nothing changed\\.$", "su"));
  assert.equal((await readWorkPlan(f.context)).progressText, FINDINGS, "the refused write kept every line");

  // The whole Progress, with a section added: nothing dropped, so it is written without a readThrough.
  const whole = `${FINDINGS}\n## Security\nNo findings.\n`;
  const written = await f.run(["progress-write", "--input"], JSON.stringify({ progressText: whole, ...pair }));
  assert.equal(written.exitCode, 0, written.stderr);
  assert.equal((await readWorkPlan(f.context)).progressText, whole);
});
