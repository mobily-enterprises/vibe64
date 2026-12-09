import { spawnSync } from "node:child_process";
import process from "node:process";

// In a Vibe64 session whose host runs checks (its `vibe64-helper check` group: docs/host-check-runner-contract.md),
// tests run only through that check: it runs every file it names at once, and the session's check terminal shows it as
// it runs. Run in the session's shell, or a helper's, one file per call, they ran out of sight and the session looked
// stuck. So the test runners refuse there, naming the check to run instead. A session's shell has the session's control
// in its environment (VIBE64_SESSION_RENAME_CONTROL, which every agent of the session, its helpers included, gets); a
// check's command has VIBE64_CHECK_ID, which the host's check runner sets on every command it runs. In a session whose
// host runs no checks, and outside a session (a laptop, CI), they run as before.

const SESSION_CONTROL = "VIBE64_SESSION_RENAME_CONTROL";
const CHECK_ID = "VIBE64_CHECK_ID";

/** Whether the session's host runs checks: its vibe64-helper has a `check` group, whose help answers without a call. */
function hostRunsChecks(env) {
  return spawnSync("vibe64-helper", ["check", "--help"], { env, stdio: "ignore", timeout: 10_000 }).status === 0;
}

/**
 * Why a test command may not run here, with the check that runs it instead, or "" where it runs.
 * @param {string} check what `vibe64-helper check --` runs instead
 * @param {{ env?: Record<string, string | undefined>, checks?: (env: object) => boolean }} [options] checks: whether
 *   the session's host runs checks
 */
export function sessionTestsRefusal(check, { env = process.env, checks = hostRunsChecks } = {}) {
  const set = (name) => String(env[name] ?? "").trim() !== "";
  if (!set(SESSION_CONTROL) || set(CHECK_ID) || !checks(env)) return "";
  return [
    "Tests don't run in a Vibe64 session's shell, nor in a helper's: run them through vibe64-helper check, naming every file",
    "in one check. It runs them at once, and the session's check terminal shows them:",
    `  vibe64-helper check -- ${check}`
  ].join("\n");
}
