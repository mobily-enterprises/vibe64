// Where a project's test files are, by its Stack: the files a Verification part's runner owns by its own conventions
// (ownedFiles), the folders a Browser suite runs (suiteRoots), and every test file and helper under them or under a named
// test's conventional test folder (testLocation), which a fix's proof lays on with its tests (passProof.js). An item's
// check routes its files with the same knowledge (planItemChecks.js plannedRuns, browserSuiteFiles).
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

// The folder names that hold a project's tests by convention: a test file under one has its helpers beside it there.
const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e"]);

/** The outermost conventional test folder above `file` (tests/e2e/a.spec.ts: tests), or "" when none is. */
function testFolderOf(file) {
  const parts = plainPath(file).split("/");
  const at = parts.slice(0, -1).findIndex((part) => TEST_FOLDERS.has(part));
  return at < 0 ? "" : parts.slice(0, at + 1).join("/");
}

/**
 * Whether a file of the source is one of the project's test files, a test's helper included (F67, 27 Dec 2026: a fix's
 * spec imported a helper the fix changed beside it, tests/e2e/chunks.js, which its proof never laid on the fix's parent,
 * so its listing failed there): a file a Verification part's runner owns (ownedFiles: under a Playwright part's folders,
 * or a Vitest part's include), one under a Browser suite's folders, or one under the conventional test folder of one of
 * the named test files (testFolderOf). Never a whole tree: a folder that is the source's root counts for nothing, so no
 * source file is ever taken for a test's.
 * @param {object} stack the Stack's checks (readStackChecks)
 * @param {string[]} files the named test files
 * @returns {(file: string) => boolean}
 */
function testLocation(stack, files = []) {
  const scripts = stack.scripts || {};
  const owners = (stack.verification || []).map((part) => {
    const command = (stack.testFiles || []).find((entry) => entry.label === part.label)?.argv || part.argv;
    return ownedFiles(part, command, scripts);
  }).filter((owns) => owns && !owns.roots?.some((root) => plainPath(root) === "."));
  const roots = [...(stack.browserSuites || []).flatMap((suite) => suiteRoots(suite).roots), ...files.map(testFolderOf)]
    .map(plainPath).filter((root) => root && root !== ".");
  return (file) => owners.some((owns) => owns(file)) || roots.some((root) => isUnder(plainPath(file), root));
}

export { ownedFiles, suiteRoots, testLocation };
