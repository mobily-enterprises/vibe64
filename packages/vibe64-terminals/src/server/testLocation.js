// Where a project's test files are, by its Stack: the files a Verification part's runner owns by its own conventions
// (ownedFiles) and the folders a Browser suite runs (suiteRoots). An item's check routes its files with them
// (planItemChecks.js plannedRuns, browserSuiteFiles).
import path from "node:path";
import { runnerOf } from "@local/vibe64-genesis/server";

const plainPath = (name) => path.posix.normalize(String(name)).replace(/\/+$/u, "");
const isUnder = (file, root) => root === "." || file === root || file.startsWith(`${root}/`);

/**
 * Which files a Verification part's runner owns by its own conventions, as a test (file) => boolean, or null when it
 * says none, so it takes what no part owns (26 Dec 2026, a project's Quality pass: its fix checks gave Playwright specs
 * and Vitest files to `npm test`, the first part, whose runner lists nothing of its own; Node failed each spec). A
 * Playwright part owns the files under the folders its command names, else under its config's testDir; a Vitest part,
 * those its config includes, holding a filter its command names. The part's Verification command names them when its
 * `## Test files` entry, which runs the files, doesn't.
 * @param {{ argv: string[], testDir?: string, include?: string[] }} part the Verification part (withOwnFiles)
 * @param {string[]} command what runs its files: its Test files entry, else its Verification command
 * @param {Record<string, string>} scripts
 */
function ownedFiles(part, command, scripts) {
  const runner = runnerOf({ argv: command, scripts });
  if (runner?.name !== "playwright test" && runner?.name !== "vitest") return null;
  const declared = runnerOf({ argv: part.argv, scripts });
  const operands = (runner.operands.length ? runner.operands : declared?.name === runner.name ? declared.operands : []).map(plainPath);
  if (runner.name === "playwright test") {
    const roots = operands.length ? operands : part.testDir ? [plainPath(part.testDir)] : [];
    // `roots`: the folders it owns whole, which testLocation reads.
    return roots.length ? Object.assign((file) => roots.some((root) => isUnder(plainPath(file), root)), { roots }) : null;
  }
  if (!part.include && !operands.length) return null;
  const included = (file) => !part.include || part.include.some((pattern) => path.posix.matchesGlob(file, pattern));
  return (file) => included(plainPath(file)) && (!operands.length || operands.some((operand) => plainPath(file).includes(operand)));
}

/** A Browser suite's runner and the folders its files are under, from the source's root (browserSuiteFiles). */
function suiteRoots(suite) {
  const runner = runnerOf({ argv: suite.argv, scripts: suite.scripts });
  const named = runner?.operands?.length ? runner.operands : runner?.name === "playwright test" && suite.testDir ? [suite.testDir] : [];
  return { runner, roots: named.map((operand) => path.posix.join(suite.workdir || ".", operand)) };
}

export { ownedFiles, suiteRoots };
