import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { createBrowserSiteLists } from "@local/vibe64-browser-loan/server/site-lists";
import { answer, FakeWebSocket, flush, requestPairing, setup } from "../fixtures/browserExtensionFakes.js";
import { ownerLenderPolicy } from "../fixtures/browserLenderPolicy.js";

const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

// What the popup says after the workspace closes the socket before the loan is ready.
async function popupAfterClose(code, reason) {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  socket.serverClose(code, reason);
  await flush();
  const status = await context.extension.status();
  return [status.error?.code, status.error?.message];
}

test("a refused code and a hello that came too late are said in words, not as a closed connection", async () => {
  const [spentCode, spentMessage] = await popupAfterClose(4403, "Not paired.");
  assert.equal(spentCode, "not-accepted");
  assert.match(spentMessage, /works once.*lend again/isu);
  const [lateCode, lateMessage] = await popupAfterClose(4408, "No hello.");
  assert.equal(lateCode, "no-hello");
  assert.match(lateMessage, /in time.*lend again/isu);
});

test("a workspace that could not read the site lists says so in the popup, with what to do", async () => {
  const reason = "Your saved site lists can't be read, so the loan ended. Fix them in Settings, Your browser.";
  assert.deepEqual(await popupAfterClose(1011, reason), ["closed", reason]);
  assert.deepEqual(await popupAfterClose(1006, ""), ["closed", "The workspace closed the connection."]);
});

test("an unreadable site lists file is refused in words, its path and parse error only in the cause, for the logs", async () => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-site-lists-quality-"));
  roots.push(systemRoot);
  const siteLists = createBrowserSiteLists({ systemRoot, lenderPolicy: ownerLenderPolicy(), onChange() {} });
  const file = path.join(systemRoot, "editor-private", "browser-loan", "site-lists.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "{not json");
  const error = await siteLists.read({ vibe64User: OWNER }).catch((caught) => caught);
  assert.equal(error.status, 500);
  assert.equal(error.code, "vibe64_browser_site_lists_unreadable");
  assert.equal(error.message, "Your saved site lists can't be read. Start again with empty lists to replace them.");
  // JSKIT answers a request with an AppError's details and logs only its message and cause.
  assert.equal(JSON.stringify(error.details ?? {}).includes(file), false);
  assert.ok(error.cause instanceof Error);
  assert.equal(error.cause.message.startsWith(`${file}: `), true);
  assert.match(error.cause.message, /JSON/u);
});
