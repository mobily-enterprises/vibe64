import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createBrowserLoan } from "@local/vibe64-browser-loan/server/loan";
import { MAX_RESULT_BYTES, createBrowserLoanRelay } from "@local/vibe64-browser-loan/server/relay";
import { ownerLenderPolicy } from "../fixtures/browserLenderPolicy.js";

const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
const SESSION = "2026-12-03_10-41-53";
const session = { projectSlug: "shop", sessionId: SESSION };
const CODE = Buffer.alloc(32, 7).toString("base64url");
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const OPS = ["navigate", "click", "cdp"];
const LISTS = Object.freeze({ allow: ["*.shop.example"], block: ["bank.example"], askBeforeNewSites: true });
const WORKSPACE = "acme.example.studio";

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.closed = null;
    this.pings = 0;
  }

  send(text) {
    this.sent.push(JSON.parse(text));
  }

  close(code, reason) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit("close", code, reason);
  }

  ping() {
    this.pings += 1;
  }

  say(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }

  last() {
    return this.sent.at(-1);
  }
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer(callback, ms) {
      const timer = { callback, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    },
    live(ms) {
      return timers.filter((timer) => !timer.cleared && !timer.fired && timer.ms === ms);
    },
    fire(ms) {
      const due = this.live(ms);
      assert.ok(due.length > 0, `a ${ms} ms timer is waiting`);
      for (const timer of due) {
        timer.fired = true;
        timer.callback();
      }
    }
  };
}

// The owner-only host's rule, offering the lengths durations names when given, and a loan for minutes.
async function harness({ extensionIds = [EXTENSION_ID], lend = true, siteLists = async () => ({ ...LISTS }), durations, minutes = 15 } = {}) {
  const clock = { now: Date.parse("2026-12-03T12:00:00Z") };
  const timers = fakeTimers();
  const owners = ownerLenderPolicy({ signedInAt: async () => new Date(clock.now - 60_000).toISOString(), now: () => clock.now });
  const browserLoan = createBrowserLoan({
    lenderPolicy: durations ? { admit: owners.admit, durations } : owners,
    now: () => clock.now,
    randomBytes: () => Buffer.alloc(32, 7),
    publish: () => {},
    setTimer: (callback, ms) => ({ callback, ms, unref() {} }),
    clearTimer: () => {}
  });
  const warnings = [];
  const relay = createBrowserLoanRelay({
    browserLoan,
    extensionIds,
    ops: OPS,
    protocolVersion: 1,
    siteLists,
    logger: { warn: (...args) => warnings.push(args) },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });
  if (lend) await browserLoan.lend({ ...session, minutes, vibe64User: OWNER });
  return { browserLoan, clock, relay, timers, warnings };
}

function connect(relay, hello = { type: "hello", code: CODE, version: "1.0.0" }) {
  const socket = new FakeSocket();
  relay.accept(socket, { workspace: WORKSPACE });
  if (hello) socket.say(hello);
  return socket;
}

// The relay reads the site lists before it answers ready.
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function paired() {
  const context = await harness();
  const socket = connect(context.relay);
  await settle();
  assert.equal(socket.last().type, "ready");
  return { ...context, socket, loanId: context.browserLoan.current().id };
}

function commands(socket) {
  return socket.sent.filter((message) => message.type === "command");
}

test("only the Vibe64 extension's origin is admitted", async () => {
  const { relay } = await harness();
  assert.equal(relay.admits({ origin: `chrome-extension://${EXTENSION_ID}` }), true);
  assert.equal(relay.admits({ origin: "chrome-extension://pppppppppppppppppppppppppppppppp" }), false);
  assert.equal(relay.admits({ origin: "https://shop.example" }), false);
  assert.equal(relay.admits({}), false);
  const closed = (await harness({ extensionIds: [] })).relay;
  assert.equal(closed.admits({ origin: `chrome-extension://${EXTENSION_ID}` }), false);
});

test("a hello with the code in time pairs once and answers ready", async () => {
  const { browserLoan, relay, socket, timers } = await paired();
  assert.deepEqual(socket.last(),
    { type: "ready", endsAt: "2026-12-03T12:15:00.000Z", project: "shop", workspace: WORKSPACE, siteLists: LISTS });
  assert.equal(socket.closed, null);
  assert.equal(browserLoan.current().connected, true);
  assert.ok(browserLoan.current().pairedAt);
  assert.equal(timers.live(3_000).length, 0);
  // The code pairs once, and one browser holds the loan.
  const second = connect(relay);
  assert.deepEqual(second.closed, { code: 4403, reason: "Not paired." });
  assert.equal(browserLoan.current().connected, true);
});

