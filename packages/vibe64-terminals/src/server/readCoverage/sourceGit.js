// Git in a session's source or a connected copy, as Vibe64 runs it there: its output, or a refusal naming the command.
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const GIT_TIMEOUT_MS = 30_000;
const OUTPUT_BYTES = 64 * 1024 * 1024;

/** @param {string} root @param {string[]} args @param {{ input?: string }} [options] what the command reads */
async function sourceGit(root, args, { input } = {}) {
  const result = await runSourceCommand("git", ["--no-optional-locks", "-C", root, ...args], {
    cwd: root, gitSafeDirectories: [root], input, maxBuffer: OUTPUT_BYTES, runtimes: ["git"], timeout: GIT_TIMEOUT_MS
  });
  if (!result.ok) throw Object.assign(new Error(`git ${args[0]} failed in ${root}: ${result.output}`), { code: "vibe64_source_git_failed" });
  return result.stdout;
}

export { sourceGit };
