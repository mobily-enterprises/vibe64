import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  __testables as workPlanTestables,
  acceptDeepRunPartAsIs,
  manageWorkPlan,
  readDeepRunStatus,
  readWorkPlan,
  readWorkPlanPage
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { claudeTranscripts, codexTranscripts } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";
import { deepRunLeavesOut } from "../../packages/vibe64-terminals/src/server/deepRunSources.js";
import { OWN_CHANGES_RULE, answerMayAccept, partsAcceptedByAnswer } from "../../packages/vibe64-terminals/src/server/deepRunCoverage.js";
import {
  keepPlanReviewCommit, planOwnChanges, planReviewedCommits, rememberAfterPlanBase, rememberPlanReviewCommit, retakePlanReviewCommit
} from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { recordSavedVersions, sessionSavedCommits } from "../../packages/vibe64-core/src/server/savedVersions.js";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";

// Live, 5 Dec 2026: in a "run all passes" deep run, helper agents only searched a part's 28 screen files (~4,400 lines),
// said so, and the session agent ticked the part anyway. Measured from the agents' recorded tool calls, Security had read
// 165 of 623 files in full, yet every part was ticked. A tick is now Vibe64's proof, never the agent's word.
const REQUEST = "Review the whole app deeply.";
const BIG_LINES = 2500;
const FILES = {
  "README.md": "# Shop\n",
  "src/server/orders.js": "export function orders() {\n  return [];\n}\n",
  "src/server/users.js": "export const users = [];\n",
  "src/client/app.js": Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n") + "\n",
  "src/client/big.js": Array.from({ length: BIG_LINES }, (_, index) => `// line ${index + 1}`).join("\n") + "\n",
  // Not the project's own source: Genesis's files, a lockfile and a binary file.
  "genesis/blueprint.md": "# Blueprint\n",
  "package-lock.json": "{}\n",
  "src/client/logo.png": "\u0000PNG"
};
const PLAN = [
  "# Review deeply",
  "",
  `Deep run: ${REQUEST}`,
  "",
  "- [ ] Part 1: server",
  "  Files: `src/server/`, `README.md`",
  "- [ ] Part 2: client",
  "  Files: `src/client/`",
  "- [ ] Cross-subsystem pass",
  ""
].join("\n");

const git = async (root, args, { input } = {}) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input });

// leavesOut: the session's real choice of what a run leaves out, asked of Genesis (deepRunSources.js).
// committed: the source's files are its first commit, as a session's are, before the run starts.
// sources: more of the run's sources, such as Genesis's Master pass run status (`runLog`), or a function of the source's
// path that gives them.
async function fixture(t, { files = FILES, unmeasured = [], plan = PLAN, leavesOut = false, requestText = "Run every pass deeply.", changes = null,
  committed = false, sources: extra = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "deep-run-session";
  // A managed session's source, as the session readers accept one.
  const source = path.join(root, "sessions", "active", sessionId, "source");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), text);
  }
  execFileSync("git", ["init", "-q", source]);
  if (committed) {
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "start"]);
  }
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  const main = path.join(root, "claude", "main.jsonl");
  const helpers = path.join(root, "claude", "main", "subagents");
  await mkdir(helpers, { recursive: true });
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: "Run every pass deeply." } }) + "\n");
  const transcripts = { main: [main], helpers: [], unmeasured };
  const sources = {
    sourceRoot: source,
    connectedRoots: [],
    transcripts: async () => transcripts,
    requestText,
    git,
    ...(changes ? { changes: async () => changes } : {}),
    ...typeof extra === "function" ? extra(source) : extra,
    ...(leavesOut ? { leavesOut: (request, scope) => deepRunLeavesOut({
      session: { sessionId, metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source } },
      request,
      scope
    }) } : {})
  };
  let calls = 0;
  // One recorded tool call in a Claude Code transcript: the call, then its result as the model received it.
  const call = async (file, name, input, content, extra = {}) => {
    const id = `toolu_${++calls}`;
    await appendFile(file, JSON.stringify({ type: "assistant", cwd: source,
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } }) + "\n");
    await appendFile(file, JSON.stringify({ type: "user", ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(extra.isError ? { is_error: true } : {}) }] } }) + "\n");
  };
  // Claude Code's Read of lines start..start+limit-1, as its transcript records it.
  const read = async (name, { start = 1, limit = 2000, file = main } = {}) => {
    const full = path.isAbsolute(name) ? name : path.join(source, name);
    const lines = (await readFile(full, "utf8")).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const returned = lines.slice(start - 1, start - 1 + limit);
    await call(file, "Read", { file_path: full, offset: start, limit }, returned.map((line, index) => `${start + index}\t${line}`).join("\n"),
      { toolUseResult: { type: "text", file: { filePath: full, content: returned.join("\n"), numLines: returned.length, startLine: start, totalLines: lines.length } } });
  };
  const bash = (command, output, file = main) => call(file, "Bash", { command }, output);
  const helper = async (name, brief) => {
    const file = path.join(helpers, `agent-${name}.jsonl`);
    await writeFile(file, JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: brief } }) + "\n");
    transcripts.helpers.push(file);
    return file;
  };
  await manageWorkPlan(context, { operation: "new", text: plan }, "senior", { deepRun: async () => sources });
  // The agent's plan command, from a read of the whole pair.
  const agent = async (operation, role, extra = {}) => {
    const page = await readWorkPlanPage(context);
    return manageWorkPlan(context, { operation, expectedRevision: page.revision, expectedProgressRevision: page.progressRevision,
      ...(["write", "progress-write"].includes(operation) ? { readThrough: page.readThrough } : {}), ...extra }, role,
    { agent: true, deepRun: async () => sources });
  };
  const tick = (part, mark = "~", role = "junior") => agent("write", role, {
    text: plan.replace(`- [ ] Part ${part}:`, `- [${mark}] Part ${part}:`)
  });
  const status = () => readDeepRunStatus(context, async () => sources);
  return { root, source, context, sources, main, read, bash, helper, agent, tick, status, transcripts };
}

const content = (f, name) => readFile(path.join(f.source, name), "utf8");
const numbered = (text) => text.replace(/\n$/u, "").split("\n").map((line, index) => `${String(index + 1).padStart(6)}\t${line}`).join("\n");

// 12 Dec 2026: a project's deep run deleted three files its fixes made unused (a test helper, a generated router type, a
// test of a removed walk); they stayed missing for good, as nothing can read a file that is gone.
test("a file the run deleted needs no read: its part is ticked once its other files are read in full", async (t) => {
  const f = await fixture(t);
  await f.read("src/server/orders.js");
  await f.read("README.md");
  await rm(path.join(f.source, "src/server/users.js"));
  await f.tick(1);
  const [server] = (await f.status()).parts;
  assert.deepEqual([server.files, server.readInFull, server.missing, server.missingFiles], [3, 3, 0, []]);
});

