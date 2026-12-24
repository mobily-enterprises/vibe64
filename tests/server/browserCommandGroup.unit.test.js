import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  REFUSED_EXIT,
  TIMED_OUT_EXIT,
  USAGE_EXIT,
  createBrowserCommandGroup
} from "../../packages/vibe64-browser-loan/src/server/browserCommandGroup.js";
import { createBrowserLoan } from "../../packages/vibe64-browser-loan/src/server/browserLoan.js";

const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
// A host's lender policy that admits the person who asks: who may lend is browserLoan.unit.test.js's subject.
const LENDER_POLICY = Object.freeze({
  admit: async ({ vibe64User }) => ({ username: vibe64User.username, displayName: vibe64User.displayName }),
  durations: Object.freeze([15, 30, 60, "until-stopped"])
});
const SESSION = "2026-12-03_10-41-53";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const scratch = await mkdtemp(path.join(os.tmpdir(), "browser-group-"));
after(() => rm(scratch, { recursive: true, force: true }));
const sourceRoot = path.join(scratch, "source");
const tempFolder = path.join(scratch, "tmp");
const elsewhere = path.join(scratch, "elsewhere");
await Promise.all([sourceRoot, tempFolder, elsewhere].map((folder) => mkdir(folder, { recursive: true })));

function browserError(status, code, message, details) {
  return Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
}

