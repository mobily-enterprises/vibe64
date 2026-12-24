import { execFile } from "node:child_process";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ACL_TOOLS = Object.freeze(["getfacl", "setfacl"]);

/**
 * Whether this host proves the managed-source ACL contract (docs/managed-session-filesystem-contract.md): false on a
 * system without Linux ACL semantics, where such a test has nothing to prove; true on Linux with getfacl and setfacl.
 * On Linux without either it throws, naming the missing tool: managed source permissions are a startup contract, a
 * Linux host without the acl package cannot run managed sessions, and a test that skipped there would pass without
 * its proof. Every test that runs getfacl or setfacl asks here first (aclToolsRule.unit.test.js keeps it so).
 * @param {{ platform?: string, run?: (command: string, args: string[]) => Promise<unknown> }} [options]
 * @returns {Promise<boolean>}
 */
async function linuxAclToolsPresent({ platform = process.platform, run = execFileAsync } = {}) {
  if (platform !== "linux") return false;
  for (const command of ACL_TOOLS) {
    try {
      await run(command, ["--version"]);
    } catch (error) {
      throw new Error(`This Linux test host lacks ${command} (the acl package), which the managed-source ACL contract ` +
        `needs: install it on the host instead of skipping the proof (${error?.code || error?.message || error}).`);
    }
  }
  return true;
}

export { ACL_TOOLS, linuxAclToolsPresent };
