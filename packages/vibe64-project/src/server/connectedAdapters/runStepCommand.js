// What Vibe64's managed command runner answers, from a child process with this one's environment: the runner of
// bin/vibe64-connected, which runs a connected adapter's step where the session's folders are.
import { spawn } from "node:child_process";
import process from "node:process";

/**
 * Runs one command of an adapter's step. A command that spawn's `timeout` stopped answers `timedOut: true` (with its
 * `signal`), so commandOutput.js names it as timed out instead of as a command a signal ended.
 * @param {{ command: string, args: string[], cwd: string, timeout?: number, env?: Record<string, string> }} request
 */
function runStepCommand({ command, args, cwd, timeout, env }) {
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", error => resolve({ ok: false, stdout, stderr, error: error.message }));
    child.on("close", (exitCode, signal) => {
      if (exitCode === 0) {
        resolve({ ok: true, stdout, stderr, exitCode });
        return;
      }
      // Nothing else kills the child, so a child spawn killed was stopped by its time limit.
      const timedOut = Boolean(signal) && child.killed;
      resolve({
        ok: false,
        stdout,
        stderr,
        exitCode,
        ...(signal ? { signal } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        error: `${command} ${timedOut ? "timed out" : signal ? `stopped by ${signal}` : `exited with ${exitCode}`}`
      });
    });
  });
}

export { runStepCommand };
