import path from "node:path";
import { resolveStudioAppRoot } from "@local/vibe64-core/server/studioRoots";
import { shellQuote } from "@local/vibe64-execution/server";

import { SERVICES_GROUP_NAME, SERVICES_GROUP_SUMMARY } from "./agentServicesCommand.js";
import { writeExecutableFileIfChanged } from "./writeExecutableFileIfChanged.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// vibe64-helper's own groups, as its help lists them. A host's groups (helperCommandGroups.js) follow them there and
// never take one of these names. Most run their own command beside vibe64-helper (vibe64-<group>); services, and
// browser when the package that runs it registers it (registerBuiltInHelperCommandGroup), run, as a host's groups do,
// through the session command's group route. One with neither says it is unavailable in the session.
const VIBE64_HELPER_GROUPS = Object.freeze([
  ["preview", "Preview lifecycle, opening a page in the Preview pane, browser inspection, screenshots and logs"],
  ["playwright", "Managed project browser test suites"],
  ["env", "Project environment settings"],
  ["staging", "Staging status, and how this session reaches staging itself (ssh staging)"],
  ["database", "Database refresh, overview and diagram operations, and where database tests run"],
  ["github", "GitHub view refresh"],
  ["pages", "Publish, update and list pages everyone on the project can open"],
  ["session", "Session status, Update, Save, setup retry, rename, and listing and messaging project sessions"],
  ["reply", "Answer a message the person sent while you worked; the chat shows it as your reply"],
  ["browser", "Use the browser the person lent to this session (only while it is lent)"],
  [SERVICES_GROUP_NAME, SERVICES_GROUP_SUMMARY],
  ["plan", "Read and maintain the current plan and archived plans"],
  ["passes", "A live page of this session's pass or Master pass"],
  ["pass", "A pass's file ledger: tick the files its agents read whole, its counts, and adding or leaving out a file"],
  ["coverage", "Which files this session's agents read in full, partly or not at all, at a commit or in the working tree"],
  ["raise-problem", "Raise a problem this session can't fix itself (the platform, a managed service, access) with the host"],
  ["secret", "Ask the person for a private value (a password, token or key) kept in a file, never the chat"],
  ["training", "Validate, bundle and pin local teaching content"],
  ["spec", "Exact Vibe64 contracts: Stack sections and command protocols"]
]);
const VIBE64_HELPER_GROUP_NAMES = Object.freeze(VIBE64_HELPER_GROUPS.map(([name]) => name));
// The caller every host group shares, beside vibe64-helper in the session's wrapper directory.
const HELPER_GROUP_CLIENT_NAME = "vibe64-helper-group";
// Need help, replaced by raise-problem: an older session's AI, told of it before, still runs vibe64-helper need-help,
// or the vibe64-need-help an older release wrote beside it, which posts to a session command route that is gone. Its
// stub, written over that wrapper and reached by the group no help lists, says what replaced it and exits 1. The
// release that drops the need_help metadata with its numbered state upgrade removes the stub.
const RETIRED_NEED_HELP = 'Need help was replaced: run `vibe64-helper raise-problem "<title>" "<details>"`';

/** vibe64-helper's help: its own groups, then a host's. @param {{ name: string, summary: string }[]} hostGroups */
function helperUsage(hostGroups) {
  const lines = [...VIBE64_HELPER_GROUPS, ...hostGroups.map(({ name, summary }) => [name, summary])]
    .map(([name, summary]) => `  ${name.padEnd(12)} ${summary}`);
  return ["Usage: vibe64-helper <group> [arguments]", "", "Groups:", ...lines, "",
    "Use vibe64-helper <group> --help for that group.", "Commands use the current managed session and its access checks."].join("\n");
}

