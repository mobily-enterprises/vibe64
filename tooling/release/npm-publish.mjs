import { execFileSync, spawnSync } from "node:child_process";
import process from "node:process";

// `npm run npm-publish`: publishes the vibe64 npm package from this folder, wherever the repository holding it keeps it
// (its root, or a folder of a larger repository). It commits nothing and pushes no branch: a release's version bump is
// an ordinary commit of this folder, made and shared like any other change. (A `--ci-override` reason is the one thing
// jskit-release pushes: it records it as a Git note on the published commit, on origin.)
//
// It first runs the shared release tool's `jskit-release prepare` here. When that changes files, they are the release's
// bump: it stops, leaving them to commit, and publishing runs again once that commit is the branch's tip. When it changes
// nothing, HEAD already holds the release, and `jskit-release publish` uploads it, with nothing to commit or push. A
// `--dry-run` only asks `jskit-release publish --dry-run` what publishing would do. The words given are the publish's;
// prepare takes them but `--ci-override <reason>`, which only publishing reads.

const PREPARE_SKIPS = new Set(["--ci-override"]);

/** Runs the release tool here with `args`, its output the script's; its exit status. */
function release(args) {
  const { status, error } = spawnSync("jskit-release", args, { stdio: "inherit" });
  if (error) throw error;
  return status ?? 1;
}

/** This folder's files that differ from HEAD, committed or not, a new file included. */
const changed = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "."], { encoding: "utf8" }).trim();

/** The words `prepare` takes: the publish's, without the options only publishing reads (each with its value). */
function prepareWords(args) {
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    const [name] = args[index].split("=");
    if (!PREPARE_SKIPS.has(name)) words.push(args[index]);
    else if (!args[index].includes("=")) index += 1;
  }
  return words;
}

function main(args) {
  if (args.includes("--dry-run")) return release(["publish", ...args]);
  if (changed()) {
    console.error("npm-publish publishes what HEAD holds: commit or remove this folder's changes first.");
    return 1;
  }
  const prepared = release(["prepare", ...prepareWords(args)]);
  if (prepared !== 0) return prepared;
  if (changed()) {
    console.error("The release's version bump is ready in this folder. Commit it as an ordinary change; once that commit is the " +
      "branch's tip, run npm run npm-publish again to publish it.");
    return 1;
  }
  return release(["publish", ...args]);
}

process.exitCode = main(process.argv.slice(2));
