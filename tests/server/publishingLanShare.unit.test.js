// Stopping the phone share ends a download in progress at once instead of
// waiting for the phone to finish it. Neither a phone that goes away nor an
// APK removed while shared ends the editor that shares it.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { connect as netConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createLanShare } from "../../packages/vibe64-publishing/src/server/lanShare.js";

const SHARE_PROCESS = fileURLToPath(new URL("../fixtures/lanShareProcess.js", import.meta.url));
const WAIT_MS = 20_000;
const quietLogger = { warn() {} };

test("stopping the share ends an open download at once", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(32 * 1024 * 1024, 1));
  const share = createLanShare({ host: "127.0.0.1", addresses: () => ["127.0.0.1"], logger: quietLogger });
  const started = await share.start({ key: "r-1/app", file, fileName: "app.apk" });
  t.after(() => share.stop());

  // A slow phone: it reads the first bytes, then stops reading.
  const response = await new Promise((resolve, reject) => http.get(started.url, resolve).on("error", reject));
  assert.equal(response.statusCode, 200);
  await new Promise((resolve) => response.once("data", resolve));
  response.pause();

  const before = Date.now();
  const stopped = await Promise.race([share.stop(), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000).unref())]);
  assert.deepEqual(stopped, { sharing: false }, "stop does not wait for the download");
  assert.ok(Date.now() - before < 2000);
  response.on("error", () => {});
  const ended = new Promise((resolve) => response.once("close", resolve));
  response.resume();
  await ended;
  assert.equal(response.complete, false, "the phone's download was cut off");
  assert.deepEqual(share.status(), { sharing: false });
});

// Two shares started together while one was shared: the first stopped the old share and waited for it to close, the
// second found nothing shared and listened, then the first listened and replaced it. The second's server was never
// closed and kept serving the APK on the local network after the share stopped.
test("two shares started together leave one, and stopping it closes every address", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-twice-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(1024, 1));
  const share = createLanShare({ host: "127.0.0.1", addresses: () => ["127.0.0.1"], logger: quietLogger });
  t.after(() => share.stop());

  const earlier = await share.start({ key: "r-0/app", file, fileName: "app.apk" });
  // Closing a share takes a moment (a phone mid-download): each close finishes some turns of the event loop later.
  const close = http.Server.prototype.close;
  http.Server.prototype.close = function closeLater(callback) {
    return close.call(this, (...args) => {
      let turns = 20;
      const later = () => {
        turns -= 1;
        if (turns > 0) setImmediate(later);
        else callback?.(...args);
      };
      later();
    });
  };
  let started;
  try {
    started = await Promise.all([
      share.start({ key: "r-1/app", file, fileName: "app.apk" }),
      share.start({ key: "r-2/app", file, fileName: "app.apk" })
    ]);
  } finally {
    http.Server.prototype.close = close;
  }
  const urls = [earlier, ...started].map(({ url }) => url);
  const shared = share.status().url;
  assert.ok(started.some(({ url }) => url === shared), "one of the new shares is the one shared");
  for (const url of urls) {
    assert.equal((await phoneGet(url)).statusCode, url === shared ? 200 : 0, `${url} ${url === shared ? "is" : "is not"} shared`);
  }

  await share.stop();
  for (const url of urls) {
    const after = await phoneGet(url);
    assert.equal(after.error?.code, "ECONNREFUSED", `${url} still answers after the share stopped`);
  }
});

// A dialog closed and reopened sends its stop after the newer start; a stop that named no share ended the newer one,
// whose QR the dialog was showing. A stop that names a share ends only that share.
test("a stop that names an earlier share leaves the newer share shared", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-named-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(1024, 1));
  const share = createLanShare({ host: "127.0.0.1", addresses: () => ["127.0.0.1"], logger: quietLogger });
  t.after(() => share.stop());

  const earlier = await share.start({ key: "r-1/app", file, fileName: "app.apk" });
  const newer = await share.start({ key: "r-1/app", file, fileName: "app.apk" });
  assert.ok(earlier.id && newer.id && earlier.id !== newer.id, "each share has its own identity");
  assert.equal((await share.stop({ id: earlier.id })).url, newer.url, "the stop answers the share still shared");
  assert.equal(share.status().url, newer.url);
  assert.equal((await phoneGet(newer.url)).statusCode, 200);

  assert.deepEqual(await share.stop({ id: newer.id }), { sharing: false });
  assert.equal((await phoneGet(newer.url)).error?.code, "ECONNREFUSED");
});

test("an APK removed while shared is refused to the phone, and the editor keeps running", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-gone-"));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(1024, 1));
  const share = await startShareProcess(t, base, file);

  await rm(file);
  const answer = await phoneGet(share.url);
  assert.equal(answer.statusCode, 410);
  assert.match(answer.body, /no longer on the computer that shared it/u);
  // The process answers after the refusal, with its warning, and then stops cleanly: it never crashed on the missing file.
  const { warnings } = await share.ask("state");
  share.assertRunning();
  assert.deepEqual(warnings.map((warning) => [warning.event, warning.code]), [["vibe64.publishing.shared_apk_unreadable", "ENOENT"]]);
  assert.deepEqual(await share.stop(), { code: 0, signal: null });
});