/** A loan lent by Tony to the session (unless lend is false) and a relay that answers what `answer` gives. */
async function harness({ lend = true, minutes = 15, connected = true, answer = async () => ({ ok: true }) } = {}) {
  const browserLoan = createBrowserLoan({
    lenderPolicy: LENDER_POLICY,
    publish: () => {},
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  if (lend) {
    await browserLoan.lend({ projectSlug: "shop", sessionId: SESSION, minutes, vibe64User: OWNER });
    if (connected) browserLoan.connectionChanged(true);
  }
  const sent = [];
  const relay = {
    send: async (command) => {
      sent.push(command);
      return answer(command);
    }
  };
  const group = createBrowserCommandGroup({ browserLoan, relay, tempFolderOf: () => tempFolder });
  async function run(args, { actor = OWNER, cwd = sourceRoot, projectSlug = "shop", signal } = {}) {
    const out = [];
    const err = [];
    const result = await group.run(
      { sessionId: SESSION, projectSlug, actor, turnId: "turn-1", args, cwd, sourceRoot, ...(signal ? { signal } : {}) },
      { stdout: (chunk) => out.push(Buffer.from(chunk)), stderr: (chunk) => err.push(Buffer.from(chunk)) }
    );
    const bytes = Buffer.concat(out);
    return { exit: result.exit, stdout: bytes.toString("utf8"), bytes, stderr: Buffer.concat(err).toString("utf8") };
  }
  return { browserLoan, group, run, sent };
}

test("a command used wrongly exits 2 with the help, and nothing reaches the browser", async () => {
  const { group, run, sent } = await harness();
  assert.match(group.help, /declined/u);
  assert.match(group.help, /don't retry it another way/u);
  assert.match(group.help, /Never type a password and never pay/u);
  assert.match(group.help, /"Vibe64" tab group/u);
  for (const args of [
    [],
    ["fly"],
    ["--bogus", "tabs"],
    ["tabs", "extra"],
    ["status", "now"],
    ["open"],
    ["navigate", "abc", "https://shop.example/"],
    ["close", "-1"],
    ["eval", "5"],
    ["cdp", "5", "not-a-method"],
    ["cdp", "5", "Page.navigate", "[1]"],
    ["cdp", "5", "Page.navigate", "{nope"],
    ["screenshot", "5"]
  ]) {
    const answer = await run(args);
    assert.equal(answer.exit, USAGE_EXIT, JSON.stringify(args));
    assert.match(answer.stderr, /Usage: vibe64-helper browser/u);
  }
  // Only http and https addresses open.
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "not a url"]) {
    assert.equal((await run(["open", url])).exit, USAGE_EXIT, url);
    assert.equal((await run(["navigate", "5", url])).exit, USAGE_EXIT, url);
  }
  // --timeout takes 1 to 120 seconds, before the command's arguments.
  for (const args of [["--timeout", "0", "tabs"], ["--timeout=121", "tabs"], ["--timeout", "x", "tabs"], ["--timeout"], ["close", "5", "--timeout", "5"]]) {
    const answer = await run(args);
    assert.equal(answer.exit, USAGE_EXIT, JSON.stringify(args));
  }
  assert.deepEqual(sent, []);
});

test("without a loan for this session, or before its browser connects, every command is refused with 77", async () => {
  const notLent = await harness({ lend: false });
  for (const args of [["tabs"], ["status"], ["open", "https://shop.example/"]]) {
    const answer = await notLent.run(args);
    assert.equal(answer.exit, REFUSED_EXIT);
    assert.match(answer.stderr, /No browser is lent to this session/u);
  }
  assert.deepEqual(notLent.sent, []);

  const notConnected = await harness({
    connected: false,
    answer: async () => { throw browserError(409, "vibe64_browser_not_connected", "The lent browser is not connected."); }
  });
  const answer = await notConnected.run(["tabs"]);
  assert.equal(answer.exit, REFUSED_EXIT);
  assert.match(answer.stderr, /The lent browser is not connected\./u);
  const status = await notConnected.run(["status"]);
  assert.equal(status.exit, 0);
  assert.match(status.stdout, /Tony lent their browser to this session until .*not connected yet/u);
});

test("status says a loan with no end time lasts until the lender stops it", async () => {
  const { run } = await harness({ minutes: "until-stopped" });
  const status = await run(["status"]);
  assert.deepEqual([status.exit, status.stdout], [0, "Tony lent their browser to this session until they stop it; it is connected.\n"]);
});

test("the browser's refusals exit 77 in plain words, and a decline names the owner and says not to retry", async () => {
  const declined = await harness({
    answer: async () => { throw browserError(403, "vibe64_browser_declined", "The person who lent the browser declined this.", { reason: "declined" }); }
  });
  const answer = await declined.run(["open", "https://bank.example/"]);
  assert.equal(answer.exit, REFUSED_EXIT);
  assert.match(answer.stderr, /^Tony declined this in the browser: that is their answer; don't retry it another way\./u);

  const blocked = await harness({
    answer: async () => { throw browserError(403, "vibe64_browser_blocked-site", "That site is blocked for the AI by the person who lent the browser."); }
  });
  const refusal = await blocked.run(["navigate", "7", "https://bank.example/"]);
  assert.equal(refusal.exit, REFUSED_EXIT);
  assert.match(refusal.stderr, /That site is blocked for the AI/u);
  assert.deepEqual(blocked.sent[0].params, { tabId: 7, url: "https://bank.example/" });
});

test("a browser that does not answer in time exits 124, and --timeout sets the wait", async () => {
  const { run, sent } = await harness({
    answer: async () => { throw browserError(504, "vibe64_browser_timed_out", "The browser did not answer \"tabs\" in time."); }
  });
  const answer = await run(["--timeout", "5", "tabs"]);
  assert.equal(answer.exit, TIMED_OUT_EXIT);
  assert.match(answer.stderr, /did not answer "tabs" in time/u);
  assert.equal(sent[0].timeoutMs, 5000);
  await run(["tabs"]);
  assert.equal(sent[1].timeoutMs, 30_000);
});

test("eval sends the JavaScript, from a word or a file in the session, and prints its value as JSON", async () => {
  const { browserLoan, run, sent } = await harness({ answer: async () => ({ title: "Shop", count: 3 }) });
  const cancellation = new AbortController();
  const answer = await run(["eval", "--timeout=60", "5", "document.title"], { signal: cancellation.signal });
  assert.equal(answer.exit, 0);
  assert.deepEqual(JSON.parse(answer.stdout), { title: "Shop", count: 3 });
  // The relay gets the loan's id and the request's signal, which the caller going away aborts.
  assert.deepEqual(sent[0], {
    loanId: browserLoan.current().id,
    op: "eval",
    params: { tabId: 5, expression: "document.title" },
    timeoutMs: 60_000,
    signal: cancellation.signal
  });

  await writeFile(path.join(tempFolder, "script.js"), "1 + 1");
  assert.equal((await run(["eval", "5", "--file", path.join(tempFolder, "script.js")])).exit, 0);
  assert.equal(sent[1].params.expression, "1 + 1");

  // At most 64 KiB, as a word or a file; a file outside the session's folders is never read.
  const big = "x".repeat(64 * 1024 + 1);
  assert.equal((await run(["eval", "5", big])).exit, USAGE_EXIT);
  await writeFile(path.join(sourceRoot, "big.js"), big);
  const tooLong = await run(["eval", "5", "--file", "big.js"]);
  assert.equal(tooLong.exit, USAGE_EXIT);
  assert.match(tooLong.stderr, /longer than 64 KiB/u);
  await writeFile(path.join(elsewhere, "secret.js"), "secret");
  const outside = await run(["eval", "5", "--file", path.join(elsewhere, "secret.js")]);
  assert.equal(outside.exit, USAGE_EXIT);
  assert.match(outside.stderr, /not in this session's source or its TMPDIR/u);
  await symlink(path.join(elsewhere, "secret.js"), path.join(sourceRoot, "link.js"));
  assert.equal((await run(["eval", "5", "--file", "link.js"])).exit, USAGE_EXIT);
  assert.equal(sent.length, 2);
});

test("screenshot writes the PNG only inside the session's source or TMPDIR, and prints its path and size", async () => {
  // The extension's answer (background.js's screenshot); a bare string, or no data, is no image.
  const { run, sent } = await harness({ answer: async () => ({ format: "png", data: PNG.toString("base64") }) });
  const answer = await run(["screenshot", "5", "shot.png"]);
  assert.equal(answer.exit, 0);
  const written = path.join(sourceRoot, "shot.png");
  assert.deepEqual(await readFile(written), PNG);
  assert.equal(answer.stdout, `${written} (${PNG.length} bytes)\n`);
  assert.deepEqual(sent[0].params, { tabId: 5 });

  assert.equal((await run(["screenshot", "5", path.join(tempFolder, "shot.png")])).exit, 0);
  assert.deepEqual(await readFile(path.join(tempFolder, "shot.png")), PNG);

  await symlink(elsewhere, path.join(sourceRoot, "out"));
  for (const file of [path.join(elsewhere, "shot.png"), "../elsewhere/shot.png", "out/shot.png", "missing/shot.png"]) {
    const refused = await run(["screenshot", "5", file]);
    assert.equal(refused.exit, USAGE_EXIT, file);
  }
  // A link already at the name is replaced, never written through.
  await writeFile(path.join(elsewhere, "target.png"), "keep");
  await symlink(path.join(elsewhere, "target.png"), path.join(sourceRoot, "linked.png"));
  assert.equal((await run(["screenshot", "5", "linked.png"])).exit, 0);
  assert.equal(await readFile(path.join(elsewhere, "target.png"), "utf8"), "keep");
  assert.equal(sent.length, 3);
});

test("a screenshot answer that is not the extension's { format: \"png\", data } writes nothing", async () => {
  for (const value of [PNG.toString("base64"), { format: "png", data: "" }, { format: "jpeg", data: "AAAA" }, null]) {
    const { run } = await harness({ answer: async () => value });
    const answer = await run(["screenshot", "5", "none.png"]);
    assert.deepEqual([answer.exit, answer.stderr], [1, "The browser answered no image.\n"], JSON.stringify(value));
    await assert.rejects(readFile(path.join(sourceRoot, "none.png")), { code: "ENOENT" });
  }
});

test("cdp sends the method and its parameters", async () => {
  const { run, sent } = await harness({ answer: async () => ({ result: { value: 2 } }) });
  const answer = await run(["cdp", "9", "Runtime.evaluate", "{\"expression\":\"1+1\"}"]);
  assert.equal(answer.exit, 0);
  assert.deepEqual(JSON.parse(answer.stdout), { result: { value: 2 } });
  assert.deepEqual(sent[0].params, { tabId: 9, method: "Runtime.evaluate", params: { expression: "1+1" } });
  await run(["cdp", "9", "Page.reload"]);
  assert.deepEqual(sent[1].params, { tabId: 9, method: "Page.reload", params: {} });
});

test("output is cut at 256 KiB with a note", async () => {
  const { run } = await harness({ answer: async () => "y".repeat(300 * 1024) });
  const answer = await run(["eval", "5", "big()"]);
  assert.equal(answer.exit, 0);
  assert.equal(Buffer.byteLength(answer.stdout), 256 * 1024);
  assert.match(answer.stderr, /output cut at 256 KiB \(\d+ bytes in all\)/u);
});

test("only a request the lender sent may drive the browser", async () => {
  const { run, sent } = await harness();
  const sam = { username: "sam", role: "member", preferredName: "Sam" };
  const answer = await run(["tabs"], { actor: sam });
  assert.equal(answer.exit, REFUSED_EXIT);
  assert.match(answer.stderr, /Tony lent the browser to this session, but this request was sent by Sam/u);
  assert.equal((await run(["tabs"], { actor: null })).exit, REFUSED_EXIT);
  assert.deepEqual(sent, []);
  const status = await run(["status"], { actor: sam });
  assert.equal(status.exit, 0);
  assert.match(status.stdout, /it is connected\.\n.*request was sent by Sam/su);
  assert.equal((await run(["tabs"])).exit, 0);
  assert.equal(sent.length, 1);
});

test("screenshot <tabId> - writes the PNG to standard output", async () => {
  const { run } = await harness({ answer: async () => ({ format: "png", data: PNG.toString("base64") }) });
  const answer = await run(["screenshot", "5", "-"]);
  assert.equal(answer.exit, 0, answer.stderr);
  assert.deepEqual(answer.bytes, PNG);
});

test("a folder swapped for a link while the browser answers gets no screenshot", async () => {
  const shots = path.join(sourceRoot, "shots");
  await mkdir(shots);
  const { run } = await harness({
    answer: async () => {
      await rename(shots, path.join(sourceRoot, "shots-moved"));
      await symlink(elsewhere, shots);
      return { format: "png", data: PNG.toString("base64") };
    }
  });
  const answer = await run(["screenshot", "5", "shots/race.png"]);
  assert.equal(answer.exit, USAGE_EXIT, answer.stdout);
  await assert.rejects(readFile(path.join(elsewhere, "race.png")), { code: "ENOENT" });
  assert.deepEqual((await readdir(elsewhere)).filter((name) => name.includes("race")), []);
});

test("--file is read only after the loan and its driver are checked", async () => {
  const notLent = await harness({ lend: false });
  const missing = await notLent.run(["eval", "5", "--file", "missing.js"]);
  assert.equal(missing.exit, REFUSED_EXIT, missing.stderr);
  assert.match(missing.stderr, /No browser is lent to this session/u);

  const { run, sent } = await harness();
  const sam = { username: "sam", role: "member", preferredName: "Sam" };
  const other = await run(["cdp", "5", "Page.navigate", "--file", "missing.json"], { actor: sam });
  assert.equal(other.exit, REFUSED_EXIT, other.stderr);
  assert.match(other.stderr, /request was sent by Sam/u);
  assert.deepEqual(sent, []);
});

test("a name starting with two dots is a file in the session, not its parent", async () => {
  const { run, sent } = await harness({ answer: async () => ({ format: "png", data: PNG.toString("base64") }) });
  await writeFile(path.join(sourceRoot, "..notes.js"), "2 + 2");
  const evaluated = await run(["eval", "5", "--file", "..notes.js"]);
  assert.equal(evaluated.exit, 0, evaluated.stderr);
  assert.equal(sent[0].params.expression, "2 + 2");
  const shot = await run(["screenshot", "5", "..shot.png"]);
  assert.equal(shot.exit, 0, shot.stderr);
  assert.deepEqual(await readFile(path.join(sourceRoot, "..shot.png")), PNG);
});

test("a request from another project with the same session id never reaches the loan", async () => {
  const { run, sent } = await harness();
  const answer = await run(["tabs"], { projectSlug: "other" });
  assert.equal(answer.exit, REFUSED_EXIT);
  assert.deepEqual(sent, []);
});

test("--file outside the session's folders, or missing, gets one sentence, and nothing outside is opened", async () => {
  const { run, sent } = await harness();
  // A file outside that the editor may not read: refused for where it is, never with the error opening it would meet.
  const unreadable = path.join(elsewhere, "unreadable.js");
  await writeFile(unreadable, "secret", { mode: 0o000 });
  // A file nobody can open, whoever runs this: the mode above does not stop root, a link to itself does. Opening it
  // first, and refusing it by where it is afterwards, would report the open's error (ELOOP) instead.
  const unopenable = path.join(elsewhere, "unopenable.js");
  await symlink("unopenable.js", unopenable);
  for (const file of [unreadable, unopenable, "/nope", "/nope/deeper.js", "missing.js", path.join(tempFolder, "missing.js")]) {
    const answer = await run(["eval", "5", "--file", file]);
    assert.equal(answer.exit, USAGE_EXIT, file);
    assert.ok(answer.stderr.startsWith(`${file} is not in this session's source or its TMPDIR: name a file there.\n`), answer.stderr);
    assert.doesNotMatch(answer.stderr, /EACCES|ENOENT|ELOOP|permission denied|does not exist|symbolic links/iu, file);
  }
  assert.deepEqual(sent, []);
});

test("a screenshot that cannot be written says so in a sentence naming the path given, never the open folder's", async () => {
  const { run } = await harness({ answer: async () => ({ format: "png", data: PNG.toString("base64") }) });
  await mkdir(path.join(sourceRoot, "a-folder"));
  const folder = await run(["screenshot", "5", "a-folder"]);
  assert.equal(folder.exit, USAGE_EXIT, folder.stderr);
  assert.ok(folder.stderr.startsWith("a-folder could not be saved: a folder has that name.\n"), folder.stderr);
  const long = `${"x".repeat(300)}.png`;
  const tooLong = await run(["screenshot", "5", long]);
  assert.equal(tooLong.exit, USAGE_EXIT, tooLong.stderr);
  assert.ok(tooLong.stderr.startsWith(`${long} could not be saved: its name is too long.\n`), tooLong.stderr);
  for (const answer of [folder, tooLong]) assert.doesNotMatch(answer.stderr, /\/proc\/self\/fd|EISDIR|ENAMETOOLONG/u);
});

test("cdp refuses, with 77 and before sending, a method the extension refuses", async () => {
  const { run, sent } = await harness();
  for (const method of ["Network.getAllCookies", "Storage.clearDataForOrigin", "Browser.close", "Target.createTarget", "DOM.setFileInputFiles", "CSS.setStyleTexts"]) {
    const answer = await run(["cdp", "5", method, "{}"]);
    assert.equal(answer.exit, REFUSED_EXIT, method);
    assert.match(answer.stderr, /refuses that command.*cookies/u, method);
    assert.ok(answer.stderr.includes(method), method);
  }
  assert.deepEqual(sent, []);
  // The allowlist's rules: a whole domain, a prefix and one method.
  for (const method of ["Input.dispatchKeyEvent", "CSS.getComputedStyleForNode", "Runtime.evaluate"]) {
    assert.equal((await run(["cdp", "5", method, "{}"])).exit, 0, method);
  }
  assert.deepEqual(sent.map((command) => command.params.method), ["Input.dispatchKeyEvent", "CSS.getComputedStyleForNode", "Runtime.evaluate"]);
});
