// Not committed: the deep run's status as the plan view computes it, on a copy of its record and a scratch index.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deepRunStatus } from "../packages/vibe64-terminals/src/server/deepRunCoverage.js";
import { createReadCoverage } from "../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";

const [conversation, plans, sourceRoot, scratch, out] = process.argv.slice(2);
const current = JSON.parse(await readFile(path.join(plans, "current.json"), "utf8"));
const text = await readFile(path.join(plans, "plan", `${current.planRevision}.md`), "utf8");
const copy = path.join(scratch, "plans");
await mkdir(copy, { recursive: true });
await copyFile(path.join(plans, "deep-run.json"), path.join(copy, "deep-run.json"));
const subagents = path.join(conversation.replace(/\.jsonl$/u, ""), "subagents");
const helpers = (await readdir(subagents)).filter((name) => name.endsWith(".jsonl")).sort().map((name) => path.join(subagents, name));
const transcripts = async () => ({ main: [conversation], helpers, unmeasured: [] });
const git = async (directory, args) => execFileSync("git", ["-c", "safe.directory=*", "-C", directory, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
const coverage = createReadCoverage({ sourceRoot, transcripts, stateDirectory: path.join(scratch, "state"), resolveTurn: async () => null, git });
const started = Date.now();
const status = await deepRunStatus({ text }, copy, async () => ({ sourceRoot, transcripts, coverage }));
console.log(`status in ${((Date.now() - started) / 1000).toFixed(1)} s; problem: ${status.problem || "none"}`);
const parts = status.parts || [];
const done = parts.filter((part) => part.missing === 0);
console.log(`inventory ${status.inventory}; parts ${parts.length}; every file read in full: ${done.length}; with files missing: ${parts.length - done.length}`);
console.log(`files read in full ${parts.reduce((n, p) => n + p.readInFull, 0)} of ${parts.reduce((n, p) => n + p.files, 0)}`);
await writeFile(out, JSON.stringify(parts.map(({ item, title, files, readInFull, missing, missingFiles }) => ({ item, title, files, readInFull, missing, missingFiles }))));
