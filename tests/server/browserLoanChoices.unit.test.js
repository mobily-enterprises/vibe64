import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createBrowserCommandGroup } from "@local/vibe64-browser-loan/server/command-group";
import { createLocalLenderPolicy } from "@local/vibe64-browser-loan/server/lender-policy";
import { createBrowserLoan } from "@local/vibe64-browser-loan/server/loan";
import { createBrowserSiteLists } from "@local/vibe64-browser-loan/server/site-lists";
import { currentActorUser } from "@local/vibe64-execution/server";
import { ownerLenderPolicy } from "../fixtures/browserLenderPolicy.js";

// The person's choices: a loan until they stop it, where the host's policy offers it (the local editor's does, a host
// offering 15, 30 or 60 minutes does not), and asking before each new site, saved with the site lists.
const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
const MEMBER = Object.freeze({ username: "sam", role: "member", displayName: "Sam" });
const SESSION = "2026-12-03_10-41-53";
const session = { projectSlug: "shop", sessionId: SESSION };
const STARTED = Date.parse("2026-12-03T12:00:00Z");
const local = Object.freeze({
  requestMeta: { request: { ip: "127.0.0.1", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" } } }
});
const remote = Object.freeze({
  requestMeta: { request: { ip: "203.0.113.9", headers: { host: "editor.example", origin: "https://editor.example" } } }
});
const NOT_LENT = Object.freeze({ active: false, lentByName: "", endsAt: null, connected: false, lastCommand: null });

const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const localPolicy = () => createLocalLenderPolicy({ localhostCheckBypassed: false });
// A host that offers 15, 30 or 60 minutes to its owner, signed in a minute ago.
const hostPolicy = () => ownerLenderPolicy({ signedInAt: async () => new Date(STARTED - 60_000).toISOString(), now: () => STARTED });

/** A loan on a clock the test moves, with the timers it set. */
function harness(lenderPolicy) {
  const clock = { now: STARTED };
  const timers = [];
  const browserLoan = createBrowserLoan({
    lenderPolicy,
    now: () => clock.now,
    publish: () => {},
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    }
  });
  return { browserLoan, clock, timers };
}

test("the local editor lends until the person stops it: no end time, no timer, and no time ends it", async () => {
  const { browserLoan, clock, timers } = harness(localPolicy());
  const person = currentActorUser();
  const { loan, pairingCode } = await browserLoan.lend({ ...session, minutes: "until-stopped" }, local);
  assert.equal(loan.endsAt, null);
  assert.equal(typeof pairingCode, "string");
  assert.deepEqual(timers, []);

  clock.now += 365 * 24 * 60 * 60_000;
  assert.equal(browserLoan.current().endsAt, null);
  const lender = await browserLoan.status(session, local);
  assert.equal(lender.active, true);
  assert.equal(lender.endsAt, null);
  assert.equal(lender.canLend, true);
  assert.deepEqual(lender.durations, [15, 30, 60, "until-stopped"]);
  assert.equal(lender.lentByName, person.displayName || person.username);
  assert.deepEqual(await browserLoan.status(session, remote),
    { active: true, lentByName: lender.lentByName, endsAt: null, connected: false, lastCommand: null, canLend: false });

  assert.equal((await browserLoan.stop(session, local)).lastEnd.reason, "stopped");
  assert.equal(browserLoan.current(), null);
});

test("a length the local editor does not offer is refused, naming every one it does", async () => {
  const { browserLoan } = harness(localPolicy());
  for (const minutes of [20, "15", "forever", null]) {
    await assert.rejects(browserLoan.lend({ ...session, minutes }, local), {
      status: 400,
      code: "vibe64_browser_minutes_invalid",
      message: "The browser is lent for 15, 30 or 60 minutes, or until you stop it."
    });
  }
  assert.equal(browserLoan.current(), null);
});

test("a host offering 15, 30 or 60 minutes refuses until stopped, and offers only its lengths to its lender", async () => {
  const { browserLoan, timers } = harness(hostPolicy());
  await assert.rejects(browserLoan.lend({ ...session, minutes: "until-stopped", vibe64User: OWNER }),
    { status: 400, code: "vibe64_browser_minutes_invalid", message: "The browser is lent for 15, 30 or 60 minutes." });
  assert.equal(browserLoan.current(), null);
  assert.deepEqual(timers, []);

  assert.deepEqual(await browserLoan.status({ ...session, vibe64User: OWNER }),
    { ...NOT_LENT, canLend: true, durations: [15, 30, 60], elsewhere: null, lastEnd: null });
  assert.deepEqual(await browserLoan.status({ ...session, vibe64User: MEMBER }), { ...NOT_LENT, canLend: false });

  const { loan } = await browserLoan.lend({ ...session, minutes: 60, vibe64User: OWNER });
  assert.equal(loan.endsAt, "2026-12-03T13:00:00.000Z");
  assert.deepEqual(timers.map(({ ms }) => ms), [60 * 60_000]);
});

test("browser status says a loan without an end time lasts until its lender stops it", async () => {
  const { browserLoan } = harness(localPolicy());
  await browserLoan.lend({ ...session, minutes: "until-stopped" }, local);
  browserLoan.connectionChanged(true);
  const group = createBrowserCommandGroup({ browserLoan, relay: { send: async () => ({ ok: true }) }, tempFolderOf: () => os.tmpdir() });
  const out = [];
  const result = await group.run({ ...session, actor: currentActorUser(), turnId: "turn-1", args: ["status"] },
    { stdout: (chunk) => out.push(String(chunk)), stderr: () => {} });
  assert.equal(result.exit, 0);
  assert.match(out.join(""), /lent their browser to this session until they stop it; it is connected\./u);
});

async function siteListsHarness() {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-choices-"));
  roots.push(systemRoot);
  const changes = [];
  const siteLists = createBrowserSiteLists({ systemRoot, lenderPolicy: hostPolicy(), onChange: (lists) => changes.push(lists) });
  const file = path.join(systemRoot, "editor-private", "browser-loan", "site-lists.json");
  return { changes, file, siteLists };
}

test("asking before each new site is saved with the lists and sent on, and every write says it", async () => {
  const { changes, file, siteLists } = await siteListsHarness();
  const off = { allow: [], block: ["bank.example"], askBeforeNewSites: false };
  assert.deepEqual(await siteLists.write({ ...off, vibe64User: OWNER }), off);
  assert.deepEqual(await siteLists.read({ vibe64User: OWNER }), { ...off, canLend: true });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), off);
  assert.deepEqual(changes, [off]);

  for (const asking of ["no", 0, null]) {
    await assert.rejects(siteLists.write({ allow: [], block: [], askBeforeNewSites: asking, vibe64User: OWNER }),
      { status: 400, code: "vibe64_browser_site_lists_invalid" });
  }
  assert.deepEqual(await siteLists.current(), off);
  assert.equal(changes.length, 1);

  // A write takes the switch as it takes the lists: one that does not say it is refused, and never turns asking back on.
  await assert.rejects(siteLists.write({ allow: [], block: [], vibe64User: OWNER }),
    { status: 400, code: "vibe64_browser_site_lists_invalid" });
  assert.deepEqual(await siteLists.current(), off);
  assert.equal(changes.length, 1);
});

test("lists saved before asking could be switched off ask; an asking that is not on or off is unreadable", async () => {
  const { file, siteLists } = await siteListsHarness();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ allow: ["shop.example"], block: [] }));
  assert.deepEqual(await siteLists.current(), { allow: ["shop.example"], block: [], askBeforeNewSites: true });
  await writeFile(file, JSON.stringify({ allow: [], block: [], askBeforeNewSites: "off" }));
  await assert.rejects(siteLists.current(), { status: 500, code: "vibe64_browser_site_lists_unreadable" });
});