test("a part whose file was only searched is refused, naming the file, and nothing is saved", async (t) => {
  const f = await fixture(t);
  await f.read("src/server/orders.js");
  await f.read("README.md");
  // Searched, never read: grep, rg and head prove nothing.
  await f.bash("grep -n users src/server/users.js", "1:export const users = [];");
  await f.bash("rg users src/server", "src/server/users.js:1:export const users = [];");
  await f.bash("head -n 5 src/server/users.js", "export const users = [];");
  await f.bash("cat src/server/users.js | head -n 5", "export const users = [];");
  const before = await readWorkPlan(f.context);
  await assert.rejects(f.tick(1), (error) => {
    assert.equal(error.code, "vibe64_deep_run_unread");
    assert.match(error.message, /“Part 1: server”: 1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
    assert.match(error.message, /split into smaller parts, never searched/u);
    assert.match(error.message, /Only the person can accept a part as it is/u);
    return true;
  });
  assert.equal((await readWorkPlan(f.context)).revision, before.revision, "nothing was written");
  // Read whole, the part is ticked; proven too.
  await f.bash("cat src/server/users.js", await content(f, "src/server/users.js"));
  await f.tick(1);
  assert.match((await readWorkPlan(f.context)).text, /- \[~\] Part 1: server/u);
  const [server] = (await f.status()).parts;
  assert.deepEqual({ files: server.files, readInFull: server.readInFull, missing: server.missing }, { files: 3, readInFull: 3, missing: 0 });
});

test("reads spread across helper agents' transcripts count, only from helpers whose brief names the run", async (t) => {
  const f = await fixture(t);
  const security = await f.helper("security", "Security pass. Deep run: Make the app secure deeply. Read src/server/.");
  const review = await f.helper("review", `Read every file of the server part in full.\n\nDeep run: ${REQUEST}`);
  // Another pass's helper read users.js: it never vouches for this run.
  await f.read("src/server/users.js", { file: security });
  await f.read("src/server/orders.js", { file: review });
  await f.read("README.md", { file: f.main });
  await assert.rejects(f.tick(1), /not read in full: `src\/server\/users\.js`/u);
  await f.read("src/server/users.js", { file: review });
  await f.tick(1);
});

test("a partial Read range does not count, ranges that join up to the last line do, and a failed Read counts for nothing", async (t) => {
  const f = await fixture(t);
  await f.read("src/client/app.js");
  // Read's default limit is 2000 lines: the first read of big.js stops at line 2000.
  await f.read("src/client/big.js");
  await assert.rejects(f.tick(2), /1 of 2 file\(s\) not read in full: `src\/client\/big\.js`/u);
  // A failed Read (too large, missing) proves nothing, whatever it says.
  const failed = path.join(f.source, "src/client/big.js");
  await appendFile(f.main, JSON.stringify({ type: "assistant", cwd: f.source, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_failed", name: "Read", input: { file_path: failed } }] } }) + "\n");
  await appendFile(f.main, JSON.stringify({ type: "user", toolUseResult: { type: "text", file: { filePath: failed, content: (await content(f, "src/client/big.js")).replace(/\n$/u, ""), numLines: BIG_LINES, startLine: 1, totalLines: BIG_LINES } },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_failed", is_error: true, content: "File content exceeds maximum allowed tokens" }] } }) + "\n");
  await assert.rejects(f.tick(2), /not read in full: `src\/client\/big\.js`/u);
  // A range that leaves a gap is not enough; the ranges joining up to the end are.
  await f.read("src/client/big.js", { start: 2002, limit: 2000 });
  await assert.rejects(f.tick(2), /not read in full: `src\/client\/big\.js`/u);
  await f.read("src/client/big.js", { start: 2001, limit: 1 });
  await f.tick(2);
});

test("a file changed since its read is read again", async (t) => {
  const f = await fixture(t);
  await f.read("src/server/orders.js");
  await f.read("src/server/users.js");
  await f.read("README.md");
  await writeFile(path.join(f.source, "src/server/orders.js"), "export function orders() {\n  return [1];\n}\n");
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/orders\.js`/u);
  await f.read("src/server/orders.js");
  await f.tick(1);
  // An edit after the tick shows in the counts.
  await writeFile(path.join(f.source, "README.md"), "# Shop\n\nNow with a second line.\n");
  const [server] = (await f.status()).parts;
  assert.deepEqual({ readInFull: server.readInFull, missing: server.missing, missingFiles: server.missingFiles }, { readInFull: 2, missing: 1, missingFiles: ["README.md"] });
});

test("shell reads count when their output is exactly the files: cat -n globs, for loops, sed ranges and nl", async (t) => {
  const f = await fixture(t);
  const orders = await content(f, "src/server/orders.js");
  const users = await content(f, "src/server/users.js");
  // cat -n numbers its whole output, across files.
  await f.bash("cd src/server && cat -n *.js", numbered(orders + users));
  // A loop printing each file with a header.
  await f.bash("for f in README.md; do echo \"== $f ==\"; cat -n \"$f\"; done", `== README.md ==\n${numbered(await content(f, "README.md"))}`);
  await f.tick(1);
  // sed and nl ranges join up; a range piped into head does not count.
  const big = await content(f, "src/client/big.js");
  const lines = big.split("\n");
  await f.bash("sed -n '1,1200p' src/client/big.js", lines.slice(0, 1200).join("\n"));
  await f.bash("nl -ba src/client/big.js | sed -n '1201,2400p'", numbered(big).split("\n").slice(1200, 2400).join("\n"));
  await f.bash("sed -n '2401,$p' src/client/big.js | head -n 200", lines.slice(2400, 2600).join("\n"));
  await f.bash("cat src/client/app.js", await content(f, "src/client/app.js"));
  await assert.rejects(f.tick(2), /not read in full: `src\/client\/big\.js`/u);
  await f.bash("sed -n '2401,$p' src/client/big.js", lines.slice(2400).join("\n"));
  await f.tick(2);
});

// A project's Master pass, 23 Dec 2026 (PR-GJQMGED7, PR-DKB2GSMM): every plan read failed from 15:32 UTC, thrown while a
// shell read of a CRLF import template was matched line by line, its lines' CRs breaking the numbered-line match. A
// line ends at LF or CRLF (ff78e0eb8, 8e38d34b5): such reads count, and the plan read goes on.
test("a CRLF file printed by cat -n and sed -n inside longer commands counts, and the plan read goes on", async (t) => {
  const crlf = "id,name\r\n1,Ada\r\n2,Bob\r\n";
  const f = await fixture(t, { files: { ...FILES, "src/server/import-a.csv": crlf, "src/server/import-b.csv": crlf } });
  for (const name of ["README.md", "src/server/orders.js", "src/server/users.js"]) await f.read(name);
  await f.bash("cat -n src/server/import-a.csv; echo done", "     1\tid,name\r\n     2\t1,Ada\r\n     3\t2,Bob\r\ndone\n");
  await f.bash("sed -n '1,3p' src/server/import-b.csv && echo ok", `${crlf}ok\n`);
  const [server] = (await f.status()).parts;
  assert.deepEqual([server.files, server.readInFull, server.missing], [5, 5, 0]);
});

// No line a file holds stops a plan read: a CR with no LF after it, or a Unicode line or paragraph separator, is part of
// its line, and a numbered print of it is matched whole (until this, `.` stopped at it and the match threw).
test("a line holding a lone CR, U+2028 or U+2029, printed by cat -n inside a longer command, counts and the plan read goes on", async (t) => {
  const odd = "a\rb\nline\u2028sep\nend\u2029x\n";
  const f = await fixture(t, { files: { ...FILES, "src/server/odd.txt": odd } });
  for (const name of ["README.md", "src/server/orders.js", "src/server/users.js"]) await f.read(name);
  await f.bash("cat -n src/server/odd.txt; echo done", "     1\ta\rb\n     2\tline\u2028sep\n     3\tend\u2029x\ndone\n");
  const [server] = (await f.status()).parts;
  assert.deepEqual([server.files, server.readInFull, server.missing], [4, 4, 0]);
});

test("an output too large for the conversation counts only once its saved file is Read to its end", async (t) => {
  const f = await fixture(t);
  const saved = path.join(f.root, "claude", "main", "tool-results", "b1.txt");
  await mkdir(path.dirname(saved), { recursive: true });
  const printed = `${await content(f, "src/server/orders.js")}${await content(f, "src/server/users.js")}${await content(f, "README.md")}`;
  await writeFile(saved, printed);
  await f.bash("cat src/server/orders.js src/server/users.js README.md",
    `<persisted-output>\nOutput too large (35.7KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n${printed.slice(0, 20)}\n</persisted-output>`);
  await assert.rejects(f.tick(1), /3 of 3 file\(s\) not read in full/u);
  await f.read(saved, { start: 1, limit: 3 });
  await assert.rejects(f.tick(1), /3 of 3 file\(s\) not read in full/u);
  await f.read(saved, { start: 4, limit: 2000 });
  await f.tick(1);
});

test("a plan whose parts miss an inventory file, or name one that is not there, is refused naming the files", async (t) => {
  const f = await fixture(t);
  const missing = PLAN.replace("`src/server/`, `README.md`", "`src/server/orders.js`, `README.md`");
  await assert.rejects(f.agent("write", "senior", { text: missing }), (error) => {
    assert.equal(error.code, "vibe64_deep_run_inventory_mismatch");
    assert.match(error.message, /cover its inventory of 5 files exactly: no part names 1 inventory file\(s\): `src\/server\/users\.js`/u);
    return true;
  });
  const invented = PLAN.replace("`src/client/`", "`src/client/`, `src/client/router.js`");
  await assert.rejects(f.agent("write", "senior", { text: invented }), /1 name\(s\) are no inventory file or folder: `src\/client\/router\.js`/u);
  const doubled = PLAN.replace("- [ ] Cross-subsystem pass", "- [ ] Part 3: readme again\n  Files: `README.md`");
  await assert.rejects(f.agent("write", "senior", { text: doubled }), /two parts name 1 file\(s\) equally: `README\.md`/u);
  // A new deep run's plan is refused the same way, and one that reads like a deep run must say which.
  await assert.rejects(manageWorkPlan(f.context, { operation: "new", text: missing, archiveCurrent: true,
    ...await revisions(f.context) }, "senior", { agent: true, deepRun: async () => f.sources }), { code: "vibe64_deep_run_inventory_mismatch" });
  await assert.rejects(manageWorkPlan(f.context, { operation: "new", archiveCurrent: true, ...await revisions(f.context),
    text: "# Review\n\nReview the whole app deeply.\n\n- [ ] Part 1\n" }, "senior", { agent: true, deepRun: async () => f.sources }), { code: "vibe64_deep_run_undeclared" });
  // Splitting a big file out of its folder's part is how a part too big to read gets smaller.
  const split = PLAN.replace("- [ ] Cross-subsystem pass", "- [ ] Part 3: the big file\n  Files: `src/client/big.js`");
  await f.agent("write", "senior", { text: split });
  assert.deepEqual((await f.status()).parts.map((part) => [part.title, part.files]),
    [["Part 1: server", 3], ["Part 2: client", 1], ["Part 3: the big file", 1]]);
});

async function revisions(context) {
  const page = await readWorkPlanPage(context);
  return { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
}

// Genesis 1.10.54: Review judges code and the Test pass judges tests, so a deep Review run's inventory leaves out the
// files the project declares as tests (`## Test locations`, Genesis's `inspect tests`); every other pass's keeps them,
// and a project that declares none keeps them for Review too.
const STACK = "# Stack\n\n## Components\n\n- `nodejs`\n";
const TESTED = { ...FILES, "tests/orders.test.js": "test();\n", "genesis/stack.md": `${STACK}\n## Test locations\n\n- \`tests/\`\n` };
const deepPlan = (request, parts) => [`# ${request}`, "", `Deep run: ${request}`, "", ...parts, ""].join("\n");
const CODE_PARTS = ["- [ ] Part 1: server", "  Files: `src/server/`, `README.md`", "- [ ] Part 2: client", "  Files: `src/client/`"];

test("a deep Review leaves out the declared test files, and still needs every other file", async (t) => {
  const f = await fixture(t, { files: TESTED, leavesOut: true, plan: deepPlan(REQUEST, CODE_PARTS) });
  assert.deepEqual((await f.status()).parts.map((part) => part.files), [3, 2], "the test file is in no part's count");
  await assert.rejects(
    fixture(t, { files: TESTED, leavesOut: true, plan: deepPlan(REQUEST, CODE_PARTS.slice(0, 2)) }),
    (error) => error.code === "vibe64_deep_run_inventory_mismatch" && /src\/client\/app\.js/u.test(error.message)
  );
});

for (const [name, request, files] of [
  ["a Review whose project declares no test locations", REQUEST, { ...TESTED, "genesis/stack.md": STACK }],
  ["a Test pass", "Test pass the whole app deeply.", TESTED]
]) test(`${name} still needs the test files`, async (t) => {
  await assert.rejects(
    fixture(t, { files, leavesOut: true, plan: deepPlan(request, CODE_PARTS) }),
    (error) => error.code === "vibe64_deep_run_inventory_mismatch" && /tests\/orders\.test\.js/u.test(error.message)
  );
});

test("only the person accepts a part as it is, with a reason the plan shows; completion needs every part read or accepted", async (t) => {
  const f = await fixture(t);
  await f.read("src/client/app.js");
  await assert.rejects(f.tick(2), { code: "vibe64_deep_run_unread" });
  await assert.rejects(acceptDeepRunPartAsIs(f.context, { item: 1, reason: " ", ...await revisions(f.context) }, "Ada", async () => f.sources),
    { code: "vibe64_deep_run_reason_required" });
  const accepted = await acceptDeepRunPartAsIs(f.context, { item: 1, reason: "Generated client code; the person reviewed it.",
    ...await revisions(f.context) }, "Ada", async () => f.sources);
  assert.equal(accepted.notice, "Accepted “Part 2: client” as it is.");
  assert.match(accepted.progressText, /## Accepted as is\n\n- “Part 2: client”: accepted as is by Ada on \d{4}-\d\d-\d\d, 1 of 2 files read in full\. Reason: Generated client code; the person reviewed it\./u);
  const [, client] = (await f.status()).parts;
  assert.equal(client.accepted.reason, "Generated client code; the person reviewed it.");
  assert.equal(client.accepted.by, "Ada");
  await f.tick(2);
  // A part split off is judged again: the acceptance was for the part as it was.
  await assert.rejects(f.agent("write", "senior", { text: PLAN.replace("- [ ] Part 2: client", "- [~] Part 2: client")
    .replace("- [ ] Cross-subsystem pass", "- [~] Part 3: the big file\n  Files: `src/client/big.js`") }), { code: "vibe64_deep_run_unread" });
  // Completing the plan needs every part read in full or accepted.
  for (const name of ["src/server/orders.js", "src/server/users.js", "README.md"]) await f.read(name);
  // A pass's lens item (no Files line) is no part: like any item, its full tick needs a recorded pass or a proof by hand.
  const proven = PLAN.replaceAll("- [ ] ", "- [x] ").replace("- [x] Cross-subsystem pass",
    "- [x] Cross-subsystem pass\n  Checked: by hand — a reading across the parts, which no automated check covers: read where the client calls the server");
  await f.agent("write", "review", { text: proven });
  await f.agent("complete", "review");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
});

// 22 Dec 2026 (the owner): a deep run's "accept as it is" is no button in the plan view any more, which the AI being busy
// greyed out. The AI asks the person in the chat, as a numbered question naming the part's title, and the person's own
// answer is the acceptance, kept with their name and reason as before. Only their yes counts.
test("the AI's question asks to accept a part by its title, and only a yes to it accepts that part", () => {
  const asking = "Part 2 can't be read in full.\n\n[1] Accept “Part 2: client” as it is? Its big file is generated.\n" +
    "[2] Should I go on with the cross-subsystem pass?";
  assert.deepEqual(partsAcceptedByAnswer(asking, "[1] Yes, the build writes it\n[2] Yes", PLAN),
    [{ item: 1, reason: "the build writes it" }]);
  assert.deepEqual(partsAcceptedByAnswer(asking, "[1] Accept it as it is\n[2] No", PLAN),
    [{ item: 1, reason: "Its big file is generated." }], "no reason of the person's: the AI's why");
  for (const answer of ["[1] No, read it\n[2] Yes", "[2] Yes", "Yes", "[1] Yesterday's file? Read it"]) {
    assert.deepEqual(partsAcceptedByAnswer(asking, answer, PLAN), [], answer);
  }
  // One question: the whole message answers it. A title no part has accepts nothing.
  assert.deepEqual(partsAcceptedByAnswer("[1] Accept “Part 1: server” as it is? Two files.", "yes", PLAN), [{ item: 0, reason: "Two files." }]);
  assert.deepEqual(partsAcceptedByAnswer("[1] Accept “Part 9: nothing” as it is?", "yes", PLAN), []);
  assert.ok(answerMayAccept("[1] Yes") && answerMayAccept("Accept it") && !answerMayAccept("[1] No") && !answerMayAccept("Why?"));
});

test("the person's own yes accepts the part with their name and reason, busy AI or not; no one else's answer does, and no route does", async (t) => {
  const f = await fixture(t);
  await f.read("src/client/app.js");
  f.context.session.metadata = { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: f.source };
  const asking = "[1] Accept “Part 2: client” as it is? Its big file is generated.";
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "m-0", text: REQUEST }, assistant: { messageId: "a-0", text: asking },
    messages: [{ role: "user", messageId: "m-0", text: REQUEST }, { role: "assistant", messageId: "a-0", text: asking }] }];
  const notices = [];
  const conversations = createServiceAgentConversations({
    deepRunHomes: { claudeConfigRoot: () => path.join(f.root, "claude-home"), codexHome: path.join(f.root, "codex-home") },
    assistantContext: { assistantSessionOptions: async () => f.context },
    publishAgentSessionChanged: async (_id, event) => notices.push(event.payload.planNotice)
  });
  const answer = (message, input = {}) => conversations.acceptPartsFromAnswer(f.context.session.sessionId,
    { messageId: `m-${notices.length + 1}`, message, ...input }, { vibe64User: { preferredName: "Ada", username: "ada" } });
  const client = async () => (await f.status()).parts[1].accepted;
  // Colleague's answer, another session's, a lesson's, Check delivery and a no accept nothing.
  await answer("[1] Yes", { turnMetadata: { source: "orchestrator", orchestrator: { client: "Colleague", forPerson: "Ada" } } });
  await answer("[1] Yes", { turnMetadata: { projectMessage: { sourceProject: "shop", sourceSession: "other" } } });
  await answer("[1] Yes", { turnMetadata: { source: "lesson" } });
  await answer("[1] Yes", { reviewAction: "retry" });
  await answer("[1] No, read it in full first.");
  assert.deepEqual([await client(), notices], [null, []]);
  // The person's own yes: nothing about the AI's turn is read, so a busy AI holds nothing up.
  await answer("[1] Yes, the build writes it");
  assert.deepEqual(notices, ["Accepted “Part 2: client” as it is."]);
  const accepted = await client();
  assert.deepEqual([accepted.by, accepted.reason], ["Ada", "the build writes it"]);
  assert.match((await readWorkPlan(f.context)).progressText, /accepted as is by Ada on .*Reason: the build writes it/u);
  assert.equal(typeof conversations.acceptSessionDeepRunPart, "undefined", "no operation of its own accepts a part");
});

// Review, part 072: a yes Vibe64 could not record named the part by its 0-based checklist index ("Part 0 was not
// accepted"), a number the plan view never shows; the question named the part by its title, and so does the notice.
test("a yes Vibe64 cannot record names the part by its title in the plan's notice", async (t) => {
  const f = await fixture(t);
  f.context.session.metadata = { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: f.source };
  const asking = "[1] Accept “Part 1: server” as it is? Two files.";
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "m-0", text: REQUEST }, assistant: { messageId: "a-0", text: asking },
    messages: [{ role: "user", messageId: "m-0", text: REQUEST }, { role: "assistant", messageId: "a-0", text: asking }] }];
  // The run's record, left half-written, cannot be read: the acceptance cannot be kept.
  await writeFile(path.join(path.dirname(workPlanTestables.workPlanPath(f.context)), "deep-run.json"), "{");
  const notices = [];
  const conversations = createServiceAgentConversations({
    deepRunHomes: { claudeConfigRoot: () => path.join(f.root, "claude-home"), codexHome: path.join(f.root, "codex-home") },
    assistantContext: { assistantSessionOptions: async () => f.context },
    publishAgentSessionChanged: async (_id, event) => notices.push(event.payload.planNotice)
  });
  await conversations.acceptPartsFromAnswer(f.context.session.sessionId, { messageId: "m-1", message: "Yes" },
    { vibe64User: { preferredName: "Ada", username: "ada" } });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Your answer accepted no part: “Part 1: server” was not accepted: \S/u);
  assert.doesNotMatch(notices[0], /Part 0/u);
});

// 23 Dec 2026, production: a part's title is matched as the person reads it, so the AI's typography in its question
// (’ or ', “ ” or straight quotes, a `code` span or none, spacing) never makes a yes accept nothing.
test("a part's title in the question matches the plan's whatever its quotes, apostrophes, code spans and spacing", () => {
  const plan = deepPlan(REQUEST, ["- [ ] Part 1: server", "  Files: `src/server/`",
    "- [ ] Part 122: `V1/`, the legacy mirror: the old app’s pages", "  Files: `src/client/`"]);
  for (const asked of ["Part 122: V1/, the legacy mirror: the old app’s pages", "Part 122: V1/, the legacy mirror: the old app's pages",
    "Part 122: `V1/`,  the legacy mirror: the old app’s pages"]) {
    assert.deepEqual(partsAcceptedByAnswer(`[1] Accept “${asked}” as it is? A copy of the old app.\nPossible answers:\n- Yes, accept V1/ as it is\n- No`,
      "[1] Yes, accept V1/ as it is\n\nOnly kept for reference.", plan), [{ item: 1, reason: "accept V1/ as it is" }], asked);
  }
  assert.deepEqual(partsAcceptedByAnswer("[1] Accept “Part 122: V2/, the legacy mirror” as it is?", "Yes", plan), [], "another title");
});

// 23 Dec 2026 (the owner): one accept question may list several parts, and their acceptance is one coverage query over
// only those parts' files, one Progress section and one publish, never a whole-inventory query per part.
const THREE_PARTS = deepPlan(REQUEST, ["- [ ] Part 1: server", "  Files: `src/server/`", "- [ ] Part 2: client", "  Files: `src/client/`",
  "- [ ] Part 3: docs", "  Files: `README.md`"]);

test("one question lists several parts, and a yes to it accepts every listed part that is one", () => {
  const asking = "[1] Accept these parts as they are? “Part 1: server”, “Part 2: client” and “Part 3: docs” Generated code.";
  assert.deepEqual(partsAcceptedByAnswer(asking, "Yes", THREE_PARTS),
    [0, 1, 2].map((item) => ({ item, reason: "Generated code." })));
  assert.deepEqual(partsAcceptedByAnswer("[1] Accept these parts as they are? “Part 2: client”, “Part 9: none”", "[1] Yes, vendored", THREE_PARTS),
    [{ item: 1, reason: "vendored" }], "a listed title no part has accepts nothing");
});

test("several parts are accepted with one coverage query, one Progress section and one publish", async (t) => {
  // A fourth part, not accepted, so the query is seen to cover only the accepted parts' files.
  const f = await fixture(t, { plan: deepPlan(REQUEST, ["- [ ] Part 1: server", "  Files: `src/server/`", "- [ ] Part 2: client",
    "  Files: `src/client/app.js`", "- [ ] Part 3: docs", "  Files: `README.md`", "- [ ] Part 4: big", "  Files: `src/client/big.js`"]) });
  const queries = countQueries(f);
  // Each publish of Progress saves its document under its revision: one publish adds one.
  const progressDocuments = path.join(path.dirname(workPlanTestables.workPlanPath(f.context)), "progress");
  const published = async () => (await readdir(progressDocuments).catch(() => [])).length;
  const before = await published();
  const parts = [0, 1, 2].map((item) => ({ item, reason: "Generated code; the person reviewed it." }));
  const accepted = await acceptDeepRunPartAsIs(f.context, { parts, ...await revisions(f.context) }, "Ada", async () => f.sources);
  assert.equal(queries.reads, 1, "one coverage query for the three parts");
  assert.deepEqual(queries.files, [["README.md", "src/client/app.js", "src/server/orders.js", "src/server/users.js"]],
    "the query covers only the accepted parts' files");
  assert.equal(accepted.notice, "Accepted “Part 1: server”, “Part 2: client” and “Part 3: docs” as they are.");
  assert.equal(accepted.progressText.match(/## Accepted as is/gu).length, 1);
  assert.equal(accepted.progressText.match(/accepted as is by Ada/gu).length, 3);
  assert.equal(await published() - before, 1, "one publish");
  assert.equal((await readWorkPlanPage(f.context)).progressRevision, accepted.progressRevision);
  assert.deepEqual((await f.status()).parts.map((part) => part.accepted?.by), ["Ada", "Ada", "Ada", undefined]);
  assert.equal(queries.reads, 1, "the kept counts carry the acceptance: the plan view needs no new query");
});

test("a fully read part in an accepted list is refused by name; the others are accepted", async (t) => {
  const f = await fixture(t, { plan: THREE_PARTS });
  await f.read("README.md");
  const parts = [{ item: 1, reason: "Generated." }, { item: 2, reason: "Generated." }];
  const accepted = await acceptDeepRunPartAsIs(f.context, { parts, ...await revisions(f.context) }, "Ada", async () => f.sources);
  assert.equal(accepted.notice, "Accepted “Part 2: client” as it is. “Part 3: docs” was not accepted: every one of its 1 file(s) is read in full, " +
    "so it needs no acceptance: tick it.");
  assert.deepEqual((await f.status()).parts.map((part) => Boolean(part.accepted)), [false, true, false]);
  await assert.rejects(acceptDeepRunPartAsIs(f.context, { parts: [parts[1]], ...await revisions(f.context) }, "Ada", async () => f.sources),
    (error) => error.code === "vibe64_deep_run_part_read" && /“Part 3: docs” was not accepted/u.test(error.message));
});

test("an engine whose reads Vibe64 cannot measure is refused, saying so", async (t) => {
  const f = await fixture(t, { unmeasured: ["OpenCode"] });
  await assert.rejects(f.tick(1), /Vibe64 cannot measure what OpenCode reads, so it cannot prove any read in this conversation\./u);
});

test("Codex: a thread's rollout and its spawned threads' are found and their shell reads count", async (t) => {
  const f = await fixture(t);
  const home = path.join(f.root, "codex");
  await mkdir(path.join(home, "sessions"), { recursive: true });
  const rollout = (id) => path.join(home, "sessions", `rollout-2026-12-06T10-00-00-${id}.jsonl`);
  const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
  database.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL); " +
    "CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL);");
  for (const id of ["main", "child", "grandchild", "other"]) database.prepare("INSERT INTO threads VALUES (?, ?)").run(id, rollout(id));
  database.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run("main", "child", "open");
  database.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run("child", "grandchild", "open");
  database.close();
  assert.deepEqual(await codexTranscripts({ codexHome: home, threadId: "main" }),
    { main: [rollout("main")], helpers: [rollout("child"), rollout("grandchild")] });

  await writeFile(rollout("grandchild"), JSON.stringify({ type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_text", text: `Deep run: ${REQUEST}\nRead the server part.` }] } }) + "\n");
  f.transcripts.helpers.push(rollout("grandchild"));
  let call = 0;
  const exec = async (cmd, output, code = 0) => {
    const id = `call_${++call}`;
    await appendFile(rollout("grandchild"), JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id,
      arguments: JSON.stringify({ cmd, workdir: f.source }) } }) + "\n");
    await appendFile(rollout("grandchild"), JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: id,
      output: `Chunk ID: 1\nWall time: 0.0 seconds\nProcess exited with code ${code}\nOriginal token count: 9\nOutput:\n${output}` } }) + "\n");
  };
  await exec("sed -n '1,200p' src/server/orders.js", await content(f, "src/server/orders.js"));
  await exec("nl -ba src/server/users.js", numbered(await content(f, "src/server/users.js")));
  // Output cut short is no proof.
  await exec("cat README.md", "…1 tokens truncated…");
  await assert.rejects(f.tick(1), /not read in full: `README\.md`/u);
  await exec("cat README.md", await content(f, "README.md"));
  await f.tick(1);
});

test("Claude Code: a conversation's transcript and its helper agents', a Workflow's included, are found where Claude Code keeps them", async (t) => {
  const f = await fixture(t);
  const configRoot = path.join(f.root, "claude-config");
  const id = "6f1d9a52-3c1b-4e43-9a7e-2f8f4c1b0a11";
  const project = path.join(configRoot, "projects", f.source.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(path.join(project, id, "subagents"), { recursive: true });
  await writeFile(path.join(project, `${id}.jsonl`), "{}\n");
  await writeFile(path.join(project, id, "subagents", "agent-b.jsonl"), "{}\n");
  await writeFile(path.join(project, id, "subagents", "agent-a.jsonl"), "{}\n");
  await writeFile(path.join(project, id, "subagents", "agent-a.meta.json"), "{}\n");
  // A Workflow's agents keep theirs a folder deeper.
  await mkdir(path.join(project, id, "subagents", "workflows", "wf_1"), { recursive: true });
  await writeFile(path.join(project, id, "subagents", "workflows", "wf_1", "agent-c.jsonl"), "{}\n");
  assert.deepEqual(await claudeTranscripts({ configRoot, workdir: f.source, conversationId: id }), {
    main: [path.join(project, `${id}.jsonl`)],
    helpers: [path.join(project, id, "subagents", "agent-a.jsonl"), path.join(project, id, "subagents", "agent-b.jsonl"),
      path.join(project, id, "subagents", "workflows", "wf_1", "agent-c.jsonl")]
  });
});

// A run since a commit reads the changed lines with their context, as Genesis lists them (`inspect changes`): its parts
// name each range as `path:start-end`, and a part is ticked once every line of each of its ranges was read.
const SINCE = "1234567abcdef";
const SINCE_REQUEST = `Review deeply: the changes since commit ${SINCE}, judged against the whole app.`;
const SINCE_CHANGES = {
  files: [
    { path: "src/client/app.js", ranges: [{ start: 1, end: 12 }, { start: 30, end: 40 }] },
    { path: "src/server/orders.js", ranges: [{ start: 1, end: 3 }] }
  ],
  fallback: false,
  share: 0.05
};
const sincePlan = (files1, files2 = "`src/server/orders.js:1-3`") => [
  "# Review the changes deeply", "", `Deep run: ${SINCE_REQUEST}`, "",
  "- [ ] Part 1: client changes", `  Files: ${files1}`,
  "- [ ] Part 2: server changes", `  Files: ${files2}`,
  "- [ ] Cross-check against the whole app", ""
].join("\n");

test("a run since a commit ticks a part once every line of each of its changed ranges was read, naming the unread ranges", async (t) => {
  const f = await fixture(t, { plan: sincePlan("`src/client/app.js:1-12`, `src/client/app.js:30-40`"), requestText: `Run ${SINCE_REQUEST}`,
    changes: SINCE_CHANGES });
  await f.read("src/client/app.js", { start: 1, limit: 12 });
  await f.read("src/client/app.js", { start: 30, limit: 5 });
  await assert.rejects(f.tick(1), (error) => {
    assert.equal(error.code, "vibe64_deep_run_unread");
    assert.match(error.message, /“Part 1: client changes”: 1 of 2 range\(s\) not read with every line: `src\/client\/app\.js:30-40`/u);
    return true;
  });
  await f.read("src/client/app.js", { start: 35, limit: 6 });
  await f.tick(1);
  const [client, server] = (await f.status()).parts;
  assert.deepEqual([client.files, client.readInFull, client.missing], [2, 2, 0]);
  assert.deepEqual(server.missingFiles, ["src/server/orders.js:1-3"]);
});

test("a run since a commit refuses parts that name a folder or leave a changed range out, naming the range form", async (t) => {
  await assert.rejects(fixture(t, { plan: sincePlan("`src/client/`"), requestText: `Run ${SINCE_REQUEST}`, changes: SINCE_CHANGES }),
    (error) => error.code === "vibe64_deep_run_inventory_mismatch" && /`path:start-end`/u.test(error.message) && /`src\/client\/`/u.test(error.message));
  await assert.rejects(fixture(t, { plan: sincePlan("`src/client/app.js:1-12`"), requestText: `Run ${SINCE_REQUEST}`, changes: SINCE_CHANGES }),
    (error) => error.code === "vibe64_deep_run_inventory_mismatch" && /changed ranges exactly/u.test(error.message) &&
      /`src\/client\/app\.js:30-40`/u.test(error.message));
});

test("a deep-run record written before ranges (version 1) still gates its plan's whole files", async (t) => {
  const f = await fixture(t);
  const recordFile = (await readdir(f.root, { recursive: true })).find((name) => name.endsWith("deep-run.json"));
  const record = JSON.parse(await readFile(path.join(f.root, recordFile), "utf8"));
  assert.equal(record.schemaVersion, 2);
  const { fallback: _fallback, share: _share, ...older } = record;
  await writeFile(path.join(f.root, recordFile), JSON.stringify({ ...older, schemaVersion: 1 }) + "\n");
  await f.read("src/server/orders.js");
  await f.read("README.md");
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
  await f.read("src/server/users.js");
  await f.tick(1);
});

test("a run since a commit cuts a range at its file's end and lets a part read a range of a file outside its changes", async (t) => {
  const changes = { files: [{ path: "src/server/orders.js", ranges: [{ start: 1, end: 20 }] }], fallback: false, share: 0.01 };
  const plan = [
    "# Review the changes deeply", "", `Deep run: ${SINCE_REQUEST}`, "",
    "- [ ] Part 1: orders and the users it reads", "  Files: `src/server/orders.js:1-20`, `src/server/users.js:1-1`",
    "- [ ] Cross-check against the whole app", ""
  ].join("\n");
  const f = await fixture(t, { plan, requestText: `Run ${SINCE_REQUEST}`, changes });
  await f.read("src/server/orders.js");
  await assert.rejects(f.tick(1), /1 of 2 range\(s\) not read with every line: `src\/server\/users\.js:1-1`/u);
  await f.read("src/server/users.js");
  await f.tick(1);
});

// 21 Dec 2026: a run since a commit keeps its plan's `Files:` lines as they were when it started (a project's plan stays
// the one the run uses), while its own fixes move the lines below them. A range counts as read once the reads cover where
// its lines are now, mapped through Git's diff from the commit the run started at; reads of where they were do not.
test("a run since a commit follows its ranges to where its own changes moved them", async (t) => {
  const f = await fixture(t, { plan: sincePlan("`src/client/app.js:1-12`, `src/client/app.js:30-40`"), requestText: `Run ${SINCE_REQUEST}`,
    changes: SINCE_CHANGES, committed: true });
  const app = await content(f, "src/client/app.js");
  const lines = app.split("\n");
  // The run's fix adds five lines after line 20 and rewrites line 35, then commits: range 30-40 is now 35-45.
  lines.splice(34, 1, "const line35 = 'fixed';");
  lines.splice(20, 0, ...Array.from({ length: 5 }, (_, index) => `const added${index + 1} = true;`));
  await writeFile(path.join(f.source, "src/client/app.js"), lines.join("\n"));
  execFileSync("git", ["-C", f.source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "fix"]);
  await f.read("src/client/app.js", { start: 1, limit: 12 });
  // Lines 30-40 of the file now are not the range's lines.
  await f.read("src/client/app.js", { start: 30, limit: 11 });
  await assert.rejects(f.tick(1), /1 of 2 range\(s\) not read with every line: `src\/client\/app\.js:30-40`/u);
  await f.read("src/client/app.js", { start: 35, limit: 11 });
  await f.tick(1);
  const [client] = (await f.status()).parts;
  assert.deepEqual([client.files, client.readInFull, client.missing], [2, 2, 0]);
});

// 21 Dec 2026, Genesis 1.10.62: a file new since the run's start commit (uncommitted then) is listed whole, `path:1-N`,
// and a run that fixes it and commits makes it longer or moves its lines; listed again at check time it is still the
// whole file, at its length now. It has no old side to follow, so the check asks for the whole file as it is now.
test("a run since a commit asks for a new file whole, at its length now, after the run's own changes to it", async (t) => {
  const changes = { files: [{ path: "src/server/fresh.js", ranges: [{ start: 1, end: 5 }] }], fallback: false, share: 0.01 };
  const plan = [
    "# Review the changes deeply", "", `Deep run: ${SINCE_REQUEST}`, "",
    "- [ ] Part 1: the new file", "  Files: `src/server/fresh.js:1-5`",
    "- [ ] Cross-check against the whole app", ""
  ].join("\n");
  const f = await fixture(t, { plan, requestText: `Run ${SINCE_REQUEST}`, changes, committed: true });
  // The person's new file, then the run's fix to it, committed: three lines added at its top.
  const lines = Array.from({ length: 5 }, (_, index) => `export const fresh${index + 1} = ${index + 1};`);
  await writeFile(path.join(f.source, "src/server/fresh.js"), [...["// fixed", "// by", "// the run"], ...lines].join("\n") + "\n");
  execFileSync("git", ["-C", f.source, "add", "-A"]);
  execFileSync("git", ["-C", f.source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fix"]);
  await f.read("src/server/fresh.js", { start: 1, limit: 5 });
  await assert.rejects(f.tick(1), /1 of 1 range\(s\) not read with every line: `src\/server\/fresh\.js:1-5`/u);
  await f.read("src/server/fresh.js");
  await f.tick(1);
});

// Genesis 1.10.63 (21 Dec 2026) words a pass's runs without "deeply": its whole run is its pass request ("Review the
// whole app."), its run over the changes "Review: the changes since commit <c>, judged against the whole app.". Both
// are deep runs Vibe64 gates; the earlier wordings still are.
test("a run Genesis 1.10.63 words without “deeply” is gated as a deep run, whole or since a commit", async (t) => {
  const whole = await fixture(t, { plan: PLAN.replace(`Deep run: ${REQUEST}`, "Deep run: Review the whole app.") });
  await whole.read("src/server/orders.js");
  await assert.rejects(whole.tick(1), /2 of 3 file\(s\) not read in full/u);
  await whole.read("README.md");
  await whole.read("src/server/users.js");
  await whole.tick(1);
  const request = `Review: the changes since commit ${SINCE}, judged against the whole app.`;
  const since = await fixture(t, { plan: sincePlan("`src/client/app.js:1-12`, `src/client/app.js:30-40`").replace(SINCE_REQUEST, request),
    requestText: `Run ${request}`, changes: SINCE_CHANGES });
  assert.deepEqual((await since.status()).scope, { kind: "since", commit: SINCE });
  await since.read("src/client/app.js", { start: 1, limit: 12 });
  await assert.rejects(since.tick(1), /1 of 2 range\(s\) not read with every line: `src\/client\/app\.js:30-40`/u);
});

// 23 Dec 2026, a project's Review pass: its fixer commits changed 677 files in 124 of its 149 parts after they were read, so
// its plan completed only once the person had accepted each of those parts as it is. The owner (OWN_CHANGES_RULE): a file
// read in full stays read through the session's own changes, committed or not; it needs a new read only after a change
// from outside (main's commits an Update or Save brought in, a merge) or an edit made after Vibe64's last snapshot, the one it
// takes as it sends the plan's Review and Deslop (with none sent, each tick's own fresh snapshot: further below).
const head = (f) => execFileSync("git", ["-C", f.source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const commitAll = (f, message) => {
  execFileSync("git", ["-C", f.source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", message]);
  return head(f);
};
const ORDERS = (value) => `export function orders() {\n  return [${value}];\n}\n`;
const readServer = async (f) => {
  for (const name of ["src/server/orders.js", "src/server/users.js", "README.md"]) await f.read(name);
};
const serverMissing = async (f) => (await f.status()).parts[0].missingFiles.toSorted();

test("a file read in full stays read after the session's own commits the plan's Review and Deslop reviewed", async (t) => {
  const f = await fixture(t, { committed: true });
  const canonical = head(f);
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  commitAll(f, "Fix orders");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS("1, 2"));
  commitAll(f, "Fix orders again");
  // A caller that gives no session's own changes (no `reviewed`, as this fixture's sources) judges every change as one
  // from outside: the file is read again. A session's sources give them at every tick (planOwnChanges, below).
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
  // Vibe64 sends the Review and Deslop: it records the session's HEAD, which the next plan's base clears.
  const session = { sessionId: "deep-run-session",
    metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: f.source, canonical_commit: canonical } };
  const written = {};
  const store = { writeMetadataValue: async (id, name, value) => { written[name] = value; }, readMetadataValue: async (id, name) => written[name] || "" };
  await rememberPlanReviewCommit(store, session);
  const reviewed = planReviewedCommits({ metadata: { ...session.metadata, ...written } });
  f.sources.reviewed = async () => reviewed;
  assert.deepEqual(reviewed, { commit: head(f), canonical });
  assert.deepEqual(await serverMissing(f), []);
  await f.tick(1);
  await rememberAfterPlanBase(store, session);
  assert.deepEqual(planReviewedCommits({ metadata: { ...session.metadata, ...written } }), { commit: "", canonical: "" });
});

test("an own change after the reviewed commit, committed or edited after the snapshot, still needs a new read", async (t) => {
  const f = await fixture(t, { committed: true });
  const canonical = head(f);
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  const fixed = commitAll(f, "Fix orders");
  f.sources.reviewed = async () => ({ commit: fixed, canonical });
  assert.deepEqual(await serverMissing(f), []);
  // A commit after the one the Review and Deslop started at.
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(2));
  commitAll(f, "A later fix");
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/orders\.js`/u);
  // Reviewed through it, then an edit not committed. The marker stands for the plan's Review and Deslop snapshot, so this
  // edit is one made after the snapshot, which still needs a new read (before any review, a tick's own fresh snapshot
  // would hold it: planOwnChanges, below).
  const through = head(f);
  f.sources.reviewed = async () => ({ commit: through, canonical });
  assert.deepEqual(await serverMissing(f), []);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(3));
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
});

test("a change from outside, main's commit an Update brought in or a merged branch, still needs a new read", async (t) => {
  const f = await fixture(t, { committed: true });
  const start = head(f);
  await readServer(f);
  // Update: main's commit changed users.js, and the session's work now starts from it, the canonical history it last saw.
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  const canonical = commitAll(f, "Main's change");
  // A branch brought in changes README.md, and the session's own fix changes it again.
  execFileSync("git", ["-C", f.source, "branch", "side", start]);
  execFileSync("git", ["-C", f.source, "worktree", "add", "-q", path.join(f.root, "side"), "side"]);
  await writeFile(path.join(f.root, "side", "README.md"), "# Shop\n\nFrom another branch.\n");
  execFileSync("git", ["-C", path.join(f.root, "side"), "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "Side"]);
  execFileSync("git", ["-C", f.source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "-q", "--no-ff", "-m", "Bring in side", "side"]);
  await writeFile(path.join(f.source, "README.md"), "# Shop\n\nFrom another branch, fixed.\n");
  commitAll(f, "Fix the readme");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  const fixed = commitAll(f, "Fix orders");
  f.sources.reviewed = async () => ({ commit: fixed, canonical });
  // Only the session's own fix stays read.
  assert.deepEqual(await serverMissing(f), ["README.md", "src/server/users.js"]);
});

// The same rule for a pass that leaves its fixes uncommitted until Save (23 Dec 2026, a project's Review pass: none of
// its 396 refused files' fixes was committed): Vibe64's snapshot of the working tree, taken as it sends the plan's Review
// and Deslop, holds them as its own change on HEAD.
async function sendReview(f, canonical) {
  const session = { sessionId: "deep-run-session",
    metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: f.source, canonical_commit: canonical } };
  const written = {};
  await rememberPlanReviewCommit({ writeMetadataValue: async (id, name, value) => { written[name] = value; } }, session);
  const reviewed = planReviewedCommits({ metadata: { ...session.metadata, ...written } });
  f.sources.reviewed = async () => reviewed;
  return reviewed.commit;
}

test("an uncommitted fix after a read stays read in the Review and Deslop's snapshot; an edit after it needs a new read", async (t) => {
  const f = await fixture(t, { committed: true });
  const canonical = head(f);
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
  const snapshot = await sendReview(f, canonical);
  assert.notEqual(snapshot, canonical);
  // The snapshot is a commit of its own: HEAD, the index and the files are as they were.
  assert.equal(head(f), canonical);
  assert.equal(execFileSync("git", ["-C", f.source, "status", "--porcelain"], { encoding: "utf8" }), " M src/server/orders.js\n");
  assert.deepEqual(await serverMissing(f), []);
  await f.tick(1);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(2));
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
});

test("a committed fix and an uncommitted one after it, both in the snapshot, keep the file read", async (t) => {
  const f = await fixture(t, { committed: true });
  const canonical = head(f);
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  commitAll(f, "Fix orders");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS("1, 2"));
  await sendReview(f, canonical);
  assert.deepEqual(await serverMissing(f), []);
});

test("an Update's change in HEAD needs a new read, beside the session's uncommitted fixes in the snapshot", async (t) => {
  const f = await fixture(t, { committed: true });
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  await writeFile(path.join(f.source, "README.md"), "# Shop\n\nFrom main.\n");
  const canonical = commitAll(f, "Main's change, brought in by an Update");
  await writeFile(path.join(f.source, "README.md"), "# Shop\n\nFrom main, fixed.\n");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  await sendReview(f, canonical);
  assert.deepEqual(await serverMissing(f), ["README.md", "src/server/users.js"]);
});

// 23 Dec 2026: with a pass's 785 uncommitted fixes, its plan read asked Git for each file's old lines one call at a time,
// and a second read coverage query read the whole index again: the plan read passed its 15 s limit. The session's own
// changes cost one Git call of each kind, whatever the number of files, and one read coverage query.
test("a plan read judges the session's own changes with one Git call of each kind, whatever the number of files", async (t) => {
  const generated = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`src/server/generated/file${index}.js`, `export const n = ${index};\n`]));
  const f = await fixture(t, { files: { ...FILES, ...generated }, committed: true });
  const canonical = head(f);
  await readServer(f);
  for (const name of Object.keys(generated)) await f.read(name);
  for (const name of ["src/server/orders.js", ...Object.keys(generated)]) await writeFile(path.join(f.source, name), "export const fixed = true;\n");
  await sendReview(f, canonical);
  const calls = [];
  const inner = f.sources.git;
  f.sources.git = (root, args, options) => {
    calls.push(args.filter((arg, index) => arg !== "-c" && args[index - 1] !== "-c").slice(0, 2).join(" "));
    return inner(root, args, options);
  };
  assert.deepEqual(await serverMissing(f), []);
  assert.deepEqual(calls.filter((call) => call.startsWith("cat-file")), ["cat-file --batch"]);
  assert.equal(calls.filter((call) => call.startsWith("hash-object")).length, 1);
  assert.equal(calls.filter((call) => call.startsWith("log")).length, 1);
});

// 23 Dec 2026, the same pass once its six commits were in: every plan read judged each of its 785 changed files at all
// six earlier versions, read in full now or not, and took 5 s on the workspace (18-20 s in its editor). An earlier
// version is asked only for a file not read in full now, so files read in full now cost no Git call at all.
test("a plan read asks Git for no earlier version of a file that is read in full as it is now", async (t) => {
  const generated = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`src/server/generated/file${index}.js`, `export const n = ${index};\n`]));
  const f = await fixture(t, { files: { ...FILES, ...generated }, committed: true });
  const canonical = head(f);
  await readServer(f);
  for (const name of Object.keys(generated)) {
    await f.read(name);
    await writeFile(path.join(f.source, name), "export const fixed = true;\n");
    await f.read(name);
  }
  await sendReview(f, canonical);
  const calls = [];
  const inner = f.sources.git;
  f.sources.git = (root, args, options) => {
    calls.push(args.filter((arg, index) => arg !== "-c" && args[index - 1] !== "-c").slice(0, 2).join(" "));
    return inner(root, args, options);
  };
  assert.deepEqual(await serverMissing(f), []);
  assert.deepEqual(calls.filter((call) => /^(cat-file|ls-tree|rev-parse)/u.test(call)), []);
});

// Before the plan's Review and Deslop (a hosted Master pass, 23 Dec 2026), every own fix a pass made while building its
// plan un-read its file, so each fix asked for another read. With no snapshot yet, each tick judges the session's own
// changes against a fresh snapshot of the working tree, which writes nothing; changes from outside still need a read.
const sessionOf = (f, canonical) => ({ sessionId: "deep-run-session",
  metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: f.source, canonical_commit: canonical } });
const gitOut = (f, ...args) => execFileSync("git", ["-C", f.source, ...args], { encoding: "utf8" });

test("with no Review and Deslop sent, a file read in full stays read through the session's own fixes, committed or not", async (t) => {
  const f = await fixture(t, { committed: true });
  const canonical = head(f);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  commitAll(f, "Fix orders");
  assert.deepEqual(await serverMissing(f), []);
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"fixed\"];\n");
  assert.deepEqual(await serverMissing(f), []);
  await f.tick(1);
  // The snapshot is no one's: HEAD, the index, the stash and the files are as they were.
  const committedHead = gitOut(f, "rev-parse", "HEAD").trim();
  await f.status();
  assert.equal(gitOut(f, "rev-parse", "HEAD").trim(), committedHead);
  assert.equal(gitOut(f, "status", "--porcelain"), " M src/server/users.js\n");
  assert.equal(gitOut(f, "stash", "list"), "");
});

test("with no Review and Deslop sent, a change an Update brought in still needs a new read", async (t) => {
  const f = await fixture(t, { committed: true });
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  const canonical = commitAll(f, "Main's change, brought in by an Update");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  assert.deepEqual(await serverMissing(f), ["src/server/users.js"]);
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
});

// A Master pass's catch-up round (Genesis 1.10.65) runs a settled pass again over the changes since the commit it had
// seen through: its request is the Master pass's, which names no commit, and Genesis's run log records the commit.
const SINCE_FULL = SINCE.padEnd(40, "0");
const masterRun = (seenThrough, request = "Run every pass.") => async () => ({ state: "running", request,
  passes: [{ id: "review", title: "Review", state: "catching-up", seenThrough: { id: seenThrough, short: seenThrough.slice(0, 7) } },
    { id: "security", title: "Security pass", state: "to-do", seenThrough: null }] });
const catchUp = (sources) => ({ plan: sincePlan("`src/client/app.js:1-12`, `src/client/app.js:30-40`"), requestText: "Run every pass.",
  changes: SINCE_CHANGES, sources });

test("a catch-up run since a commit is accepted when the Master pass's run log has a pass settled through that commit", async (t) => {
  const f = await fixture(t, catchUp({ runLog: masterRun(SINCE_FULL) }));
  assert.deepEqual((await f.status()).scope, { kind: "since", commit: SINCE });
});

test("a run since a commit neither the request nor the Master pass's run log names is refused, and nothing is planned", async (t) => {
  const unasked = (error) => error.code === "vibe64_deep_run_scope_unasked" && /does not name that commit/u.test(error.message);
  await assert.rejects(fixture(t, catchUp({})), unasked);
  await assert.rejects(fixture(t, catchUp({ runLog: masterRun("f".repeat(40)) })), unasked);
  // Another Master pass's log, or none, vouches for nothing.
  await assert.rejects(fixture(t, catchUp({ runLog: masterRun(SINCE_FULL, "Run the security and review passes.") })), unasked);
  await assert.rejects(fixture(t, catchUp({ runLog: async () => ({ state: "none" }) })), unasked);
});

// A hosted Master pass, 23 Dec 2026: one folder's parts listed every one of 3,112 paths and the plan was refused for size.
const GLOB_PLAN = [
  "# Review deeply", "", `Deep run: ${REQUEST}`, "",
  "- [ ] Part 1: server", "  Files: `src/server/*.js`, `README.md`",
  "- [ ] Part 2: client", "  Files: `src/client/`",
  "- [ ] Part 3: the big client file", "  Files: `src/client/b*.js`",
  "- [ ] Cross-subsystem pass", ""
].join("\n");

test("a plan whose parts name folders and globs covers the inventory, and its ticks count each part's expanded files", async (t) => {
  const f = await fixture(t, { plan: GLOB_PLAN });
  await f.read("src/client/app.js");
  await f.tick(2);
  await f.read("src/server/orders.js");
  await f.read("README.md");
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
  const counts = (await f.status()).parts.map((part) => [part.files, part.readInFull]);
  assert.deepEqual(counts, [[3, 2], [1, 1], [1, 0]]);
});

test("the refusal asking for parts says to name folders and globs, and names both entries of a tie", async (t) => {
  const missing = GLOB_PLAN.replace("`src/client/b*.js`", "`src/client/big.js`").replace("`README.md`", "`src/server/users.js`");
  await assert.rejects(fixture(t, { plan: missing }), (error) => {
    assert.equal(error.code, "vibe64_deep_run_inventory_mismatch");
    assert.match(error.message, /no part names 1 inventory file\(s\): `README\.md`/u);
    assert.match(error.message, /name folders \(`dir\/`\) and globs \(`dir\/\*\*\/\*\.test\.js`\) rather than every file; list a file alone only to split it out of its folder/u);
    return true;
  });
  // `src/client/b*.js` and `src/client/*g.js`: the same literal prefix and as many literal characters.
  const tied = GLOB_PLAN.replace("`src/client/b*.js`", "`src/client/*g.js`").replace("`src/client/`", "`src/client/*p.js`, `src/client/b*.js`");
  await assert.rejects(fixture(t, { plan: tied }), (error) => {
    assert.match(error.message, /two parts name 1 file\(s\) equally: `src\/client\/big\.js` \(`src\/client\/b\*\.js` in “Part 2: client”, `src\/client\/\*g\.js` in “Part 3: the big client file”\)/u);
    return true;
  });
  // A run since a commit names its changed ranges, never a glob.
  await assert.rejects(fixture(t, { plan: sincePlan("`src/client/*.js`"), requestText: `Run ${SINCE_REQUEST}`, changes: SINCE_CHANGES }),
    (error) => error.code === "vibe64_deep_run_inventory_mismatch" && /`path:start-end`/u.test(error.message) && /`src\/client\/\*\.js`/u.test(error.message));
});

// Completing the plan is its Review and Deslop's last act: Vibe64 takes the snapshot again as that review completes and
// judges against it, so the review's own edits count; changes from outside, and an edit after that snapshot, still need
// a read.
const readAll = async (f) => {
  await readServer(f);
  await f.read("src/client/app.js");
  await f.read("src/client/big.js", { limit: 2000 });
  await f.read("src/client/big.js", { start: 2001, limit: 2000 });
};
const PROVEN = PLAN.replaceAll("- [ ] ", "- [x] ").replace("- [x] Cross-subsystem pass",
  "- [x] Cross-subsystem pass\n  Checked: by hand — a reading across the parts, which no automated check covers: read where the client calls the server");

/** A session whose metadata the review's marker is written to, and its own changes as deepRunSources gives them. */
function reviewSession(f, canonical) {
  const written = { canonical };
  const session = () => ({ sessionId: "deep-run-session", metadata: { ...sessionOf(f, written.canonical).metadata,
    ...(written.plan_review_commit ? { plan_review_commit: written.plan_review_commit } : {}) } });
  const store = { writeMetadataValue: async (id, name, value) => { written[name] = value; } };
  f.sources.reviewed = () => planOwnChanges(session());
  f.sources.reviewedNow = () => retakePlanReviewCommit(session());
  f.sources.keepReviewed = (commit) => keepPlanReviewCommit(store, session(), commit);
  return { written, session, store };
}

test("completing the plan judges against the snapshot taken again as its Review and Deslop completes: the review's own edits count", async (t) => {
  const f = await fixture(t, { committed: true });
  const review = reviewSession(f, head(f));
  await readAll(f);
  await rememberPlanReviewCommit(review.store, review.session());
  const sent = review.written.plan_review_commit;
  assert.match(sent, /^[a-f0-9]{40}$/u);
  await f.agent("write", "review", { text: PROVEN });
  // The review fixes a file it had read: an edit after the snapshot it was sent with.
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
  await f.agent("complete", "review");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
  // The snapshot taken as it completed is the review's marker now, and holds its edit.
  assert.notEqual(review.written.plan_review_commit, sent);
  assert.equal(gitOut(f, "show", `${review.written.plan_review_commit}:src/server/orders.js`), ORDERS(1));
});

test("an Update between the review's start and its complete, or an edit after the snapshot taken then, still needs a read", async (t) => {
  const f = await fixture(t, { committed: true });
  const review = reviewSession(f, head(f));
  await readAll(f);
  await rememberPlanReviewCommit(review.store, review.session());
  const sent = review.written.plan_review_commit;
  await f.agent("write", "review", { text: PROVEN });
  // An Update brings main's change to users.js in: the canonical history the session last saw moves to it.
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  review.written.canonical = commitAll(f, "Main's change, brought in by an Update");
  // A fix of the review's own, after its snapshot: a refused complete leaves the snapshot it was sent with as its marker.
  await writeFile(path.join(f.source, "README.md"), "# Shop\n\nFixed.\n");
  await assert.rejects(f.agent("complete", "review"), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
  assert.equal(review.written.plan_review_commit, sent, "a refused complete keeps the review's marker: nothing changed");
  await f.read("src/server/users.js");
  // An edit between the snapshot taken at complete and its judgement.
  f.sources.reviewedNow = async () => {
    const taken = await retakePlanReviewCommit(review.session());
    await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(5));
    return taken;
  };
  await assert.rejects(f.agent("complete", "review"), /1 of 3 file\(s\) not read in full: `src\/server\/orders\.js`/u);
  assert.equal(review.written.plan_review_commit, sent, "a refused complete keeps the review's marker: nothing changed");
  assert.equal((await readWorkPlan(f.context)).status, "active");
});

// The refusal once said "never read a file again for them" and then named when a file needs one: one rule, in one
// constant. The plan command's help no longer says it: a pass's ledger never sends a file back (24 Dec 2026, plan item 11).
test("the refusal says one rule about when a file needs a new read, and the plan command's help none", async (t) => {
  assert.equal(OWN_CHANGES_RULE, "A file read in full stays read through the session's own changes, committed or not. It needs a " +
    "new read only after a change from outside (main's commits an Update or Save brought in, a merge) or an edit made after " +
    "Vibe64's last snapshot.");
  const f = await fixture(t);
  await assert.rejects(f.tick(1), (error) => {
    assert.equal(error.code, "vibe64_deep_run_unread");
    assert.doesNotMatch(error.message, /never read a file again/u);
    assert.ok(error.message.includes(OWN_CHANGES_RULE), error.message);
    return true;
  });
  const help = planCommandSource("VIBE64_CONTROL", "/control.json");
  assert.doesNotMatch(help, /never read a file again/u);
  assert.ok(!help.includes(JSON.stringify(OWN_CHANGES_RULE)));
});

// 23 Dec 2026: every plan read, tick and plan view ran a coverage query over the whole inventory and wrote deep-run.json.
// Counts are kept with their key (the plan, the source's state, and the coverage index's generation) and reused.
function countQueries(f) {
  const inner = createReadCoverage({ sourceRoot: f.source, transcripts: f.sources.transcripts,
    stateDirectory: path.join(f.root, "deep-run-session", "plans", "read-coverage"), resolveTurn: async () => null, git: f.sources.git });
  // reads: the coverage queries made; files: each query's files.
  const counted = { reads: 0, files: [] };
  f.sources.coverage = { ...inner, read: (query) => {
    counted.reads += 1;
    counted.files.push([...query.files].sort());
    return inner.read(query);
  } };
  return counted;
}

test("two plan reads with nothing changed make one coverage query; new reads, a changed file or a tick make another", async (t) => {
  const f = await fixture(t, { committed: true });
  const queries = countQueries(f);
  const record = path.join(f.root, "deep-run-session", "plans", "deep-run.json");
  await f.read("src/client/app.js");
  const first = await f.status();
  const written = await readFile(record, "utf8");
  assert.deepEqual(await f.status(), first);
  assert.equal(queries.reads, 1);
  // Nothing changed: deep-run.json is left as it was.
  assert.equal(await readFile(record, "utf8"), written);
  await f.read("src/server/orders.js");
  assert.equal((await f.status()).parts[0].readInFull, 1);
  assert.equal(queries.reads, 2);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  assert.equal((await f.status()).parts[0].readInFull, 0);
  assert.equal(queries.reads, 3);
  // A tick recomputes the parts it ticks.
  await f.read("src/client/big.js", { limit: 2000 });
  await f.read("src/client/big.js", { start: 2001, limit: 2000 });
  await f.tick(2);
  assert.equal(queries.reads, 4);
  // Its counts are kept for the plan as ticked, so the next read makes no query.
  assert.equal((await f.status()).parts[1].mark, 1);
  assert.equal(queries.reads, 4);
});

// A project, 23 Dec 2026: 609 of 1,527 files read again after 9 Saves. Each Save made a commit on the saved version and moved
// the canonical commit, so the session's own changes started again there, and every fix saved before then un-read its
// file. Own changes now run from the canonical commit as the deep run started; only main's commits an Update brought in,
// which are no Save of this session's, are from outside.
test("a file read, fixed by the session and saved twice stays read; a change an Update brought in between the Saves needs a read", async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-state-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const sessionId = "deep-run-session";
  const saved = (commit, by = sessionId) => recordSavedVersions({ projectRuntimeRoot: stateRoot,
    saves: [{ commit, repository: "", savedAt: new Date().toISOString(), sessionId: by }] });
  const state = { canonical: "" };
  const f = await fixture(t, { committed: true, sources: (source) => ({
    // The canonical commit the session's record names as the run starts: its source's first commit here.
    ownChangesStart: () => state.canonical || execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    savedCommits: () => sessionSavedCommits({ projectRuntimeRoot: stateRoot, sessionId }),
    reviewKey: () => state.canonical
  }) });
  state.canonical = head(f);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, state.canonical));
  await readServer(f);
  // The first Save: the session's fix, a commit on the saved version, which the canonical commit moves to.
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  state.canonical = commitAll(f, "Save: fix orders");
  // Save moves the canonical commit before it records its commits: until then the commit is no Save of this session's.
  assert.deepEqual(await serverMissing(f), ["src/server/orders.js"]);
  await saved(state.canonical);
  assert.deepEqual(await serverMissing(f), []);
  // An Update brings in another session's Save, which changed users.js.
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  state.canonical = commitAll(f, "Another session's Save");
  await saved(state.canonical, "another-session");
  // The second Save, of a fix on top of it.
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS("1, 2"));
  state.canonical = commitAll(f, "Save: fix orders again");
  await saved(state.canonical);
  assert.deepEqual(await serverMissing(f), ["src/server/users.js"]);
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
  await f.read("src/server/users.js");
  // An uncommitted fix after the Saves is the session's own too.
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(3));
  assert.deepEqual(await serverMissing(f), []);
  await f.tick(1);
});

// A Save brings main's commits in too: it puts the session's commit on top of main, so the canonical history it moves to
// holds a commit from main under the session's own. Only the commit Save recorded as the session's is its own.
test("a change from main a Save brought in under the session's own saved commit needs a read; the session's own change stays read", async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-deep-run-state-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const sessionId = "deep-run-session";
  const state = { canonical: "" };
  const f = await fixture(t, { committed: true, sources: (source) => ({
    ownChangesStart: () => state.canonical || execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    savedCommits: () => sessionSavedCommits({ projectRuntimeRoot: stateRoot, sessionId }),
    reviewKey: () => state.canonical
  }) });
  state.canonical = head(f);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, state.canonical));
  await readServer(f);
  // The Save: main's commit, which changed users.js, then the session's fix of orders.js on top of it, which the
  // canonical commit moves to and Save records as the session's.
  await writeFile(path.join(f.source, "src/server/users.js"), "export const users = [\"main\"];\n");
  commitAll(f, "Main's change, brought in by the Save");
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  state.canonical = commitAll(f, "Save: fix orders");
  await recordSavedVersions({ projectRuntimeRoot: stateRoot,
    saves: [{ commit: state.canonical, repository: "", savedAt: new Date().toISOString(), sessionId }] });
  assert.deepEqual(await serverMissing(f), ["src/server/users.js"]);
  await assert.rejects(f.tick(1), /1 of 3 file\(s\) not read in full: `src\/server\/users\.js`/u);
  await f.read("src/server/users.js");
  assert.deepEqual(await serverMissing(f), []);
  await f.tick(1);
});

