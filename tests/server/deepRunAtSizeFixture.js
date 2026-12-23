// A deep run at a Master pass's size, for the tests of what its plan commands cost (deepRunIncrementalCounts,
// deepRunIncrementalGate, deepRunCountsRestart, deepRunCountsRefreshing): `parts` parts of FILES files each, `dirty` of each part's files changed
// and not committed, each part's helper having read all but its part's last file in full. 23 Dec 2026, hot patch 2: a
// pass session of ~150 parts with ~1,300 changed files spent 11 to 26 s on each plan read and tick (a `git status` key
// 2.5 to 5 s, a snapshot of the working tree 6 to 9 s, every part counted again 6 to 13 s), and a 152-part run over
// 5,673 files counted 84 s after an editor restart. Every cost is counted here, never timed: the Git processes by
// command, the files hashed, the source files read, the coverage queries and the files they ask, and the snapshots.
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { manageWorkPlan, readDeepRunStatus, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planOwnChanges, planOwnChangesStart, planReviewKey, rememberPlanReviewCommit } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";

const REQUEST = "Review the whole app.";
// 37 files a part: 150 parts are 5,550 files, the size of the run that counted 84 s.
const FILES = 37;
const LINES = 4;
const SESSION_ID = "at-size-session";

const fileName = (part, index) => `src/p${part}/f${index}.js`;
const fileText = (part, index, extra = "") =>
  Array.from({ length: LINES }, (_, line) => `export const v${line} = ${part * 1000 + index + line};`).join("\n") + "\n" + extra;