test("a wrong code, a reused code, no loan, no hello and an old extension are refused", async () => {
  const wrong = await harness();
  assert.deepEqual(connect(wrong.relay, { type: "hello", code: "nope", version: "1" }).closed, { code: 4403, reason: "Not paired." });
  assert.equal(wrong.browserLoan.current().connected, false);

  const reused = await harness();
  const first = connect(reused.relay);
  first.close(1006, "");
  assert.equal(reused.browserLoan.current(), null);
  await reused.browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  reused.browserLoan.pair(CODE);
  assert.deepEqual(connect(reused.relay).closed, { code: 4403, reason: "Not paired." });

  const none = await harness({ lend: false });
  assert.deepEqual(connect(none.relay).closed, { code: 4403, reason: "Not paired." });

  const silent = await harness();
  const quiet = connect(silent.relay, null);
  silent.timers.fire(3_000);
  assert.equal(quiet.closed.code, 4408);
  assert.equal(silent.browserLoan.current().pairedAt, null);

  const old = await harness();
  const outdated = connect(old.relay, { type: "hello", code: CODE, version: "0.9.0" });
  assert.deepEqual(outdated.closed, { code: 4426, reason: "Download the Vibe64 browser extension again." });
  assert.equal(old.browserLoan.current().pairedAt, null);
});

test("a command resolves with the browser's value and rejects with its reason", async () => {
  const { browserLoan, relay, socket, loanId } = await paired();
  const done = relay.send({ loanId, op: "cdp", params: { method: "DOM.getDocument", secret: "x" } });
  const [command] = commands(socket);
  assert.deepEqual(command, { type: "command", id: command.id, op: "cdp", params: { method: "DOM.getDocument", secret: "x" } });
  assert.deepEqual({ ...browserLoan.current().lastCommand, at: undefined }, { op: "cdp", method: "DOM.getDocument", at: undefined });
  socket.say({ type: "result", id: command.id, ok: true, value: { nodeId: 1 } });
  assert.deepEqual(await done, { nodeId: 1 });

  const refused = relay.send({ loanId, op: "navigate", params: { url: "https://bank.example" } });
  socket.say({ type: "result", id: commands(socket)[1].id, ok: false, error: { reason: "blocked-site" } });
  await assert.rejects(refused, (error) => error.code === "vibe64_browser_blocked-site" && error.status === 403
    && /blocked/.test(error.message) && error.details.reason === "blocked-site");
  const declined = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result", id: commands(socket)[2].id, ok: false, error: { reason: "declined", message: "Owner said no" } });
  await assert.rejects(declined, (error) => error.code === "vibe64_browser_declined" && error.status === 403
    && error.message.includes("Owner said no"));
  const odd = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result", id: commands(socket)[3].id, ok: false, error: { reason: "whatever" } });
  await assert.rejects(odd, { code: "vibe64_browser_failed", status: 409 });
  await assert.rejects(relay.send({ loanId, op: "eval" }), { status: 400 });
  await assert.rejects(relay.send({ loanId: "another-loan", op: "click" }), { status: 403, code: "vibe64_browser_not_lent" });
  await assert.rejects(relay.send({ op: "click" }), { status: 403, code: "vibe64_browser_not_lent" });
});

test("a command without a loan is 403, and with an unconnected loan 409", async () => {
  const none = await harness({ lend: false });
  await assert.rejects(none.relay.send({ loanId: "", op: "click" }), { status: 403, code: "vibe64_browser_not_lent" });
  const unpaired = await harness();
  await assert.rejects(unpaired.relay.send({ loanId: unpaired.browserLoan.current().id, op: "click" }),
    { status: 409, code: "vibe64_browser_not_connected" });
});

test("a command times out with 504 and the loan stays; asking gives the owner 120 s", async () => {
  const { browserLoan, relay, socket, timers, loanId } = await paired();
  const slow = relay.send({ loanId, op: "click", params: {}, timeoutMs: 5_000 });
  timers.fire(5_000);
  await assert.rejects(slow, { status: 504, code: "vibe64_browser_timed_out" });
  assert.equal(browserLoan.current().connected, true);
  assert.equal(socket.closed, null);

  const asked = relay.send({ loanId, op: "click", params: {}, timeoutMs: 999_999 });
  const id = commands(socket)[1].id;
  assert.equal(timers.live(120_000).length, 1);
  const before = timers.live(120_000)[0];
  socket.say({ type: "asking", id });
  assert.equal(before.cleared, true);
  assert.equal(timers.live(120_000).length, 1);
  socket.say({ type: "result", id, ok: true, value: "yes" });
  assert.equal(await asked, "yes");
});

