import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { prepareListenSocket, resolveListenTarget } from "../../server/lib/listenTarget.js";
import { resolveRuntimeEnv } from "../../server/lib/runtimeEnv.js";

test("only the shared temporary fallback socket folder must be checked as this user's own", () => {
  const fallback = resolveListenTarget({ env: { PORT: "", XDG_RUNTIME_DIR: "" } });
  assert.equal(fallback.privateDirectory, path.dirname(fallback.socketPath));
  assert.equal(path.dirname(fallback.privateDirectory), path.resolve(tmpdir()));
  const runtimeDir = resolveListenTarget({ env: { PORT: "", XDG_RUNTIME_DIR: "/run/user/1000" } });
  assert.equal(runtimeDir.privateDirectory, undefined);
  const configured = resolveListenTarget({ env: { PORT: "", XDG_RUNTIME_DIR: "" }, options: { listenSocket: "/srv/vibe64/server.sock" } });
  assert.equal(configured.privateDirectory, undefined);
});

test("the fallback socket folder refuses one another account could write to or a link", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-listen-folder-"));
  t.after(async () => {
    configureVibe64Host(null);
    await rm(root, { force: true, recursive: true });
  });
  const prepare = (directory) => prepareListenSocket(path.join(directory, "server.sock"), { privateDirectory: directory });

  const fresh = path.join(root, "fresh");
  await prepare(fresh);
  assert.equal((await lstat(fresh)).mode & 0o777, 0o700, "a new folder is this user's only");
  await prepare(fresh);

  const open = path.join(root, "open");
  await mkdir(open);
  await chmod(open, 0o777);
  await assert.rejects(prepare(open), { code: "vibe64_listen_socket_directory_unsafe" });

  const groupWritable = path.join(root, "group");
  await mkdir(groupWritable);
  await chmod(groupWritable, 0o770);
  await assert.rejects(prepare(groupWritable), { code: "vibe64_listen_socket_directory_unsafe" });
  // A host whose accounts share files through a group keeps its group folder.
  configureVibe64Host({ sharedGroupAccess: true });
  await prepare(groupWritable);
  configureVibe64Host(null);

  const link = path.join(root, "link");
  await symlink(fresh, link);
  await assert.rejects(prepare(link), { code: "vibe64_listen_socket_directory_unsafe" });
});

test("a socket another server still listens on is refused, and only a stale one is removed", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-listen-socket-"));
  const socketPath = path.join(root, "server.sock");
  // A probe that hangs up at once resets the connection: that is the probe's answer, not this server's failure.
  const running = net.createServer((connection) => connection.on("error", () => {}).end("first"));
  t.after(async () => {
    if (running.listening) await new Promise((resolve) => running.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  running.listen(socketPath);
  await once(running, "listening");

  // A second editor started on the same path while the first still runs must not take the path over.
  await assert.rejects(prepareListenSocket(socketPath), (error) => error.code === "vibe64_listen_socket_in_use" &&
    error.message.includes(socketPath) && /stop it|another/iu.test(error.message));
  assert.ok((await lstat(socketPath)).isSocket(), "the running server keeps its socket");
  const answer = net.connect(socketPath);
  answer.setEncoding("utf8");
  const [said] = await once(answer, "data");
  answer.destroy();
  assert.equal(said, "first", "the running server still answers");
  await new Promise((resolve) => running.close(resolve));

  // A server that died without closing leaves its socket behind: nobody answers it, so it is removed.
  const stale = spawn(process.execPath, ["-e",
    "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", socketPath],
  { stdio: "ignore" });
  await once(stale, "exit");
  assert.ok((await lstat(socketPath)).isSocket(), "the killed server left its socket");
  await prepareListenSocket(socketPath);
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
});

test("a port that is no port is refused by name, never replaced by 3000", (t) => {
  const saved = { namespace: process.env[VIBE64_RUNTIME_NAMESPACE_ENV], port: process.env.PORT };
  process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";
  t.after(() => {
    for (const [name, value] of [[VIBE64_RUNTIME_NAMESPACE_ENV, saved.namespace], ["PORT", saved.port]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const value of ["abc", "99999", "-1", "80.5", "3000x"]) {
    process.env.PORT = value;
    assert.throws(
      () => resolveRuntimeEnv(),
      (error) => error.code === "vibe64_invalid_port" && error.message.includes(`"${value}"`) && /PORT/u.test(error.message) && /65535/u.test(error.message),
      `PORT=${value}`
    );
    assert.throws(
      () => resolveListenTarget({ env: { PORT: "", HOST: "127.0.0.1" }, options: { port: value } }),
      (error) => error.code === "vibe64_invalid_port" && error.message.includes(`"${value}"`) && /65535/u.test(error.message),
      `port option ${value}`
    );
  }
  process.env.PORT = "0";
  assert.equal(resolveRuntimeEnv().PORT, "0");
  process.env.PORT = "4040";
  assert.equal(resolveRuntimeEnv().PORT, "4040");
  assert.equal(resolveListenTarget({ env: { PORT: "", HOST: "127.0.0.1" }, options: { port: "4041" } }).port, 4041);
  assert.equal(resolveListenTarget({ env: { PORT: "", HOST: "127.0.0.1" }, options: { port: 0 } }).port, 0);
});