/**
 * Writes a session's vibe64 and vibe64-helper commands into its wrapper directory.
 * @param {{ wrapperHostDir?: string, env: RuntimeEnv, sessionGroups?: { name: string, summary: string }[] }} options
 *   env locates the Studio app the commands run; sessionGroups are the groups the session command serves
 *   (vibe64-helper's services, its own groups other packages registered, and a host's own), which run through its
 *   caller (HELPER_GROUP_CLIENT_NAME, written with the session command). Without the session command they are
 *   unavailable.
 */
async function prepareAgentHelperCommand({ wrapperHostDir = "", env, sessionGroups = [] }) {
  const directory = String(wrapperHostDir || "").trim();
  if (!directory) {
    return { ok: false };
  }
  const servedNames = sessionGroups.map(({ name }) => name);
  const hostGroups = sessionGroups.filter(({ name }) => !VIBE64_HELPER_GROUP_NAMES.includes(name));
  // Its own groups with a command beside it, and its own groups the session command does not serve here, which say so.
  const commandNames = VIBE64_HELPER_GROUP_NAMES.filter((name) => !servedNames.includes(name));
  const run = `exec ${shellQuote(process.execPath)} ${shellQuote(path.join(resolveStudioAppRoot({ env }), "bin", "run.js"))}`;
  await writeExecutableFileIfChanged(path.join(directory, "vibe64"), `#!/bin/sh
if [ "\${1-}" = spec ]; then
  shift
  ${run} spec "$@"
fi
if [ "\${1-}" != training ]; then
  printf '%s\\n' 'Use vibe64 spec, or vibe64 training validate, bundle or publish-manifest, in this session.' >&2
  exit 2
fi
shift
case "\${1-}" in
  ""|-h|--help)
    printf '%s\\n' 'Usage: vibe64 training validate <topic-directory>
       vibe64 training bundle <topic-directory> <new-output-directory>
       vibe64 training publish-manifest <course.json> <committed-topic-directory...>
Content format: vibe64-helper spec training-content'
    exit 0
    ;;
  validate|bundle|publish-manifest) ;;
  *)
    printf '%s\\n' 'Only training validate, bundle and publish-manifest are available in this session.' >&2
    exit 2
    ;;
esac
${run} training "$@"
`);
  await writeExecutableFileIfChanged(path.join(directory, "vibe64-helper"), `#!/bin/sh
case "\${1-}" in
  ""|-h|--help)
    printf '%s\\n' ${shellQuote(helperUsage(hostGroups))}
    exit 0
    ;;
  ${[...commandNames, "need-help"].join("|")})
    command_group=$1
    shift
    ;;
${servedNames.length ? `  ${servedNames.join("|")})
    case "$0" in */*) exec "\${0%/*}/${HELPER_GROUP_CLIENT_NAME}" "$@" ;; esac
    exec ./${HELPER_GROUP_CLIENT_NAME} "$@"
    ;;
` : ""}  *)
    printf '%s\\n' 'Unknown Vibe64 helper group. Use vibe64-helper --help.' >&2
    exit 2
    ;;
esac
case "$0" in
  */*) wrapper_dir=\${0%/*} ;;
  *) wrapper_dir=. ;;
esac
command_path="$wrapper_dir/vibe64-$command_group"
if [ "$command_group" = staging ]; then
  command_path="$wrapper_dir/vibe64-env"
  set -- staging "$@"
fi
if [ "$command_group" = training ] || [ "$command_group" = spec ]; then
  exec "$wrapper_dir/vibe64" "$command_group" "$@"
fi
if [ ! -x "$command_path" ]; then
  printf '%s\\n' "Vibe64 helper $command_group is unavailable in this session." >&2
  exit 127
fi
exec "$command_path" "$@"
`);
  await writeExecutableFileIfChanged(path.join(directory, "vibe64-need-help"), `#!/bin/sh
printf '%s\\n' ${shellQuote(RETIRED_NEED_HELP)} >&2
exit 1
`);
  return { ok: true };
}

export {
  HELPER_GROUP_CLIENT_NAME,
  VIBE64_HELPER_GROUP_NAMES,
  prepareAgentHelperCommand
};