test("a fifth command waits until one of four finishes", async () => {
  const { relay, socket, loanId } = await paired();
  const sent = [1, 2, 3, 4, 5].map((n) => relay.send({ loanId, op: "click", params: { n } }));
  assert.equal(commands(socket).length, 4);
  socket.say({ type: "result", id: commands(socket)[2].id, ok: true, value: 3 });
  assert.equal(await sent[2], 3);
  assert.equal(commands(socket).length, 5);
  assert.deepEqual(commands(socket)[4].params, { n: 5 });
});

function partsOf(message, count) {
  const text = JSON.stringify(message);
  const size = Math.ceil(text.length / count);
  return Array.from({ length: count }, (_, index) =>
    ({ type: "result-part", id: message.id, index, count, data: text.slice(index * size, (index + 1) * size) }));
}

test("a result sent as ordered parts resolves with the whole value; a whole result still works", async () => {
  const { browserLoan, relay, socket, timers, loanId } = await paired();
  const shot = relay.send({ loanId, op: "cdp", params: { method: "Page.captureScreenshot" }, timeoutMs: 7_000 });
  const id = commands(socket)[0].id;
  const value = { format: "png", data: "iVBORw0KGgo=".repeat(1000), note: "é\"ü" };
  for (const part of partsOf({ type: "result", id, ok: true, value }, 3)) socket.say(part);
  assert.deepEqual(await shot, value);
  assert.equal(timers.live(7_000).length, 0);

  const whole = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result", id: commands(socket)[1].id, ok: true, value: "done" });
  assert.equal(await whole, "done");
  assert.equal(browserLoan.current().connected, true);
});

test("parts out of order fail only their command; parts for no command are ignored", async () => {
  const { browserLoan, relay, socket, loanId } = await paired();
  const broken = relay.send({ loanId, op: "click", params: {} });
  const fine = relay.send({ loanId, op: "click", params: {} });
  const [first, second] = commands(socket).map((command) => command.id);
  const parts = partsOf({ type: "result", id: first, ok: true, value: "x".repeat(100) }, 3);
  socket.say(parts[0]);
  socket.say(parts[2]);
  await assert.rejects(broken, (error) => error.code === "vibe64_browser_failed" && /out of order/.test(error.message));
  socket.say(parts[1]);
  socket.say({ type: "result-part", id: "999", index: 0, count: 1, data: "{}" });
  socket.say({ type: "result", id: second, ok: true, value: 2 });
  assert.equal(await fine, 2);
  assert.equal(browserLoan.current().connected, true);
  assert.equal(socket.closed, null);

  const garbled = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result-part", id: commands(socket)[2].id, index: 0, count: 1, data: "{\"type\":\"res" });
  await assert.rejects(garbled, { code: "vibe64_browser_failed" });
  assert.equal(browserLoan.current().connected, true);
});

test("result parts adding up to more than the size cap fail only their command, which is cancelled; the loan stays", async () => {
  const { browserLoan, relay, socket, loanId } = await paired();
  const pending = relay.send({ loanId, op: "click", params: {} });
  const other = relay.send({ loanId, op: "click", params: {} });
  const [id, otherId] = commands(socket).map((command) => command.id);
  const half = "a".repeat(MAX_RESULT_BYTES / 2 + 1);
  socket.say({ type: "result-part", id, index: 0, count: 3, data: half });
  assert.equal(socket.closed, null);
  socket.say({ type: "result-part", id, index: 1, count: 3, data: half });
  await assert.rejects(pending, (error) => error.code === "vibe64_browser_failed" && error.status === 409
    && /larger than 16 MiB/u.test(error.message));
  assert.deepEqual(socket.last(), { type: "cancel", id });
  assert.equal(socket.closed, null);
  assert.equal(browserLoan.current().connected, true);
  // Its later parts are ignored, and the other command still answers.
  socket.say({ type: "result-part", id, index: 2, count: 3, data: "a" });
  socket.say({ type: "result", id: otherId, ok: true, value: "still lent" });
  assert.equal(await other, "still lent");
});

