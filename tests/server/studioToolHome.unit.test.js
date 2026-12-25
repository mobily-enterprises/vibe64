import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";

import {
  __testables,
  studioUserStartupScript
} from "../../packages/studio-terminal-core/src/server/studioToolHome.js";
import {
  NPM_CONFIG_PREFIX_ENV,
  PLAYWRIGHT_BROWSERS_PATH_ENV,
  VIBE64_SHARED_CACHE_ROOT_ENV
} from "../../packages/vibe64-execution/src/server/index.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";

const { STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV, studioMysqlClientConfigSetupLines, studioToolHomeSetupLines } = __testables;

const execFileAsync = promisify(execFile);
after(() => configureVibe64Host(null));

test("studio tool home startup asks only for HOME with the person's own tools", () => {
  configureVibe64Host(null);
  const script = studioToolHomeSetupLines().join("\n");

  assert.match(script, /HOME is required/u);
  assert.doesNotMatch(script, /NPM_CONFIG_PREFIX|VIBE64_SHARED_CACHE_ROOT|PLAYWRIGHT_BROWSERS_PATH/u);
});

test("studio tool home startup validates gateway-provided tool env", (t) => {
  configureVibe64Host({ runtimePackRoot: "/srv/runtime-packs" });
  t.after(() => configureVibe64Host(null));
  const script = studioToolHomeSetupLines().join("\n");

  assert.match(script, /HOME is required/u);
  assert.match(script, new RegExp(`${NPM_CONFIG_PREFIX_ENV} is required`, "u"));
  assert.match(script, new RegExp(`${VIBE64_SHARED_CACHE_ROOT_ENV} is required`, "u"));
  assert.match(script, new RegExp(`${PLAYWRIGHT_BROWSERS_PATH_ENV} is required`, "u"));
  assert.doesNotMatch(script, /export HOME=/u);
  assert.doesNotMatch(script, /export PATH=/u);
  assert.doesNotMatch(script, /export VIBE64_SHARED_CACHE_ROOT=/u);
  assert.doesNotMatch(script, /export PLAYWRIGHT_BROWSERS_PATH=/u);
});

// Some mkdir builds name no folder when they fail (uutils coreutils: "mkdir: Permission denied"): the startup names it,
// the variable that gave it and who the command runs as, and stops.
test("studio tool home startup names the folder it could not make and whose command it is", async (t) => {
  configureVibe64Host({ runtimePackRoot: "/srv/runtime-packs" });
  t.after(() => configureVibe64Host(null));
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-tool-home-made-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = path.join(root, "a-file");
  await writeFile(blocked, "");
  const run = (home) => execFileAsync("bash", ["-c", `${studioToolHomeSetupLines().join("\n")}\necho made`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, [NPM_CONFIG_PREFIX_ENV]: path.join(root, "npm"),
      [VIBE64_SHARED_CACHE_ROOT_ENV]: "/srv/cache", [PLAYWRIGHT_BROWSERS_PATH_ENV]: "/srv/browsers" }
  });
  assert.equal((await run(path.join(root, "home"))).stdout, "made\n");
  await assert.rejects(run(path.join(blocked, "home")), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.ok(error.stderr.includes(`Vibe64 could not make ${blocked}/home, this command's HOME, as ${os.userInfo().username} ` +
      `(uid ${process.getuid()}, HOME=${blocked}/home).`), error.stderr);
    return true;
  });
});

test("studio mysql client config falls back to the runtime dir before global temp", () => {
  const script = studioMysqlClientConfigSetupLines().join("\n");

  assert.match(script, new RegExp(`\\$\\{${STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV}:-\\}`, "u"));
  assert.match(script, /export MYSQL_HOME="\$XDG_RUNTIME_DIR\/vibe64\/mysql-client"/u);
  assert.match(script, /MYSQL_HOME="\$\{TMPDIR:-\/tmp\}\/vibe64-mysql-client-\$\(id -u\)"/u);
  assert.doesNotMatch(script, /export MYSQL_HOME=\/tmp\/vibe64-mysql-client/u);
});

test("database command startup reaches the requested command with workspace TMPDIR", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-database-command-tmp-"));
  const workspaceTempDir = path.join(root, "workspace-tmp");
  const home = path.join(root, "home");
  const mysqlHome = path.join(workspaceTempDir, `vibe64-mysql-client-${process.getuid()}`);
  try {
    await mkdir(workspaceTempDir, {
      mode: 0o2770
    });
    const script = studioUserStartupScript([
      "bash",
      "-lc",
      "printf 'install-started\\n'"
    ]);
    const result = await execFileAsync("bash", ["-lc", script], {
      encoding: "utf8",
      env: {
        DB_HOST: "127.0.0.1",
        DB_NAME: "app_test",
        DB_PASSWORD: "test-password",
        DB_PORT: "3306",
        DB_USER: "app_test",
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: workspaceTempDir
      }
    });

    assert.equal(result.stdout, "install-started\n");
    assert.match(await readFile(path.join(mysqlHome, "my.cnf"), "utf8"), /database=app_test/u);
    assert.equal((await stat(mysqlHome)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(mysqlHome, "my.cnf"))).mode & 0o777, 0o600);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// Security pass 053-3: the shared temporary folder's name is one anyone can guess. Another account that made it first,
// as a link to a folder of its choosing, got that folder chmod 700 and the database password written into it (and, as
// root, the whole tree it named chowned to the host user).
test("database command startup never writes the database settings where another account chose", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-database-command-planted-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspaceTempDir = path.join(root, "workspace-tmp");
  const chosen = path.join(root, "chosen");
  await mkdir(workspaceTempDir, { mode: 0o1777 });
  await mkdir(chosen);
  const chosenMode = (await stat(chosen)).mode;
  const guessed = path.join(workspaceTempDir, `vibe64-mysql-client-${process.getuid()}`);
  await symlink(chosen, guessed);
  const env = { DB_HOST: "127.0.0.1", DB_PASSWORD: "test-password", DB_USER: "app_test", HOME: path.join(root, "home"),
    PATH: process.env.PATH, TMPDIR: workspaceTempDir };
  const run = (extra = {}) => execFileAsync("bash", ["-lc", studioUserStartupScript(["bash", "-lc", "printf '%s\\n' \"$MYSQL_HOME\""])],
    { encoding: "utf8", env: { ...env, ...extra } });

  const { stdout } = await run();
  const used = stdout.trim();
  assert.notEqual(used, guessed);
  assert.match(path.basename(used), /^vibe64-mysql-client-[A-Za-z0-9]{8}$/u);
  assert.match(await readFile(path.join(used, "my.cnf"), "utf8"), /password=test-password/u);
  assert.equal((await stat(used)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(chosen), []);
  assert.equal((await stat(chosen)).mode, chosenMode);
  assert.ok((await lstat(guessed)).isSymbolicLink());

  // A configured folder that is a link stops the command, saying why, and writes nothing.
  await assert.rejects(run({ [STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV]: guessed }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /Vibe64 will not write the database settings in .*: it is a link or another account's folder\./u);
    return true;
  });
  assert.deepEqual(await readdir(chosen), []);
});