// 23 Dec 2026 (the plan's review): an acceptance worked out its counts' key again before it stored them, so a file
// edited after the counts were read was stored as read under the newer key, and the plan view kept the stale counts.
// An acceptance now leaves the kept counts as they are, each held by its files' stats (sourceState).
test("an acceptance stores no counts a file edited meanwhile would leave stale: it needs a new read", async (t) => {
  const f = await fixture(t, { committed: true });
  countQueries(f);
  for (const name of ["src/server/orders.js", "src/server/users.js", "README.md"]) await f.read(name);
  assert.equal((await f.status()).parts[0].readInFull, 3);
  // The person's acceptance of the client part, and an edit of a read server file while it runs, after its query.
  const { read } = f.sources.coverage;
  let edited = false;
  f.sources.coverage.read = async (query) => {
    const answer = await read(query);
    if (!edited) {
      edited = true;
      await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS("\"edited\""));
    }
    return answer;
  };
  await acceptDeepRunPartAsIs(f.context, { parts: [{ item: 1, reason: "Generated." }], ...await revisions(f.context) }, "Ada", async () => f.sources);
  assert.ok(edited);
  f.sources.coverage.read = read;
  const parts = (await f.status()).parts;
  assert.equal(parts[1].accepted?.by, "Ada");
  assert.equal(parts[0].readInFull, 2, "the edited file needs a new read");
});

