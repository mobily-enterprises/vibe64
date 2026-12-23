import { runVibe64Command } from "@local/vibe64-execution/server";
import { archiveLimitMs, runWhileGrowing } from "@local/vibe64-execution/server/archiveProgress";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/**
 * One daemon-side capture of a session source command (git, tar), reporting
 * combined output the way every session source caller expects it. A code means
 * the command never reached its own verdict (refused, timed out or undrained);
 * a command that ran and failed has none.
 *
 * A command writing an archive names it as `watch`, with the `bytes` it packs: it runs while that archive keeps
 * growing (runWhileGrowing, on the injected `timers` if any) within archiveLimitMs(bytes), never a fixed limit.
 */
async function runSourceCommand(command, args = [], options = {}) {
  const { bytes = 0, timers, watch = "" } = options;
  if (!watch) return runSourceCommandOnce(command, args, options);
  return runWhileGrowing((signal) => runSourceCommandOnce(command, args, {
    ...options,
    signal,
    timeout: archiveLimitMs(bytes)
  }), { ...(timers ? { timers } : {}), watch });
}

async function runSourceCommandOnce(command, args = [], options = {}) {
  const {
    allowedRoots = [],
    cwd = "",
    execution,
    gitSafeDirectories,
    input,
    maxBuffer,
    runtimes,
    signal,
    timeout
  } = options;
  const result = await runVibe64Command({
    actor: "daemon",
    allowedRoots: [
      cwd,
      ...allowedRoots
    ].filter(Boolean),
    args,
    command,
    cwd,
    envPolicy: "session",
    ...(execution ? { execution } : {}),
    gitSafeDirectories,
    ...(input === undefined ? {} : { input }),
    maxBuffer,
    mode: "capture",
    purpose: "source",
    ...(runtimes ? { runtimes } : {}),
    ...(signal ? { signal } : {}),
    timeout
  });
  return {
    code: toText(result.code),
    ok: result.ok === true,
    output: toText(`${result.stdout || ""}\n${result.stderr || ""}`) ||
      toText(result.output || result.error),
    retryable: result.retryable === true,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || "")
  };
}

export { runSourceCommand };
