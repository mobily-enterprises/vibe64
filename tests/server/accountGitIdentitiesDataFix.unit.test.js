// The operator's one-time fill of each existing person's Account Git identity record from their Git config
// (tooling/data-fixes/account-git-identities.mjs), run before the release whose commits read only that record. It
// writes through the editor's own record writer, never overwrites a record, writes nothing more on a second run, and
// reports every person.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { createAccountGitIdentityStore } from "../../packages/vibe64-core/src/server/accountGitIdentities.js";
import {
  fillAccountGitIdentities,
  parseArguments,
  readHomeGitIdentity,
  refuseOtherAccount
} from "../../tooling/data-fixes/account-git-identities.mjs";

test("fills each missing record from Git config, keeps every existing one, reports why one is not filled, and a second run writes nothing", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-account-git-fill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAccountGitIdentityStore({ systemRoot: path.join(root, "state") });
  await store.write("ana", { email: "ana@account.example", name: "Ana From Account" });
  const gitConfigs = {
    ana: { email: "ana@git.example", name: "Ana From Git" },
    bob: { email: "bob@shop.example", name: "Bob Ray" },
    cleo: { email: "", name: "" },
    dan: { email: "not an address", name: "Dan" }
  };
  const people = ["ana", "bob", "cleo", "dan", "eve"].map((personKey) => ({ personKey }));
  const readGitIdentity = async ({ personKey }) => {
    if (personKey === "eve") throw new Error("no such account");
    return gitConfigs[personKey];
  };

  const first = await fillAccountGitIdentities({ people, readGitIdentity, store });
  assert.deepEqual(first, [
    { outcome: "already-recorded", person: "ana" },
    { email: "bob@shop.example", name: "Bob Ray", outcome: "filled", person: "bob" },
    { outcome: "not-filled", person: "cleo", reason: "their Git config has no user.name and user.email" },
    { outcome: "not-filled", person: "dan", reason: "their Git email \"not an address\" is not an email address" },
    { outcome: "not-filled", person: "eve", reason: "their Git config could not be read: no such account" }
  ]);
  assert.deepEqual(await store.read("ana"), { email: "ana@account.example", name: "Ana From Account", personKey: "ana", version: 1 });
  assert.deepEqual(await store.read("bob"), { email: "bob@shop.example", name: "Bob Ray", personKey: "bob", version: 1 });
  assert.equal(await store.read("cleo"), null, "cleo keeps no record: her commits name \"cleo via Vibe64\"");

  const second = await fillAccountGitIdentities({ people, readGitIdentity, store });
  assert.deepEqual(second.map((entry) => entry.outcome), ["already-recorded", "already-recorded", "not-filled", "not-filled", "not-filled"]);
  assert.equal((await store.read("bob")).version, 1, "the second run wrote nothing");
});

test("reads a person's Git name and email from their own home's Git config, and takes its people from its arguments", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "v64-account-git-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Ana Diaz\n\temail = ana@shop.example\n");
  assert.deepEqual(await readHomeGitIdentity(home, { searchPath: process.env.PATH }), { email: "ana@shop.example", name: "Ana Diaz" });
  const empty = path.join(home, "empty");
  await mkdir(empty);
  assert.deepEqual(await readHomeGitIdentity(empty, { searchPath: process.env.PATH }), { email: "", name: "" });
  assert.deepEqual(parseArguments(["--system-root", "/state", "--person", "ana", "--person", "bob:bobos"]),
    { local: false, people: [{ osUser: "ana", personKey: "ana" }, { osUser: "bobos", personKey: "bob" }], systemRoot: "/state" });
  assert.throws(() => parseArguments(["--person", "ana"]), /--system-root/u);
  assert.throws(() => parseArguments(["--system-root", "/state"]), /--local, or one --person/u);
});

test("runs only as the account that owns the state root, and says why a Git config it cannot read was not filled", async (t) => {
  refuseOtherAccount({ ownerUid: 1001, systemRoot: "/state", uid: 1001 });
  assert.throws(() => refuseOtherAccount({ ownerUid: 1001, systemRoot: "/state", uid: 0 }),
    /Run this as the account that owns \/state \(uid 1001\), not uid 0/u);
  const home = await mkdtemp(path.join(os.tmpdir(), "v64-account-git-unreadable-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // A Git config Git cannot parse stands for one it cannot read: never reported as a person with no name.
  await writeFile(path.join(home, ".gitconfig"), "[user\n\tname = Broken\n");
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-account-git-unreadable-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAccountGitIdentityStore({ systemRoot: root });
  const readGitIdentity = (person) => readHomeGitIdentity(person.home, { searchPath: process.env.PATH });
  const [entry] = await fillAccountGitIdentities({ people: [{ home, personKey: "ana" }], readGitIdentity, store });
  assert.equal(entry.outcome, "not-filled");
  assert.match(entry.reason, /^their Git config could not be read: /u);
  // A name the record refuses (a control character) is reported, never thrown.
  const [refused] = await fillAccountGitIdentities({
    people: [{ personKey: "bob" }], readGitIdentity: async () => ({ email: "bob@shop.example", name: "Bob\u0007" }), store
  });
  assert.equal(refused.outcome, "not-filled");
  assert.match(refused.reason, /^their Git name and email could not be recorded: /u);
});