// 23 Dec 2026, the plan's Review: the own-changes snapshot was `git stash create`, which writes the session's index under
// `index.lock`: a pass's own `git commit` beside a tick was refused, and with the lock held the snapshot fell back to HEAD
// without a word, so every uncommitted fix un-read its file. It left untracked files out too, though the inventory has
// them. The snapshot now writes a temporary index of its own.
test("a tick's own-changes snapshot takes no index lock: with the session's index locked, an uncommitted fix after a full read stays read", async (t) => {
  const f = await fixture(t, { committed: true });
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, head(f)));
  await readServer(f);
  await writeFile(path.join(f.source, "src/server/orders.js"), ORDERS(1));
  // A commit of the session's own is running: it holds the lock.
  const lock = path.join(f.source, ".git", "index.lock");
  await writeFile(lock, "a commit running beside the tick");
  const index = await readFile(path.join(f.source, ".git", "index"));
  assert.deepEqual(await serverMissing(f), []);
  assert.equal(await readFile(lock, "utf8"), "a commit running beside the tick", "the lock is the commit's, untouched");
  assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index, "the session's index is untouched");
});

test("the own-changes snapshot holds the session's untracked inventory files, and leaves its index and files as they were", async (t) => {
  const f = await fixture(t, { committed: true, files: { ...FILES, "src/server/added.js": "export const added = 1;\n" } });
  // The session made the file and never committed it.
  execFileSync("git", ["-C", f.source, "rm", "-q", "--cached", "src/server/added.js"]);
  const canonical = commitAll(f, "Leave the session's new file untracked");
  const index = await readFile(path.join(f.source, ".git", "index"));
  const { commit } = await retakePlanReviewCommit(sessionOf(f, canonical));
  assert.notEqual(commit, canonical, "the untracked file is an own change of the snapshot's");
  assert.equal(gitOut(f, "show", `${commit}:src/server/added.js`), "export const added = 1;\n");
  assert.equal(gitOut(f, "rev-parse", `${commit}^`).trim(), canonical);
  assert.equal(gitOut(f, "status", "--porcelain"), "?? src/server/added.js\n", "the file stays the session's untracked file");
  assert.deepEqual(await readFile(path.join(f.source, ".git", "index")), index, "the session's index is untouched");
});