test("the socket closing ends the loan as disconnected and fails what was waiting", async () => {
  const { browserLoan, relay, socket, loanId } = await paired();
  const pending = relay.send({ loanId, op: "click", params: {} });
  socket.close(1006, "");
  await assert.rejects(pending, { status: 409, code: "vibe64_browser_not_connected" });
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "disconnected");
});

test("the browser's Stop ends the loan as stopped", async () => {
  const { browserLoan, socket } = await paired();
  socket.say({ type: "stop" });
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "stopped");
  assert.deepEqual(socket.sent.at(-1), { type: "end", reason: "stopped" });
  assert.equal(socket.closed.code, 1000);
});

test("the owner's Stop tells the browser, closes it and fails what was waiting", async () => {
  const { browserLoan, relay, socket, timers, loanId } = await paired();
  const pending = relay.send({ loanId, op: "click", params: {} });
  await browserLoan.stop({ ...session, vibe64User: OWNER });
  assert.deepEqual(socket.last(), { type: "end", reason: "stopped" });
  assert.deepEqual(socket.closed, { code: 1000, reason: "The browser loan ended." });
  await assert.rejects(pending, { status: 409 });
  assert.equal(timers.timers.filter((timer) => !timer.cleared && !timer.fired).length, 0);
  relay.sendSiteLists({ allow: [], block: ["bank.example"] });
  assert.equal(socket.sent.filter((message) => message.type === "site-lists").length, 0);
});

test("a browser that stops answering pings loses the loan", async () => {
  const { browserLoan, relay, socket, timers } = await paired();
  relay.sendSiteLists({ allow: [], block: ["bank.example", "*.ads.example"] });
  assert.deepEqual(socket.last(), { type: "site-lists", allow: [], block: ["bank.example", "*.ads.example"] });
  timers.fire(20_000);
  assert.equal(socket.pings, 1);
  // Each pong starts the 45 s again: the deadline set at ready never ends a browser that answers.
  const [deadline] = timers.live(45_000);
  socket.emit("pong");
  assert.equal(deadline.cleared, true, "the pong cleared the deadline set at ready");
  assert.equal(timers.live(45_000).length, 1, "and set one new deadline");
  assert.equal(browserLoan.current().connected, true);
  timers.fire(20_000);
  assert.equal(socket.pings, 2);
  timers.fire(45_000);
  assert.equal(browserLoan.current(), null);
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "disconnected");
  assert.equal(socket.closed.code, 1000);
});

test("a loan lent until stopped says so in ready, with endsAt null, and the lists' asking goes with it", async () => {
  const { browserLoan, relay } = await harness({
    durations: [15, "until-stopped"],
    minutes: "until-stopped",
    siteLists: async () => ({ ...LISTS, askBeforeNewSites: false })
  });
  const socket = connect(relay);
  await settle();
  assert.deepEqual(socket.last(),
    { type: "ready", endsAt: null, project: "shop", workspace: WORKSPACE, siteLists: { ...LISTS, askBeforeNewSites: false } });
  assert.equal(browserLoan.current().connected, true);
  relay.sendSiteLists({ allow: [], block: [], askBeforeNewSites: true });
  assert.deepEqual(socket.last(), { type: "site-lists", allow: [], block: [], askBeforeNewSites: true });
});

test("the loan takes commands only once ready has carried the site lists", async () => {
  let answer;
  const { browserLoan, relay } = await harness({ siteLists: () => new Promise((resolve) => { answer = resolve; }) });
  const socket = connect(relay);
  await settle();
  assert.equal(socket.sent.length, 0);
  assert.equal(browserLoan.current().connected, false);
  await assert.rejects(relay.send({ loanId: browserLoan.current().id, op: "click" }), { status: 409, code: "vibe64_browser_not_connected" });
  answer({ allow: [], block: ["bank.example"] });
  await settle();
  // Lists without the asking setting ask before each new site.
  assert.deepEqual(socket.last(), {
    type: "ready",
    endsAt: "2026-12-03T12:15:00.000Z",
    project: "shop",
    workspace: WORKSPACE,
    siteLists: { allow: [], block: ["bank.example"], askBeforeNewSites: true }
  });
  assert.equal(browserLoan.current().connected, true);
});

