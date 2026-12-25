import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listenOptions, startFailureMessage } from "../../examples/hello-node/server.js";

const serverFile = fileURLToPath(new URL("../../examples/hello-node/server.js", import.meta.url));

test("the example reads its host and port, and says what to change for a port or option it cannot use", () => {
  assert.deepEqual(listenOptions([]), { host: "127.0.0.1", port: 3000 });
  assert.deepEqual(listenOptions(["--host", "0.0.0.0", "--port", "4100"]), { host: "0.0.0.0", port: 4100 });
  assert.deepEqual(listenOptions(["--port", "0"]), { host: "127.0.0.1", port: 0 });
  for (const port of ["abc", "99999", "", "3.5"]) {
    assert.throws(() => listenOptions(["--port", port]), /is not a port\. Pass a whole number from 0 to 65535 with --port\. Usage: node server\.js/u, port);
  }
  assert.throws(() => listenOptions(["--colour", "red"]), /^Error: Unknown option '--colour'\. Usage: node server\.js/u);
});

test("a server that cannot listen names the port or address to change", () => {
  const where = { host: "127.0.0.1", port: 3000 };
  assert.match(startFailureMessage({ code: "EADDRINUSE" }, where), /^Port 3000 is already in use\..*--port\.$/u);
  assert.match(startFailureMessage({ code: "EACCES" }, where), /may not listen on port 3000.*--port\.$/u);
  assert.match(startFailureMessage({ code: "EADDRNOTAVAIL" }, { host: "10.9.9.9", port: 1 }), /^10\.9\.9\.9 is not an address of this computer.*--host\.$/u);
  assert.equal(startFailureMessage(new Error("boom"), where), "Hello Node could not start: boom");
});

test("started on a busy port or with a bad port, the example prints one line on stderr and exits non-zero, without a stack", async (t) => {
  const holder = createServer();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => holder.close(resolve)));
  const busyPort = holder.address().port;

  const busy = spawnSync(process.execPath, [serverFile, "--port", String(busyPort)], { encoding: "utf8", timeout: 8000 });
  assert.equal(busy.status, 1);
  assert.equal(busy.stderr.trim(), `Port ${busyPort} is already in use. Stop what is using it, or pass another port with --port.`);

  const bad = spawnSync(process.execPath, [serverFile, "--port", "abc"], { encoding: "utf8", timeout: 8000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^"abc" is not a port\./u);
  assert.doesNotMatch(bad.stderr, /\n\s+at /u);
});