// A file the canonical history doesn't have is the session's own from its first line: a read of it in full, at any of its
// versions, stays read through the session's own changes up to the snapshot, and an edit after the snapshot needs a read.
const untrackedFixture = async (t) => {
  const f = await fixture(t, { committed: true, files: { ...FILES, "src/server/added.js": "export const added = 1;\n" } });
  // The session made the file and never committed it.
  execFileSync("git", ["-C", f.source, "rm", "-q", "--cached", "src/server/added.js"]);
  return { f, canonical: commitAll(f, "Leave the session's new file untracked") };
};

test("an untracked inventory file read in full and then edited stays read", async (t) => {
  const { f, canonical } = await untrackedFixture(t);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  await readServer(f);
  await f.read("src/server/added.js");
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = 2;\n");
  assert.deepEqual(await serverMissing(f), []);
  // Committed by the session's own commit, and edited again, it is still the session's own.
  execFileSync("git", ["-C", f.source, "add", "src/server/added.js"]);
  commitAll(f, "Add the session's new file");
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = 3;\n");
  assert.deepEqual(await serverMissing(f), []);
});

// 23 Dec 2026, the plan's third review: a file judged at any version counted only full reads that saw its line count
// now, so the session's own new file, read in full and then fixed to more lines, was refused as unread.
test("an untracked inventory file read in full and then given two more lines stays read", async (t) => {
  const { f, canonical } = await untrackedFixture(t);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  await readServer(f);
  await f.read("src/server/added.js");
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = 1;\nexport const more = 2;\nexport const most = 3;\n");
  assert.deepEqual(await serverMissing(f), []);
});

