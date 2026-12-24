import assert from "node:assert/strict";
import test from "node:test";

import { registerApkDownloadRoutes } from "../../packages/vibe64-publishing/src/server/apkDownloadRoutes.js";
import { publishingError } from "../../packages/vibe64-publishing/src/server/publishingError.js";

// 23 Dec 2026: the APK download answered every failure 404 with the error's own words, a server fault too (a read the
// disk refused, naming a file of the project's release history), as though the release simply had no APK.
test("the APK download answers a refusal with its own status and words, and leaves any other failure to the server's 500", async () => {
  const registered = [];
  let failure = null;
  registerApkDownloadRoutes({ serviceRoute(method, url, options, handler) { registered.push({ method, url, handler }); } },
    { publishing: { async signedApkDownload() { throw failure; } } });
  assert.deepEqual(registered.map(route => [route.method, route.url]), [["GET", "/publishing/releases/:releaseId/targets/:targetId/apk"]]);
  const [{ handler }] = registered;
  // A Fastify reply: its status, and every body sent to it.
  const reply = () => ({ statusCode: 200, headers: {}, sent: [],
    code(status) { this.statusCode = status; return this; }, header(name, value) { this.headers[name] = value; return this; },
    send(body) { this.sent.push(body); return this; } });
  const request = { params: { releaseId: "release-1", targetId: "phone" } };

  failure = publishingError("That release has no signed phone app to download.", "vibe64_publishing_download_missing");
  const refused = reply();
  assert.equal(await handler(request, refused), undefined, "answered here, so the route wrapper sends nothing more");
  assert.equal(refused.statusCode, 404);
  assert.deepEqual(refused.sent, [{ ok: false, code: "vibe64_publishing_download_missing",
    error: "That release has no signed phone app to download." }]);

  // The server's own fault never reaches the browser as the person's 404 with its path.
  failure = Object.assign(new Error("EACCES: permission denied, open '/srv/editor/private/shop/publishing/releases/release-1.json'"),
    { code: "EACCES" });
  const failed = reply();
  await assert.rejects(handler(request, failed), error => error === failure);
  assert.deepEqual(failed.sent, [], "nothing of the failure was answered here");
  assert.equal(failed.statusCode, 200, "no status was set for it");
});
