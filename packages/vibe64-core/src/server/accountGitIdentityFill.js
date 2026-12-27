// The operator's one-time fill of each person's Account Git identity record (accountGitIdentities.js) where each person
// has their own account: their Git name and email read from their own account's Git config, as the editor read them
// before the Account record became the one source of whom a commit names (as that person, in their own home), and
// written under their key. Only the data fix programs import this (public's tooling/data-fixes, and a host's own); the
// editor never does.
//
// Each person's home is theirs alone (0750, in a group of their own), so the account that owns the state root cannot
// read another person's Git config, and a record root writes is one the editor cannot read. Run as root, the fill reads
// each person's Git config as that person, then becomes the state root's owner before it reads or writes any record;
// run as that owner, it reads as itself, which reads only the homes it may. Any other account is refused.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import process from "node:process";
import { promisify } from "node:util";

import { resolveOsUser } from "@local/vibe64-execution/server";
import { readHomeGitIdentity } from "@local/vibe64-execution/server/gitIdentityEnv";
import { createAccountGitIdentityStore, fillAccountGitIdentities } from "./accountGitIdentities.js";

const runFile = promisify(execFile);

/**
 * What the fill takes from the machine: who runs it, who owns the state root, each person's account, how a command
 * runs as one of them, and how this process becomes the state root's owner.
 */
const accountFillMachine = Object.freeze({
  becomeAccount({ gid, uid }) {
    process.setgroups([gid]);
    process.setgid(gid);
    process.setuid(uid);
  },
  // In the person's own home, which they may enter; Node drops the supplementary groups of a command started with a uid.
  execFileAs: ({ gid, home, uid }) => (command, args, options) => runFile(command, args, { ...options, cwd: home, gid, uid }),
  resolveUser: (osUser) => resolveOsUser(osUser),
  async stateRootOwner(systemRoot) {
    const { gid, uid } = await stat(systemRoot);
    return { gid, uid };
  },
  uid: () => process.getuid()
});

/**
 * Refuses a fill by any account but the one that owns the state root, or root: the records it writes are that
 * account's own private files, which the editor could not read if another account wrote them.
 * @param {{ systemRoot: string, ownerUid: number, uid: number, root?: boolean }} input `root` when root may run it
 */
function refuseOtherAccount({ ownerUid, root = false, systemRoot, uid }) {
  if (uid === ownerUid || (root && uid === 0)) return;
  const who = root ? `root or the account that owns ${systemRoot} (uid ${ownerUid})` : `the account that owns ${systemRoot} (uid ${ownerUid})`;
  throw new Error(`Run this as ${who}, not uid ${uid}: the records it writes are that account's private files.`);
}

/**
 * Fills each person's missing record from the Git config in their own account's home, under their key, never replacing
 * one they have, and reports each person (fillAccountGitIdentities).
 * @param {{ systemRoot: string, people: Array<{ personKey: string, osUser: string }>, searchPath?: string,
 *   system?: typeof accountFillMachine }} input `system` stands in for the machine in a test
 */
async function fillPersonAccountGitIdentities({ people, searchPath = "", system = accountFillMachine, systemRoot }) {
  const uid = system.uid();
  const owner = await system.stateRootOwner(systemRoot);
  refuseOtherAccount({ ownerUid: owner.uid, root: true, systemRoot, uid });
  const asRoot = uid === 0 && owner.uid !== 0;
  return fillAccountGitIdentities({
    beforeRecords: () => {
      if (asRoot) system.becomeAccount(owner);
    },
    people,
    readGitIdentity: async (person) => {
      const user = await system.resolveUser(person.osUser);
      return readHomeGitIdentity(user.home, { searchPath, ...(asRoot ? { execFile: system.execFileAs(user) } : {}) });
    },
    store: createAccountGitIdentityStore({ systemRoot })
  });
}

export { accountFillMachine, fillPersonAccountGitIdentities, refuseOtherAccount };