test("an untracked file read in full and edited after the Review and Deslop's snapshot needs a new read", async (t) => {
  const { f, canonical } = await untrackedFixture(t);
  await readServer(f);
  await f.read("src/server/added.js");
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = 2;\n");
  await sendReview(f, canonical);
  assert.deepEqual(await serverMissing(f), []);
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = 3;\n");
  assert.deepEqual(await serverMissing(f), ["src/server/added.js"]);
});

// 23 Dec 2026, the plan's Review: any pass's seen-through commit vouched for a catch-up, from a log entry whose request the
// running request merely contained. Only the pass the run belongs to, in this run's own entry, vouches now.
const SECURITY_SINCE = `Security pass: the changes since commit ${SINCE}, judged against the whole app.`;
const securityCatchUp = (sources, requestText = "Run every pass.") => ({ ...catchUp(sources), requestText,
  plan: sincePlan("`src/client/app.js:1-12`, `src/client/app.js:30-40`").replace(`Deep run: ${SINCE_REQUEST}`, `Deep run: ${SECURITY_SINCE}`) });
const settledRun = (settled, request = "Run every pass.") => async () => ({ state: "running", request, passes: [
  { id: "review", title: "Review", state: "settled", seenThrough: settled.review ? { id: settled.review, short: settled.review.slice(0, 7) } : null },
  { id: "security", title: "Security pass", state: "catching-up",
    seenThrough: settled.security ? { id: settled.security, short: settled.security.slice(0, 7) } : null }] });