/** Claude Code's Read of a whole file, whose text is `text`, as its transcript records it. */
function readEntry(source, name, id, text) {
  const file = path.join(source, name);
  const lines = text.replace(/\n$/u, "").split("\n");
  return [
    { type: "assistant", cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } },
    { type: "user", toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
}

/**
 * The run's sources as a session gives them (deepRunSources), over the fixture at `root`, with each cost counted in
 * `counted`; `hold`, while set, is a promise each coverage query waits on before it starts.
 * @param {{ root: string, source: string, parts: number, metadata: Record<string, string> }} config
 */
function atSizeSources({ root, source, parts, metadata }) {
  const session = { sessionId: SESSION_ID, metadata };
  // reading: the coverage queries running, a view's that answered early among them.
  const counted = { git: [], hashed: 0, sourceReads: 0, queries: 0, asked: [], snapshots: 0, hold: null, reading: new Set() };
  const git = async (directory, args, { input } = {}) => {
    const command = args.filter((arg, index) => !arg.startsWith("--") && arg !== "-c" && args[index - 1] !== "-c")[0];
    counted.git.push(command);
    if (command === "hash-object") counted.hashed += String(input || "").split("\n").filter(Boolean).length;
    return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024 });
  };
  const claude = path.join(root, "claude");
  const transcripts = {
    main: [path.join(claude, "main.jsonl")],
    helpers: Array.from({ length: parts }, (_, part) => path.join(claude, "subagents", `agent-${part}.jsonl`)),
    unmeasured: []
  };
  const sessionRoot = path.join(root, SESSION_ID);
  const coverage = createReadCoverage({ sourceRoot: source, transcripts: async () => transcripts, git,
    stateDirectory: path.join(sessionRoot, "plans", "read-coverage"), resolveTurn: async () => null,
    readSourceFile: (file) => {
      counted.sourceReads += 1;
      return readFile(file, "utf8");
    } });
  const head = () => execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const sources = {
    sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, requestText: REQUEST, git,
    // A snapshot taken: the own changes are judged through a commit other than HEAD with no Review and Deslop sent.
    reviewed: async () => {
      const own = await planOwnChanges(session);
      if (!session.metadata.plan_review_commit && own.commit && own.commit !== head()) counted.snapshots += 1;
      return own;
    },
    reviewKey: () => planReviewKey(session),
    ownChangesStart: () => planOwnChangesStart(session),
    coverage: { ...coverage, read: (query) => {
      counted.queries += 1;
      counted.asked.push(...query.files);
      const reading = Promise.resolve(counted.hold).then(() => coverage.read(query));
      counted.reading.add(reading);
      return reading.finally(() => counted.reading.delete(reading));
    } }
  };
  const context = { session: { sessionId: SESSION_ID }, runtime: { store: {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") })
  } } };
  const reset = () => Object.assign(counted, { git: [], hashed: 0, sourceReads: 0, queries: 0, asked: [], snapshots: 0 });
  /** What a command cost: the parts its coverage queries asked about, by number, and the rest of the counts. */
  const cost = () => ({
    parts: [...new Set(counted.asked.map((name) => Number(/^src\/p(\d+)\//u.exec(name)?.[1])))].sort((a, b) => a - b),
    asked: counted.asked.length,
    queries: counted.queries,
    hashed: counted.hashed,
    sourceReads: counted.sourceReads,
    snapshots: counted.snapshots,
    git: [...counted.git].sort()
  });
  /** One plan view (a plan read's deep run), and what it cost. */
  const view = async () => {
    reset();
    const status = await readDeepRunStatus(context, async () => sources);
    return { status, ...cost() };
  };
  /** A plan view once no count is refreshing: one that answered early is waited for, then viewed again. */
  const viewSettled = async () => {
    let viewed = await view();
    while (viewed.status?.refreshing) {
      await Promise.allSettled([...counted.reading]);
      await new Promise((resolve) => setImmediate(resolve));
      viewed = await view();
    }
    return viewed;
  };
  /** The agent's plan write, from a read of the whole pair, and what it cost; a refusal is returned as `refused`. */
  const write = async (text) => {
    const page = await readWorkPlanPage(context);
    reset();
    const refused = await manageWorkPlan(context, { operation: "write", text, expectedRevision: page.revision,
      expectedProgressRevision: page.progressRevision, readThrough: page.readThrough }, "junior", { agent: true, deepRun: async () => sources })
      .then(() => null, (error) => error);
    return { refused, ...cost() };
  };
  return { session, sources, context, counted, view, viewSettled, write, transcripts };
}

/**
 * The deep run at its size, its plan made and its first counts worked out: `parts` parts of FILES files, the first
 * `dirtyPerPart` files of each changed and not committed, each part's helper having read all its files but the last.
 * @param {{ after: Function }} t
 * @param {{ root: string, parts: number, dirtyPerPart: number }} size
 */
async function deepRunAtSize(t, { root, parts, dirtyPerPart }) {
  const source = path.join(root, "sessions", "active", SESSION_ID, "source");
  // The start commit is written as one pack by one `git fast-import` and checked out, rather than 5,550 files written
  // and each hashed into a loose object by `git add`: the same commit and working tree, in a fraction of the time.
  const everyFile = Array.from({ length: parts }, (_, part) => Array.from({ length: FILES }, (_, index) => [part, index])).flat();
  const blob = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const start = [`commit refs/heads/main\ncommitter Test <test@example.com> ${Math.floor(Date.now() / 1000)} +0000\n${blob("start")}`,
    ...everyFile.map(([part, index]) => `M 100644 inline ${fileName(part, index)}\n${blob(fileText(part, index))}`)].join("");
  await mkdir(source, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  // No background maintenance writing in the repository after a commit of thousands of files.
  execFileSync("git", ["-C", source, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", source, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", source, "fast-import", "--quiet"], { input: start, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("git", ["-C", source, "reset", "-q", "--hard"]);
  const canonical = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  // The session's own uncommitted changes: the first files of every part.
  const dirtyText = (part, index) => fileText(part, index, index < dirtyPerPart ? "export const fixed = true;\n" : "");
  await Promise.all(everyFile.filter(([, index]) => index < dirtyPerPart)
    .map(([part, index]) => writeFile(path.join(source, fileName(part, index)), dirtyText(part, index))));
  const metadata = { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: source,
    canonical_commit: canonical };
  const run = atSizeSources({ root, source, parts, metadata });
  await mkdir(path.join(root, "claude", "subagents"), { recursive: true });
  await writeFile(run.transcripts.main[0], JSON.stringify({ type: "user", message: { role: "user", content: REQUEST } }) + "\n");
  await Promise.all(run.transcripts.helpers.map((file, part) =>
    writeFile(file, JSON.stringify({ type: "user", message: { role: "user", content: `Reader ${part}: ${REQUEST} Read your files in full.` } }) + "\n")));
  const plan = ["# Review", "", `Deep run: ${REQUEST}`, "",
    ...Array.from({ length: parts }, (_, part) => [`- [ ] Part ${part + 1}: p${part}`, `  Files: \`src/p${part}/\``]).flat(), ""].join("\n");
  await manageWorkPlan(run.context, { operation: "new", text: plan }, "senior", { deepRun: async () => run.sources });
  let calls = 0;
  const helperReads = async (part, names) => {
    let text = "";
    for (const name of names) text += readEntry(source, name, `toolu_${++calls}`, await readFile(path.join(source, name), "utf8"));
    await appendFile(run.transcripts.helpers[part], text);
  };
  // Each part's helper reads all but its last file, the files' text as the fixture wrote it, every part's at once.
  const firstReads = Array.from({ length: parts }, (_, part) => Array.from({ length: FILES - 1 }, (_, index) =>
    readEntry(source, fileName(part, index), `toolu_${++calls}`, dirtyText(part, index))).join(""));
  await Promise.all(firstReads.map((text, part) => appendFile(run.transcripts.helpers[part], text)));
  let text = plan;
  const ticked = (part) => {
    text = text.replace(`- [ ] Part ${part + 1}: p${part}\n`, `- [~] Part ${part + 1}: p${part}\n`);
    return text;
  };
  return {
    ...run, source, plan, metadata,
    readInFull: (status) => status.parts.map((part) => part.readInFull),
    /** A helper of the run reads more files of its part. */
    helperReads,
    /** The agent ticks a part: the plan as ticked so far, with this part `[~]`. */
    tick: async (part) => {
      const before = text;
      const result = await run.write(ticked(part));
      if (result.refused) text = before;
      return result;
    },
    /** The session edits a file of a part (a file already changed, or one that was not). */
    edit: (part, index) => writeFile(path.join(source, fileName(part, index)), fileText(part, index, `export const edited = ${Date.now()};\n`)),
    /** The session commits its whole working tree, as a pass commits its fixes (`git add -A`). */
    commit: (message) => {
      execFileSync("git", ["-C", source, "add", "-A"]);
      execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message]);
    },
    /** The session removes a part's file and commits that alone, leaving its other changes uncommitted. */
    commitRemoval: (part, index) => {
      execFileSync("git", ["-C", source, "rm", "-q", fileName(part, index)]);
      execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", `Remove ${fileName(part, index)}`]);
    },
    /** Vibe64 sends the plan's Review and Deslop: its snapshot is recorded, and own changes are judged through it. */
    sendReview: () => rememberPlanReviewCommit({ writeMetadataValue: async (_id, name, value) => { metadata[name] = value; } }, run.session)
  };
}

export { FILES, LINES, SESSION_ID, atSizeSources, deepRunAtSize, fileName };
