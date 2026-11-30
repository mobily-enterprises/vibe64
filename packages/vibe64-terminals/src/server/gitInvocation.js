// How Git reads its own command line: the options it takes before its subcommand, and the subcommand. It imports
// nothing that logs or starts a process, since the session work child, every work read, update check and Save's own
// process, loads it through githubTokenGit.js.

import { normalizeText } from "@local/vibe64-execution/server/normalize";

const GIT_GLOBAL_OPTIONS_WITH_VALUES = new Set([
  "-C",
  "-c",
  "--attr-source",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree"
]);
const GIT_GLOBAL_OPTION_VALUE_PREFIXES = Object.freeze([
  "--attr-source=",
  "--config-env=",
  "--exec-path=",
  "--git-dir=",
  "--list-cmds=",
  "--namespace=",
  "--super-prefix=",
  "--work-tree="
]);

/**
 * Git's own options before its subcommand: each `-C` in order, the last
 * `--git-dir` and `--work-tree` (null when not given), `--bare`, and the
 * subcommand with its index. The paths are exactly as given.
 * @param {string[]} args
 */
function parseGitInvocation(args = []) {
  const values = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
  const invocation = { bare: false, chdirs: [], gitDir: null, operation: "", operationIndex: values.length, workTree: null };
  for (let index = 0; index < values.length; index += 1) {
    const value = normalizeText(values[index]);
    if (!value) {
      continue;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUES.has(value)) {
      const given = values[index + 1] ?? "";
      if (value === "-C") invocation.chdirs.push(given);
      if (value === "--git-dir") invocation.gitDir = given;
      if (value === "--work-tree") invocation.workTree = given;
      index += 1;
      continue;
    }
    const prefix = GIT_GLOBAL_OPTION_VALUE_PREFIXES.find((candidate) => value.startsWith(candidate));
    if (prefix) {
      const given = values[index].slice(values[index].indexOf("=") + 1);
      if (prefix === "--git-dir=") invocation.gitDir = given;
      if (prefix === "--work-tree=") invocation.workTree = given;
      continue;
    }
    if (value === "--bare") {
      invocation.bare = true;
      continue;
    }
    if (value.startsWith("-")) {
      continue;
    }
    return { ...invocation, operation: value, operationIndex: index };
  }
  return invocation;
}

export { parseGitInvocation };