test("site lists that cannot be read end the loan instead of pairing without them", async () => {
  const corrupt = new Error("corrupt", { cause: new Error("/state/site-lists.json: Unexpected token") });
  const { browserLoan, warnings, relay } = await harness({ siteLists: async () => { throw corrupt; } });
  const socket = connect(relay);
  await settle();
  assert.equal(socket.sent.some((message) => message.type === "ready"), false);
  assert.deepEqual(socket.closed, { code: 1011, reason: "Your saved site lists can't be read, so the loan ended. Fix them in Settings, Your browser." });
  assert.equal(browserLoan.current(), null);
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "disconnected");
  assert.ok(warnings.some(([fields]) => fields.error === "corrupt" && fields.cause === "/state/site-lists.json: Unexpected token"));
});

test("a browser that goes away while its lists are read gets no ready", async () => {
  let answer;
  const { browserLoan, relay, timers } = await harness({ siteLists: () => new Promise((resolve) => { answer = resolve; }) });
  const socket = connect(relay);
  socket.close(1006, "");
  answer({ ...LISTS });
  await settle();
  assert.equal(socket.sent.length, 0);
  assert.equal(browserLoan.current(), null);
  assert.equal(timers.live(20_000).length, 0);
});

test("a socket is admitted only while a loan waits to pair, and at most four wait for hello", async () => {
  const none = await harness({ lend: false });
  // No loan: it closes at once, without waiting for a hello.
  assert.deepEqual(connect(none.relay, null).closed, { code: 4403, reason: "Not paired." });
  assert.equal(none.timers.live(3_000).length, 0);

  const busy = await harness();
  const waiting = [1, 2, 3, 4].map(() => connect(busy.relay, null));
  assert.equal(waiting.every((socket) => socket.closed === null), true);
  // A fifth takes the place of the oldest silent one, which closes: four still wait at most.
  const fifth = connect(busy.relay, null);
  assert.equal(fifth.closed, null);
  assert.deepEqual(waiting[0].closed, { code: 4408, reason: "No hello." });
  assert.equal([...waiting.slice(1), fifth].every((socket) => socket.closed === null), true);
  assert.equal(busy.timers.live(3_000).length, 4);
  // One that leaves makes room without closing another.
  waiting[1].close(1006, "");
  assert.equal(connect(busy.relay, null).closed, null);
  assert.equal(waiting[2].closed, null);
});

test("four silent sockets cannot keep the owner's browser out: a fifth with the right hello pairs", async () => {
  const { browserLoan, relay } = await harness();
  const silent = [1, 2, 3, 4].map(() => connect(relay, null));
  const owner = connect(relay);
  await settle();
  assert.equal(owner.closed, null);
  assert.equal(owner.last().type, "ready");
  assert.equal(browserLoan.current().connected, true);
  assert.deepEqual(silent[0].closed, { code: 4408, reason: "No hello." });
  // Once paired, the others say hello too late: no loan waits to pair.
  silent[1].say({ type: "hello", code: CODE, version: "1.0.0" });
  assert.deepEqual(silent[1].closed, { code: 4403, reason: "Not paired." });
});

test("a command carries the loan's id: another loan of the same session id, in another project, is refused", async () => {
  const context = await harness();
  const first = context.browserLoan.current().id;
  await context.browserLoan.stop({ ...session, vibe64User: OWNER });
  await context.browserLoan.lend({ projectSlug: "other", sessionId: SESSION, minutes: 15, vibe64User: OWNER });
  const socket = connect(context.relay);
  await settle();
  assert.equal(socket.last().project, "other");
  await assert.rejects(context.relay.send({ loanId: first, op: "click", params: {} }), { status: 403, code: "vibe64_browser_not_lent" });
  assert.equal(commands(socket).length, 0);
  const done = context.relay.send({ loanId: context.browserLoan.current().id, op: "click", params: {} });
  socket.say({ type: "result", id: commands(socket)[0].id, ok: true, value: 1 });
  assert.equal(await done, 1);
});

