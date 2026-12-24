// What a pass's ledger leaves out by rule, and how a run's request is matched (passLedgerStart.js). They came from the
// deep run's inventory and sources (deepRunInventory.js, deepRunSources.js), which the ledger replaced with the gate on
// 24 Dec 2026: Genesis's own files and package managers' lockfiles, files the project marks generated or vendored in its
// `.gitattributes`, and what the pass itself leaves out (Review's declared test files).
import { listGenesisProjectTests } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { listSessionPasses } from "./planPasses.js";

// Written by package managers, never the project's own source (Genesis's list).
const LOCKFILES = new Set([
  "Cargo.lock", "Gemfile.lock", "Package.resolved", "Pipfile.lock", "Podfile.lock", "bun.lock", "bun.lockb",
  "composer.lock", "go.sum", "gradle.lockfile", "mix.lock", "npm-shrinkwrap.json", "package-lock.json",
  "packages.lock.json", "pnpm-lock.yaml", "poetry.lock", "pubspec.lock", "uv.lock", "yarn.lock"
]);

/** Whether a file is Genesis's own (its project files and installed skills), not the project's source. @param {string} file */
function genesisFile(file) {
  if (file === ".agents/skills" || file.startsWith(".agents/skills/")) return true;
  return [".codex", ".genesis", "genesis"].includes(file.split("/", 1)[0]);
}

/** The names a `git ... -z` command lists. @param {string} stdout */
const nulList = (stdout) => stdout.split("\0").filter(Boolean);

// Paths for one `git check-attr` call: a few hundred kilobytes of arguments at most, well within the system's limit.
const ATTRIBUTE_BATCH = 2000;
/**
 * The files of `files` the project marks generated or vendored, as GitHub reads its `.gitattributes`: linguist's own
 * `linguist-generated` and `linguist-vendored` attributes (`settled.js linguist-generated`), either one set or given any
 * value but `false`, as linguist's generated? and vendored? read them. `-linguist-generated`, `linguist-vendored=false`
 * and no mark leave a file in: Vibe64 never guesses from a file's size, lines or folder (22 Dec 2026). One
 * `git check-attr` call asks both attributes of them all, a batch at a time.
 * @param {string} root @param {string[]} files named from root @param {(root: string, args: string[]) => Promise<string>} git
 */
async function generatedOrVendoredFiles(root, files, git) {
  const marked = new Set();
  for (let index = 0; index < files.length; index += ATTRIBUTE_BATCH) {
    const batch = files.slice(index, index + ATTRIBUTE_BATCH);
    // `-z` answers path, attribute and value for each file and attribute, every one ended by NUL.
    const answer = (await git(root, ["check-attr", "-z", "linguist-generated", "linguist-vendored", "--", ...batch])).split("\0");
    for (let at = 0; at + 2 < answer.length; at += 3) {
      if (!["unspecified", "unset", "false"].includes(answer[at + 2])) marked.add(answer[at]);
    }
  }
  return marked;
}

/**
 * A run's request as one run reads it, whichever Genesis worded it: before 1.10.63 a deep run said "deeply" ("Review the
 * whole app deeply.", "Review deeply: the changes since base commit …"), since then it doesn't ("Review the whole app.",
 * "Review: the changes since commit …"), and a pass started with the earlier words still runs (Genesis, 21 Dec 2026).
 * @param {string} request
 */
const sameRun = (request) => String(request).toLowerCase().replace(/ deeply(?=[.:])/gu, "").replace(/ since base commit /gu, " since commit ");

/**
 * What a pass's ledger leaves out besides its rules: for a run of the Review pass (one of the runs Genesis lists for
 * it), the files the session's source declares as tests (Genesis 1.10.54 judges tests in the Test pass and leaves them
 * out of Review); nothing for any other pass's run, and nothing the source does not declare. Connected copies are not
 * on a ledger, so their tests are not asked.
 * @param {{ session: { metadata?: Record<string, string> }, request: string,
 *   listPasses: Parameters<typeof listSessionPasses>[0], listTests?: typeof listGenesisProjectTests }} run
 * @returns {Promise<string[]>}
 */
async function passLeavesOut({ session, request, listPasses, listTests = listGenesisProjectTests }) {
  const { passes } = await listSessionPasses(listPasses, session);
  const review = passes.find((pass) => pass.id === "review");
  if (!(review?.runs || []).some((run) => sameRun(run.request) === sameRun(request))) return [];
  return (await listTests({ projectRoot: sessionSourcePath(session), rootMode: "directory" })).files;
}

export { LOCKFILES, generatedOrVendoredFiles, genesisFile, nulList, passLeavesOut, sameRun };