test("a catch-up is vouched for only by its own pass's seen-through commit, in this run's own log entry", async (t) => {
  const unasked = (error) => error.code === "vibe64_deep_run_scope_unasked";
  // Only Review settled through the commit: the Security catch-up from it is no run the request asked for.
  await assert.rejects(fixture(t, securityCatchUp({ runLog: settledRun({ review: SINCE_FULL }) })), unasked);
  const f = await fixture(t, securityCatchUp({ runLog: settledRun({ security: SINCE_FULL }) }));
  assert.deepEqual((await f.status()).scope, { kind: "since", commit: SINCE });
  // A request that only contains the log entry's is another run's: the refusal says the log has no entry for it.
  await assert.rejects(fixture(t, securityCatchUp({ runLog: settledRun({ security: SINCE_FULL }) },
    "Run every pass.\nThen tell me which passes found nothing.")), (error) => unasked(error) &&
    /the Master pass's run log has no entry for this request\./u.test(error.message) && !/settled through it/u.test(error.message));
});

// 23 Dec 2026, the plan's second review: the own-changes snapshot throws when it can't be written (the checkpoint disk
// budget refuses the session's untracked files), and that throw failed the whole plan view and the review's handoff.
// The review goes on, saying why, and no marker is recorded. A plan view and a tick before the review take no snapshot
// (hot patch 2's evidence, 23 Dec 2026: 6 to 9 s each with ~1,300 changed files): they count, whatever the budget.
test("a snapshot that can't be taken leaves the plan view and a tick counting and the review working, saying why, and records no marker", async (t) => {
  const { f, canonical } = await untrackedFixture(t);
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  await readServer(f);
  const budget = process.env.VIBE64_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES;
  process.env.VIBE64_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES = "1";
  t.after(() => {
    if (budget === undefined) delete process.env.VIBE64_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES;
    else process.env.VIBE64_CHECKPOINT_TEMPORARY_DISK_BUDGET_BYTES = budget;
  });
  const status = await f.status();
  assert.equal(status.request, REQUEST);
  assert.equal(status.problem, undefined);
  assert.deepEqual(status.parts.map((part) => [part.files, part.readInFull]), [[4, 3], [2, 0]], "the untracked file needs its read");
  assert.match((await readWorkPlan(f.context)).text, /Deep run: /u, "the plan itself reads");
  await assert.rejects(f.tick(1), (error) => error.code === "vibe64_deep_run_unread" && /`src\/server\/added\.js`/u.test(error.message));
  await f.read("src/server/added.js");
  await f.tick(1);
  // The review is sent: its message says the snapshot couldn't be taken and why, and no marker is recorded.
  const records = createAssistantRoutingRecords({ routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: {}, publish: async () => {}, listPasses: async () => { throw new Error("No Genesis here."); } });
  const written = {};
  const context = { session: sessionOf(f, canonical), runtime: { store: { writeMetadataValue: async (id, name, value) => { written[name] = value; } } } };
  const message = await records.planReviewMessage(context, { input: { message: "Build it." } });
  assert.equal(written.plan_review_commit, undefined, "no marker");
  assert.match(message, /\[Vibe64: the deep run's snapshot of the session's working tree couldn't be taken, so none is recorded for this review: Vibe64 refused this checkpoint/u);
});

// The session's own new file stays read through its own changes only while nothing from outside changed it: an Update's
// commit from main that changes it needs a new read (ownChangeVersions' created-file rule).
test("a file the session made and read, which an Update's commit from main then changed, needs a new read", async (t) => {
  const { f, canonical: base } = await untrackedFixture(t);
  // The run's own changes start where the session's work did, before it made the file.
  const recordFile = path.join(f.root, "deep-run-session", "plans", "deep-run.json");
  await writeFile(recordFile, JSON.stringify({ ...JSON.parse(await readFile(recordFile, "utf8")), ownChangesFrom: base }) + "\n");
  execFileSync("git", ["-C", f.source, "add", "src/server/added.js"]);
  const own = commitAll(f, "Add the session's new file");
  f.sources.savedCommits = async () => [own];
  await readServer(f);
  await f.read("src/server/added.js");
  await writeFile(path.join(f.source, "src/server/added.js"), "export const added = \"main\";\n");
  const canonical = commitAll(f, "Main's change, brought in by an Update");
  f.sources.reviewed = () => planOwnChanges(sessionOf(f, canonical));
  assert.deepEqual(await serverMissing(f), ["src/server/added.js"]);
});
