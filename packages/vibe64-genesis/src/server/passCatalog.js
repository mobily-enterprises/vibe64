// Which passes this Vibe64's Genesis has, as its own pass commands judge them. Genesis is loaded only when it is asked,
// so a command that carries no Genesis of its own (the stopped-service upgrade command, run from its bundle alone)
// starts without it, and asks only where there is a pass to judge.
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

/**
 * Whether this Vibe64's Genesis has a pass with this id: its `pass status` of the pass, asked over a state folder that
 * doesn't exist, refuses PASS_UNKNOWN for an id it doesn't know and answers no open run for one it does. It reads no
 * project and starts no process.
 * @param {string} pass
 */
async function genesisHasPass(pass) {
  const { passStatus } = await import("genesis-compiler");
  try {
    await passStatus({ projectRoot: os.tmpdir(), rootMode: "directory", stateDir: path.join(os.tmpdir(), `vibe64-no-pass-state-${randomUUID()}`), pass });
    return true;
  } catch (error) {
    if (error?.code === "PASS_UNKNOWN") return false;
    throw error;
  }
}

export { genesisHasPass };