test("an aborted command leaves the queue, or is cancelled in the browser, and rejects", async () => {
  const { relay, socket, loanId } = await paired();
  const flying = new AbortController();
  const first = relay.send({ loanId, op: "click", params: { n: 1 }, signal: flying.signal });
  const others = [2, 3, 4].map((n) => relay.send({ loanId, op: "click", params: { n } }));
  const queued = new AbortController();
  const fifth = relay.send({ loanId, op: "click", params: { n: 5 }, signal: queued.signal });
  const sixth = relay.send({ loanId, op: "click", params: { n: 6 } });
  assert.equal(commands(socket).length, 4);

  queued.abort();
  await assert.rejects(fifth, { code: "vibe64_browser_cancelled" });
  assert.equal(socket.sent.some((message) => message.type === "cancel"), false, "a queued command was never sent");

  flying.abort();
  await assert.rejects(first, { code: "vibe64_browser_cancelled" });
  const id = commands(socket)[0].id;
  assert.deepEqual(socket.sent.find((message) => message.type === "cancel"), { type: "cancel", id });
  // Its place goes to the next waiting command, never the aborted one.
  assert.equal(commands(socket).length, 5);
  assert.deepEqual(commands(socket)[4].params, { n: 6 });
  // A late answer for the cancelled command is ignored.
  socket.say({ type: "result", id, ok: true, value: "late" });
  for (const [index, pending] of others.entries()) {
    socket.say({ type: "result", id: commands(socket)[index + 1].id, ok: true, value: index });
    assert.equal(await pending, index);
  }
  socket.say({ type: "result", id: commands(socket)[4].id, ok: true, value: 6 });
  assert.equal(await sixth, 6);

  const already = new AbortController();
  already.abort();
  await assert.rejects(relay.send({ loanId, op: "click", params: {}, signal: already.signal }), { code: "vibe64_browser_cancelled" });
  assert.equal(commands(socket).length, 5);
});

test("a command that times out in the browser is cancelled there", async () => {
  const { relay, socket, timers, loanId } = await paired();
  const slow = relay.send({ loanId, op: "click", params: {}, timeoutMs: 5_000 });
  timers.fire(5_000);
  await assert.rejects(slow, { status: 504 });
  assert.deepEqual(socket.last(), { type: "cancel", id: commands(socket)[0].id });
});

test("at most 32 commands wait behind the four in the browser", async () => {
  const { relay, socket, loanId } = await paired();
  const pending = Array.from({ length: 36 }, (_, n) => relay.send({ loanId, op: "click", params: { n } }));
  assert.equal(commands(socket).length, 4);
  await assert.rejects(relay.send({ loanId, op: "click", params: {} }), { status: 429, code: "vibe64_browser_busy" });
  for (const promise of pending) promise.catch(() => {});
});

test("result parts: at most the parts the result cap needs, never empty, and asking extends a command once", async () => {
  const { browserLoan, relay, socket, timers, loanId } = await paired();
  const tooMany = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result-part", id: commands(socket)[0].id, index: 0, count: 24, data: "{" });
  await assert.rejects(tooMany, { code: "vibe64_browser_failed" });

  const empty = relay.send({ loanId, op: "click", params: {} });
  socket.say({ type: "result-part", id: commands(socket)[1].id, index: 0, count: 2, data: "" });
  await assert.rejects(empty, { code: "vibe64_browser_failed" });
  assert.equal(browserLoan.current().connected, true);

  const asked = relay.send({ loanId, op: "click", params: {}, timeoutMs: 5_000 });
  const id = commands(socket)[2].id;
  socket.say({ type: "asking", id });
  const extended = timers.live(120_000);
  assert.equal(extended.length, 1);
  socket.say({ type: "asking", id });
  assert.equal(extended[0].cleared, false, "a second asking does not extend it again");
  assert.equal(timers.live(120_000).length, 1);
  timers.fire(120_000);
  await assert.rejects(asked, { status: 504 });
});

test("site lists saved while the browser pairs are read again before ready, and none is sent before it", async () => {
  const answers = [];
  const { relay } = await harness({ siteLists: () => new Promise((resolve) => { answers.push(resolve); }) });
  const socket = connect(relay);
  await settle();
  relay.sendSiteLists({ allow: [], block: ["new.example"] });
  assert.equal(socket.sent.length, 0);
  answers[0]({ allow: [], block: ["old.example"] });
  await settle();
  assert.equal(answers.length, 2, "the lists are read again");
  assert.equal(socket.sent.length, 0);
  answers[1]({ allow: [], block: ["new.example"] });
  await settle();
  assert.deepEqual(socket.sent.map((message) => message.type), ["ready"]);
  assert.deepEqual(socket.last().siteLists, { allow: [], block: ["new.example"], askBeforeNewSites: true });
});

test("shutting down ends a loan that has not paired yet", async () => {
  const { browserLoan, relay } = await harness();
  const socket = connect(relay, null);
  relay.close();
  assert.equal(browserLoan.current(), null);
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "editor-restart");
  assert.equal(socket.closed.code, 1001);
});
