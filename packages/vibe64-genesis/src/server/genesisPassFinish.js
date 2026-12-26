// A pass's finish, run in the editor's own process (runGenesisPass) the way the host needs it: its record commit names
// the session's person, and a finish that fails leaves the pass record as it found it.
//
// Genesis commits the record (genesis/passes.json, genesis/passes-added.json) with the editor's own environment, so
// with no Git identity of the editor's account Git refused it (exit 128, 26 Dec 2026: "Genesis refused to finish it:
// git failed: git exited with status 128."). The finish's git commands take the session's commit identity instead
// (withGenesisGitEnv), the one the AI's own commits name. Genesis stages the record before it commits it, and a commit
// that fails leaves it written and staged: the tree is then no longer clean, and every later finish is refused for
// that. So a finish that ends without success, while the record files were clean when it began, puts them back as they
// were: unstaged, and their content as before.
import { realpath } from "node:fs/promises";

import { readFileBeneath, rmBeneath, writeFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { runGenesisPass } from "./index.js";
import { genesisProcessStarter, withGenesisGitEnv } from "./genesisProcessStarter.js";

// The files Genesis's pass record is kept in (genesis-compiler pass-record.js PASS_RECORD_PATH, ADDED_PASS_RECORD_PATH).
const PASS_RECORD_FILES = Object.freeze(["genesis/passes.json", "genesis/passes-added.json"]);
const BENEATH = Object.freeze({ area: "the project" });

/**
 * One git command in the project, with the editor's Git rules (genesisProcessStarter), as Genesis runs its own: no
 * hooks, no fsmonitor, no system or global config, the project trusted. Resolves to its output; rejects with git's own
 * words when it fails.
 * @param {string} root the project's real path @param {string[]} args @returns {Promise<string>}
 */
function projectGit(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const child = genesisProcessStarter("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", `safe.directory=${root}`, ...args
  ], { cwd: root, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    let failed = null;
    child.on("stdout", (chunk) => stdout.push(chunk));
    child.on("stderr", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      failed ??= error;
    });
    child.once("close", (status, signal) => {
      const said = Buffer.concat(stderr).toString("utf8").trim();
      if (failed) reject(failed);
      else if (status !== 0) reject(new Error(`git ${args[0]} failed (${signal || `exit ${status}`})${said ? `: ${said}` : ""}`));
      else resolve(Buffer.concat(stdout).toString("utf8"));
    });
  });
}

const recordStatus = (root) => projectGit(root, ["status", "--porcelain", "--untracked-files=no", "--", ...PASS_RECORD_FILES]);

/** Each record file's content, or null for one that is not there. */
function readRecord(root) {
  return Promise.all(PASS_RECORD_FILES.map((file) => readFileBeneath(root, file, BENEATH).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  })));
}

/** The record files as `kept` holds them, unstaged: a commit Genesis made of them is left alone. */
async function putRecordBack(root, kept) {
  if (!(await recordStatus(root)).trim()) return;
  await projectGit(root, ["reset", "--quiet", "--", ...PASS_RECORD_FILES]);
  await Promise.all(PASS_RECORD_FILES.map((file, index) => (kept[index] === null
    ? rmBeneath(root, file, { ...BENEATH, force: true })
    : writeFileBeneath(root, file, kept[index], BENEATH))));
}

/**
 * Runs a `genesis pass finish …` command line in the editor's own process (runGenesisPass), its git commands with
 * `gitEnv` (the session's commit identity), answered as Genesis's CLI answers it. One that ends without success puts
 * the pass record back as it was before it, when its files were clean then.
 * @param {{ projectRoot: string, args: string[], gitEnv?: Record<string, string> }} input
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
async function runGenesisPassFinish({ projectRoot, args, gitEnv = {} }) {
  const root = await realpath(projectRoot);
  const kept = (await recordStatus(root)).trim() ? null : await readRecord(root);
  const result = await withGenesisGitEnv(gitEnv, () => runGenesisPass({ projectRoot, args }));
  if (kept && result.exitCode !== 0) await putRecordBack(root, kept);
  return result;
}

export { PASS_RECORD_FILES, runGenesisPassFinish };
