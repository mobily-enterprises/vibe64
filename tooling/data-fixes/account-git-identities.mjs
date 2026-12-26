#!/usr/bin/env node
// One-time operator data fix: writes each existing person's Account Git identity record (vibe64-core's
// accountGitIdentities.js) from the Git name and email their own Git config gives today. From the release that made the
// Account record the one source of whom a session's commits name, nothing reads a person's Git config for it; a person
// with no record is named "<person> via Vibe64" and Account asks them to save their identity. This fills the record for
// the people who had one in Git config before, run once per machine by the operator just before the release or hot
// patch that brings that rule.
//
// It writes through the same record writer and filler the editor uses (vibe64-core's fillAccountGitIdentities, which a
// local install also runs once when its account is made: bin/server.js's prepareLocalSystemRoot), with onlyIfMissing,
// never overwrites a record that exists, and writes the same on a second run (nothing). It reports each person: filled,
// already recorded, or not filled and why.
//
// Usage, as the account that owns the Vibe64 state root (the editor's account, never root: a record root writes is one
// the editor cannot read), from public/ of a checkout of the release that brings the rule:
//   node tooling/data-fixes/account-git-identities.mjs --system-root <Vibe64 state root> --local
//   node tooling/data-fixes/account-git-identities.mjs --system-root <Vibe64 state root> --person <username>[:<os account>] ...
// --local: a single-account install, whose one person's record is "local", from this account's own Git config.
// --person: where each person has their own account, one person by their Vibe64 username, their Git config read from
// their own account's home (by default the account of the same name). Prints one JSON line per person, then a summary.
import { stat } from "node:fs/promises";
import os from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  createAccountGitIdentityStore,
  fillAccountGitIdentities,
  readHomeGitIdentity
} from "@local/vibe64-core/server/accountGitIdentities";
import { resolveOsUser } from "@local/vibe64-execution/server";

function parseArguments(argv) {
  const options = { local: false, people: [], systemRoot: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--local") options.local = true;
    else if (arg === "--system-root") options.systemRoot = String(argv[++index] || "");
    else if (arg === "--person") {
      const [personKey, osUser = personKey] = String(argv[++index] || "").split(":");
      if (personKey) options.people.push({ osUser, personKey });
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.systemRoot) throw new Error("--system-root <Vibe64 state root> is required.");
  if (options.local === (options.people.length > 0)) throw new Error("Give --local, or one --person or more, not both.");
  return options;
}

/**
 * Refuses a run by any account but the one that owns the state root: the records it writes are that account's own
 * private files, which the editor could not read if another account (root) wrote them.
 * @param {{ systemRoot: string, ownerUid: number, uid: number }} input
 */
function refuseOtherAccount({ systemRoot, ownerUid, uid }) {
  if (uid !== ownerUid) {
    throw new Error(`Run this as the account that owns ${systemRoot} (uid ${ownerUid}), not uid ${uid}: the records it writes are that account's private files.`);
  }
}

async function main(argv) {
  const options = parseArguments(argv);
  refuseOtherAccount({ ownerUid: (await stat(options.systemRoot)).uid, systemRoot: options.systemRoot, uid: process.getuid() });
  const store = createAccountGitIdentityStore({ systemRoot: options.systemRoot });
  const people = options.local ? [{ home: os.homedir(), personKey: "local" }] : options.people;
  const report = await fillAccountGitIdentities({
    people,
    readGitIdentity: async (person) => readHomeGitIdentity(person.home || (await resolveOsUser(person.osUser)).home, {
      searchPath: process.env.PATH
    }),
    store
  });
  for (const entry of report) process.stdout.write(`${JSON.stringify(entry)}\n`);
  const count = (outcome) => report.filter((entry) => entry.outcome === outcome).length;
  process.stdout.write(`${JSON.stringify({
    alreadyRecorded: count("already-recorded"), filled: count("filled"), notFilled: count("not-filled")
  })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  });
}

export { fillAccountGitIdentities, parseArguments, readHomeGitIdentity, refuseOtherAccount };