test("a phone that resets mid-download leaves the editor running and the APK closed", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-reset-"));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(32 * 1024 * 1024, 1));
  const share = await startShareProcess(t, base, file);

  // The phone reads the first bytes, then its connection resets.
  const url = new URL(share.url);
  const phone = netConnect({ host: url.hostname, port: Number(url.port) });
  phone.on("error", () => {});
  await once(phone, "connect");
  phone.write(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`);
  await once(phone, "data");
  phone.resetAndDestroy();

  await waitFor(async () => {
    share.assertRunning();
    return (await share.ask("state")).openFiles === 0;
  }, "the share closed the APK");
  assert.deepEqual(await share.stop(), { code: 0, signal: null });
});

/** The share in a child process, removed with its folder when the test ends. */
async function startShareProcess(t, base, file) {
  const child = fork(SHARE_PROCESS, [file], { execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.resume();
  let exit = null;
  const exited = once(child, "exit").then(([code, signal]) => {
    exit = { code, signal };
    return exit;
  });
  t.after(async () => {
    if (!exit) child.kill("SIGKILL");
    await exited;
    await rm(base, { force: true, recursive: true });
  });
  const report = () => `exit ${JSON.stringify(exit)}\nstderr:\n${stderr}`;
  const messages = [];
  child.on("message", (message) => messages.push(message));
  async function next(type) {
    let message = null;
    await waitFor(() => {
      assert.equal(exit, null, `the share's process ended while the test waited for "${type}":\n${report()}`);
      const index = messages.findIndex((candidate) => candidate.type === type);
      if (index >= 0) [message] = messages.splice(index, 1);
      return Boolean(message);
    }, `the share's process sent "${type}"`);
    return message;
  }
  const { url } = await next("ready");
  return {
    url,
    async ask(message) {
      child.send(message);
      return next(message);
    },
    assertRunning() {
      assert.equal(exit, null, `the share's process ended:\n${report()}`);
    },
    async stop() {
      child.send("stop");
      // The wait ends once the process has, or it would hold the file's process WAIT_MS after its last test.
      const stopped = new AbortController();
      return Promise.race([
        exited,
        delay(WAIT_MS, undefined, { signal: stopped.signal }).then(() => assert.fail(`the share's process did not stop:\n${report()}`))
      ]).finally(() => stopped.abort());
    }
  };
}

/** A phone's download: its status and body, or how it failed. */
function phoneGet(url) {
  return new Promise((resolve) => {
    http.get(url, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("error", (error) => resolve({ statusCode: response.statusCode, body, error }));
      response.on("end", () => resolve({ statusCode: response.statusCode, body }));
    }).on("error", (error) => resolve({ statusCode: 0, body: "", error }));
  });
}

async function waitFor(check, description) {
  const deadline = Date.now() + WAIT_MS;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${description}`);
    await delay(25);
  }
}

// With no addresses given, the share points a phone at an address of this computer's own network interfaces: not a
// loopback, a container or virtual bridge, a VPN tunnel or an IPv6 address, and a home network (192.168.*) first.
const entry = (address, { family = "IPv4", internal = false } = {}) => ({ address, family, internal });
const VIRTUAL_AND_LOOPBACK = {
  lo: [entry("127.0.0.1", { internal: true })],
  docker0: [entry("172.17.0.1")],
  "br-1a2b3c": [entry("172.18.0.1")],
  veth9f8e: [entry("172.19.0.2")],
  virbr0: [entry("192.168.122.1")],
  incusbr0: [entry("10.10.10.1")],
  lxdbr0: [entry("10.20.20.1")],
  tun0: [entry("10.8.0.2")],
  tap0: [entry("10.9.0.2")],
  eth9: [entry("fe80::1", { family: "IPv6" })]
};

async function sharedUrlWithInterfaces(t, interfaces) {
  const base = await mkdtemp(path.join(os.tmpdir(), "vibe64-lan-share-interfaces-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(base, "app.apk");
  await writeFile(file, Buffer.alloc(1024, 1));
  t.mock.method(os, "networkInterfaces", () => interfaces);
  const share = createLanShare({ host: "127.0.0.1", logger: quietLogger });
  t.after(() => share.stop());
  return share.start({ key: "r-1/app", file, fileName: "app.apk" });
}

test("the share's address is a real network address, a home network's first, never a virtual or loopback one", async (t) => {
  const mixed = await sharedUrlWithInterfaces(t, {
    ...VIRTUAL_AND_LOOPBACK,
    eth0: [entry("10.0.0.5")],
    wlan0: [entry("fe80::2", { family: "IPv6" }), entry("192.168.1.20")]
  });
  assert.match(mixed.url, /^http:\/\/192\.168\.1\.20:\d+\//u, "the home network's address comes first");

  const office = await sharedUrlWithInterfaces(t, { ...VIRTUAL_AND_LOOPBACK, eth0: [entry("10.0.0.5")] });
  assert.match(office.url, /^http:\/\/10\.0\.0\.5:\d+\//u, "no virtual interface's address is offered");
});

test("a computer on no network a phone can reach refuses to share, and shares nothing", async (t) => {
  await assert.rejects(
    sharedUrlWithInterfaces(t, VIRTUAL_AND_LOOPBACK),
    (error) => error.code === "vibe64_publishing_no_network" && /not on a network a phone can reach/u.test(error.message)
  );
});
