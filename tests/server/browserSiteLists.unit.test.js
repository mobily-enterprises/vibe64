import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import * as siteListsModule from "@local/vibe64-browser-loan/server/site-lists";
import { createLocalLenderPolicy } from "@local/vibe64-browser-loan/server/lender-policy";
import { ownerLenderPolicy } from "../fixtures/browserLenderPolicy.js";

const { createBrowserSiteLists } = siteListsModule;
// A list's most sites, as the guide and the Program say it; the module keeps its bound to itself.
const MAX_SITES = 200;

const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
const MEMBER = Object.freeze({ username: "sam", role: "member", displayName: "Sam" });

// No lists saved: nothing allowed or blocked, and the browser asks before each new site.
const NONE = Object.freeze({ allow: [], block: [], askBeforeNewSites: true });

const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

// The owner-only host's rule (tests/fixtures/browserLenderPolicy.js), unless a test gives another.
async function harness({ lenderPolicy = ownerLenderPolicy() } = {}) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-site-lists-"));
  roots.push(systemRoot);
  const changes = [];
  const siteLists = createBrowserSiteLists({ systemRoot, lenderPolicy, onChange: (lists) => changes.push(lists) });
  const file = path.join(systemRoot, "editor-private", "browser-loan", "site-lists.json");
  return { changes, file, siteLists, systemRoot };
}

test("no saved lists are two empty lists, asking before each new site", async () => {
  const { siteLists } = await harness();
  assert.deepEqual(await siteLists.current(), NONE);
  assert.deepEqual(await siteLists.read({ vibe64User: OWNER }), { ...NONE, canLend: true });
});

test("the owner's lists are saved normalized, without repeats, and sent on", async () => {
  const { changes, file, siteLists } = await harness();
  const written = await siteLists.write({
    allow: [" Shop.Example ", "*.Docs.example", "shop.example"],
    block: ["BANK.example", "bank.example", "*.ads-1.example"],
    askBeforeNewSites: true,
    vibe64User: OWNER
  });
  const expected = { allow: ["shop.example", "*.docs.example"], block: ["bank.example", "*.ads-1.example"], askBeforeNewSites: true };
  assert.deepEqual(written, expected);
  assert.deepEqual(await siteLists.read({ vibe64User: OWNER }), { ...expected, canLend: true });
  assert.deepEqual(await siteLists.current(), expected);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), expected);
  // In the editor's private state, the owner's alone.
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.deepEqual(changes, [expected]);

  await siteLists.write({ ...NONE, vibe64User: OWNER });
  assert.deepEqual(await siteLists.current(), NONE);
  assert.deepEqual(changes.at(-1), NONE);
});

test("members and Colleague can neither read nor change the lists: their read says only that they cannot lend", async () => {
  const { changes, siteLists } = await harness();
  await siteLists.write({ allow: ["shop.example"], block: ["bank.example"], askBeforeNewSites: true, vibe64User: OWNER });
  changes.splice(0);
  assert.deepEqual(await siteLists.read({ vibe64User: MEMBER }), { canLend: false });
  assert.deepEqual(await siteLists.read({}), { canLend: false });
  await assert.rejects(siteLists.write({ allow: [], block: ["bank.example"], vibe64User: MEMBER }),
    { status: 403, code: "vibe64_owner_required" });
  assert.deepEqual(await siteLists.read({ vibe64User: OWNER }, { colleague: true }), { canLend: false });
  await assert.rejects(siteLists.write({ allow: [], block: [], vibe64User: OWNER }, { channel: "automation" }),
    { status: 403, code: "vibe64_browser_owner_page_required" });
  await assert.rejects(siteLists.write({ allow: [], block: [], askBeforeNewSites: false, vibe64User: OWNER }, { colleague: true }),
    { status: 403, code: "vibe64_browser_owner_page_required" });
  assert.deepEqual(changes, []);
  assert.deepEqual(await siteLists.current(), { allow: ["shop.example"], block: ["bank.example"], askBeforeNewSites: true });
});

test("an entry that is not a host is refused by name", async () => {
  const { changes, siteLists } = await harness();
  const bad = ["https://bank.example", "bank.example/login", "bank.example:8443", "bank example", "", "   ", "*.", "a..b", "*bank.example"];
  for (const entry of bad) {
    await assert.rejects(siteLists.write({ allow: [], block: ["ok.example", entry], vibe64User: OWNER }), (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "vibe64_browser_site_invalid");
      assert.equal(error.details.entry, entry);
      assert.equal(error.details.list, "block");
      assert.ok(error.message.includes(`"${entry}"`), error.message);
      return true;
    });
  }
  await assert.rejects(siteLists.write({ allow: [42], block: [], vibe64User: OWNER }), { status: 400, code: "vibe64_browser_site_invalid" });
  await assert.rejects(siteLists.write({ allow: "shop.example", block: [], vibe64User: OWNER }), { status: 400 });
  assert.deepEqual(changes, []);
  assert.deepEqual(await siteLists.current(), NONE);
});

test("a list holds at most 200 sites, counted after repeats go", async () => {
  assert.equal(Object.hasOwn(siteListsModule, "MAX_SITES"), false, "the bound is the module's own");
  const { siteLists } = await harness();
  const sites = (count) => Array.from({ length: count }, (_, index) => `site-${index}.example`);
  await assert.rejects(siteLists.write({ allow: sites(MAX_SITES + 1), block: [], vibe64User: OWNER }),
    { status: 400, code: "vibe64_browser_site_lists_too_long" });
  const full = await siteLists.write({ allow: [...sites(MAX_SITES), "site-0.example"], block: [], askBeforeNewSites: true, vibe64User: OWNER });
  assert.equal(full.allow.length, MAX_SITES);
});

test("a corrupt lists file is an error, never two empty lists", async () => {
  const { file, siteLists } = await harness();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "{not json");
  await assert.rejects(siteLists.current(), { status: 500, code: "vibe64_browser_site_lists_unreadable" });
  await assert.rejects(siteLists.read({ vibe64User: OWNER }), { status: 500, code: "vibe64_browser_site_lists_unreadable" });
  await writeFile(file, JSON.stringify({ allow: ["shop.example"] }));
  await assert.rejects(siteLists.current(), { status: 500, code: "vibe64_browser_site_lists_unreadable" });
});

test("without a host's policy, the person at this computer keeps the lists from their own editor's page; Colleague never", async () => {
  const { changes, siteLists } = await harness({ lenderPolicy: createLocalLenderPolicy({ localhostCheckBypassed: false }) });
  const local = { requestMeta: { request: { ip: "127.0.0.1", headers: { host: "localhost:3000", origin: "http://localhost:3000" } } } };
  const remote = { requestMeta: { request: { ip: "203.0.113.9", headers: { host: "editor.example" } } } };
  const saved = { allow: [], block: ["bank.example"], askBeforeNewSites: true };
  assert.deepEqual(await siteLists.write(saved, local), saved);
  assert.deepEqual(await siteLists.read({}, local), { ...saved, canLend: true });
  assert.deepEqual(await siteLists.read({}, remote), { canLend: false });
  await assert.rejects(siteLists.write({ allow: [], block: [] }, remote), { status: 403, code: "vibe64_browser_local_request_required" });
  await assert.rejects(siteLists.write({ allow: [], block: [] }, { ...local, colleague: { thread: "t" } }),
    { status: 403, code: "vibe64_browser_owner_page_required" });
  assert.deepEqual(changes, [saved]);
});
