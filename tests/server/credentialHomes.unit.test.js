import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  GITHUB_ACCOUNT_MODE_USER,
  codexCredentialContext,
  githubCredentialContext,
  resolveGithubHomeForStoredActor
} from "../../packages/vibe64-execution/src/server/credentialHomes.js";
import { normalizeInteger } from "../../packages/vibe64-execution/src/server/normalize.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import {
  PLAYWRIGHT_BROWSERS_PATH_ENV,
  VIBE64_PLAYWRIGHT_VERSION_ENV,
  VIBE64_SHARED_CACHE_ROOT_ENV
} from "../../packages/vibe64-execution/src/server/env/sharedToolEnv.js";
import {
  runtimePackBinPaths
} from "../../packages/vibe64-execution/src/server/runtime/runtimePacks.js";
import {
  codexRuntimeContext,
  codexRuntimeContextRequiringSystemRoot
} from "../../packages/studio-terminal-core/src/server/codexRuntimeContext.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";

after(() => configureVibe64Host(null));

function usePackHost(t, runtimePackRoot, sharedCacheRoot = path.join(runtimePackRoot, "cache")) {
  configureVibe64Host({ runtimePackRoot, sharedCacheRoot });
  t.after(() => configureVibe64Host(null));
  return { runtimePackRoot, sharedCacheRoot };
}

test("Codex credential context uses the daemon runner real home", () => {
  assert.deepEqual(codexCredentialContext({
    home: "/home/owner",
    gid: 1000,
    uid: 1000,
    username: "owner"
  }), {
    gid: 1000,
    home: "/home/owner",
    ok: true,
    scope: "app",
    toolHomeSource: "/home/owner",
    uid: 1000,
    username: "owner",
    userKey: "owner"
  });
});

test("Codex runtime context keeps home, provider env, tool home, and system root together", (t) => {
  const host = usePackHost(t, "/srv/runtime-packs");
  const browsers = "/srv/runtime-packs/playwright/browsers";
  const context = codexRuntimeContext({
    env: {
      PATH: "/usr/bin",
      VIBE64_SYSTEM_ROOT: "/srv/state/system"
    },
    home: "/home/owner",
    gid: 1000,
    providerOptions: {
      env: {
        VIBE64_CODEX_ATTACHMENTS_ROOT: "/srv/run/codex"
      }
    },
    terminalEnv: {
      DB_CLIENT: "mysql2",
      DB_HOST: "127.0.0.1",
      DB_NAME: "tenant_app",
      DB_PASSWORD: "workspace-password",
      DB_PORT: "3307",
      DB_USER: "vibe64_dev_app"
    },
    uid: 1000,
    username: "owner"
  });

  assert.equal(context.ok, true);
  assert.equal(context.home, "/home/owner");
  assert.equal(context.toolHomeSource, "/home/owner");
  assert.equal(context.systemRoot, "/srv/state/system");
  assert.equal(context.env.HOME, "/home/owner");
  assert.equal(context.env.XDG_CONFIG_HOME, "/home/owner/.config");
  assert.equal(context.env.VIBE64_CODEX_ATTACHMENTS_ROOT, "/srv/run/codex");
  assert.equal(context.env[VIBE64_SHARED_CACHE_ROOT_ENV], host.sharedCacheRoot);
  assert.equal(context.env[PLAYWRIGHT_BROWSERS_PATH_ENV], browsers);
  assert.equal(context.terminalEnv.DB_HOST, "127.0.0.1");
  assert.equal(context.terminalProcessEnv.DB_NAME, "tenant_app");
  assert.equal(context.terminalProcessEnv.DB_PASSWORD, "workspace-password");
  assert.equal(context.terminalProcessEnv.DB_PORT, "3307");
  assert.equal(context.terminalProcessEnv.DB_USER, "vibe64_dev_app");
  assert.equal(context.terminalEnv.MYSQL_HOST, undefined);
  assert.equal(context.terminalEnv.MYSQL_DATABASE, undefined);
  assert.equal(context.terminalEnv.MYSQL_PWD, undefined);
  assert.equal(context.terminalProcessEnv.MYSQL_TCP_PORT, undefined);
  assert.equal(context.terminalProcessEnv.VIBE64_MYSQL_USER, undefined);
  assert.equal(context.terminalProcessEnv.HOME, "/home/owner");
  assert.equal(context.terminalProcessEnv[VIBE64_SHARED_CACHE_ROOT_ENV], host.sharedCacheRoot);
  assert.equal(context.terminalProcessEnv[PLAYWRIGHT_BROWSERS_PATH_ENV], browsers);
  assert.ok(context.runtimes.includes("mariadb"));
  assert.ok(context.providerOptions.runtimes.includes("mariadb"));
  assert.ok(context.terminalProcessEnv.PATH.split(":").includes(runtimePackBinPaths("mariadb")[0]));
  assert.equal(context.providerOptions.env.HOME, "/home/owner");
  assert.equal(context.providerOptions.env[VIBE64_SHARED_CACHE_ROOT_ENV], host.sharedCacheRoot);
  assert.equal(context.providerOptions.env[PLAYWRIGHT_BROWSERS_PATH_ENV], browsers);
  assert.equal(context.providerOptions.systemRoot, "/srv/state/system");
  assert.equal(context.providerOptions.toolHomeSource, "/home/owner");
});

test("Codex and its threads never get the server's own NODE_ENV, and the project's own NODE_ENV still applies", (t) => {
  usePackHost(t, "/srv/runtime-packs");
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  });
  const context = (terminalEnv) => codexRuntimeContext({
    env: { NODE_ENV: "production", PATH: "/usr/bin" },
    home: "/home/owner",
    gid: 1000,
    providerOptions: { env: { NODE_ENV: "production" } },
    terminalEnv,
    uid: 1000,
    username: "owner"
  });

  const unset = context({});
  assert.equal(unset.ok, true);
  assert.equal(Object.hasOwn(unset.env, "NODE_ENV"), false, "the Codex app-server");
  assert.equal(Object.hasOwn(unset.providerOptions.env, "NODE_ENV"), false);
  assert.equal(Object.hasOwn(unset.terminalProcessEnv, "NODE_ENV"), false, "its threads' commands");
  // The project's Env reaches the threads' commands, never the app-server.
  const project = context({ NODE_ENV: "development" });
  assert.equal(Object.hasOwn(project.env, "NODE_ENV"), false);
  assert.equal(project.terminalProcessEnv.NODE_ENV, "development");
});

test("Codex runtime context derives Playwright browsers path from the runtime-pack root", (t) => {
  usePackHost(t, "/srv/vibe64-runtimes", "/srv/vibe64-cache");
  const context = codexRuntimeContext({
    env: {
      PLAYWRIGHT_BROWSERS_PATH: "/tmp/wrong"
    },
    home: "/home/owner",
    terminalEnv: {
      PLAYWRIGHT_BROWSERS_PATH: "/tmp/also-wrong"
    },
    username: "owner"
  });

  assert.equal(context.ok, true);
  assert.equal(context.env[PLAYWRIGHT_BROWSERS_PATH_ENV], "/srv/vibe64-runtimes/playwright/browsers");
  assert.equal(context.terminalProcessEnv[PLAYWRIGHT_BROWSERS_PATH_ENV], "/srv/vibe64-runtimes/playwright/browsers");
});

test("Codex runtime context exposes the active managed Playwright version and rejects project overrides", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-playwright-"));
  usePackHost(t, runtimeRoot);
  try {
    await mkdir(path.join(runtimeRoot, "playwright"), {
      recursive: true
    });
    await writeFile(
      path.join(runtimeRoot, "playwright/runtime.env"),
      "playwright_version=1.50.1\nchromium_revision=1155\n",
      "utf8"
    );
    const context = codexRuntimeContext({
      env: {},
      home: "/home/owner",
      terminalEnv: {
        VIBE64_PLAYWRIGHT_VERSION: "9.9.9"
      },
      username: "owner"
    });

    assert.equal(context.ok, true);
    assert.equal(context.terminalEnv[VIBE64_PLAYWRIGHT_VERSION_ENV], undefined);
    assert.equal(context.env[VIBE64_PLAYWRIGHT_VERSION_ENV], "1.50.1");
    assert.equal(context.providerOptions.env[VIBE64_PLAYWRIGHT_VERSION_ENV], "1.50.1");
    assert.equal(context.terminalProcessEnv[VIBE64_PLAYWRIGHT_VERSION_ENV], "1.50.1");
  } finally {
    await rm(runtimeRoot, {
      force: true,
      recursive: true
    });
  }
});

test("Codex runtime context rejects missing required system root", () => {
  const context = codexRuntimeContextRequiringSystemRoot({
    env: {},
    home: "/home/owner"
  });

  assert.equal(context.ok, false);
  assert.equal(context.code, "vibe64_codex_system_root_required");
});

test("GitHub credential context requires OS username and real home, not email mapping", () => {
  const emailOnly = githubCredentialContext({
    vibe64User: {
      email: "ada@example.com"
    }
  }, {
    accountMode: GITHUB_ACCOUNT_MODE_USER
  });

  assert.equal(emailOnly.ok, false);
  assert.equal(emailOnly.code, "vibe64_os_user_required");

  const osUser = githubCredentialContext({
    vibe64User: {
      home: "/home/ada",
      gid: 1001,
      uid: 1001,
      username: "ada"
    }
  }, {
    accountMode: GITHUB_ACCOUNT_MODE_USER
  });

  assert.equal(osUser.ok, true);
  assert.equal(osUser.gid, 1001);
  assert.equal(osUser.toolHomeSource, "/home/ada");
  assert.equal(osUser.uid, 1001);
  assert.equal(osUser.userKey, "ada");
});

test("GitHub work with no signed-in person, or with a person whose account Vibe64 cannot read, says which", async () => {
  const userMode = { accountMode: GITHUB_ACCOUNT_MODE_USER };
  const nobody = githubCredentialContext({}, userMode);
  assert.equal(nobody.ok, false);
  assert.equal(nobody.code, "vibe64_os_user_required");
  assert.equal(nobody.error, "No signed-in person with an account on this machine started this GitHub work, so there is " +
    "no GitHub sign-in to use for it.");
  assert.deepEqual(nobody.errors, [{ code: nobody.code, message: nobody.error }]);

  const noHome = githubCredentialContext({ vibe64User: { username: "ada" } }, userMode);
  assert.equal(noHome.ok, false);
  assert.equal(noHome.code, "vibe64_credential_home_required");
  assert.equal(noHome.error, "Vibe64 could not find ada's account on this machine, so it cannot use ada's GitHub sign-in. " +
    "Try again in a moment; if it keeps happening, the workspace owner can check ada's account.");

  // Ids that are not numbers, or none at all: an absent id read as 0, root's, and the work went on as root's ids.
  const noIds = githubCredentialContext({
    vibe64User: { gid: "unknown", home: "/home/ada", uid: "unknown", username: "ada" }
  }, userMode);
  assert.equal(noIds.ok, false);
  assert.equal(noIds.code, "vibe64_os_user_identity_required");
  assert.equal(noIds.error, "Vibe64 could not read the user and group of ada's account on this machine, so it cannot use " +
    "ada's GitHub sign-in. Try again in a moment; if it keeps happening, the workspace owner can check ada's account.");
  for (const ids of [{}, { gid: null, uid: null }, { gid: "", uid: "" }, { gid: 1001 }, { uid: 1001 }]) {
    const absent = githubCredentialContext({ vibe64User: { home: "/home/ada", username: "ada", ...ids } }, userMode);
    assert.equal(absent.code, "vibe64_os_user_identity_required", JSON.stringify(ids));
    const stored = await resolveGithubHomeForStoredActor({
      accountMode: GITHUB_ACCOUNT_MODE_USER,
      env: {},
      osUserResolver: async (username) => ({ home: "/home/ada", username, ...ids }),
      ownerUserKey: "ada"
    });
    assert.equal(stored.code, "vibe64_os_user_identity_required", `stored owner ${JSON.stringify(ids)}`);
    assert.equal(stored.error, noIds.error);
  }
  // Root's own ids are ids.
  assert.equal(githubCredentialContext({ vibe64User: { gid: 0, home: "/root", uid: 0, username: "root" } }, userMode).uid, 0);

  // A session's stored GitHub owner, when the work has none.
  const unowned = await resolveGithubHomeForStoredActor({ accountMode: GITHUB_ACCOUNT_MODE_USER, env: {}, ownerUserKey: "" });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.code, "vibe64_os_user_required");
  assert.equal(unowned.error, nobody.error);
  const homeless = await resolveGithubHomeForStoredActor({
    accountMode: GITHUB_ACCOUNT_MODE_USER,
    env: {},
    osUserResolver: async (username) => ({ gid: 1001, home: "", uid: 1001, username }),
    ownerUserKey: "ada"
  });
  assert.equal(homeless.ok, false);
  assert.equal(homeless.code, "vibe64_credential_home_required");
  assert.equal(homeless.error, noHome.error);
  // A stored owner whose account was removed since: the same refusal, never the resolver's thrown error.
  const gone = await resolveGithubHomeForStoredActor({
    accountMode: GITHUB_ACCOUNT_MODE_USER,
    env: {},
    osUserResolver: async (username) => {
      throw Object.assign(new Error(`OS user was not found: ${username}`), { code: "vibe64_os_user_not_found" });
    },
    ownerUserKey: "ada"
  });
  assert.equal(gone.ok, false);
  assert.equal(gone.code, "vibe64_credential_home_required");
  assert.equal(gone.error, noHome.error);
  // Any other failure of the lookup is not a missing account, and stays the caller's to report.
  await assert.rejects(resolveGithubHomeForStoredActor({
    accountMode: GITHUB_ACCOUNT_MODE_USER,
    env: {},
    osUserResolver: async () => { throw Object.assign(new Error("getent failed"), { code: "EIO" }); },
    ownerUserKey: "ada"
  }), /getent failed/u);

  for (const refusal of [nobody, noHome, noIds, unowned, homeless, gone]) {
    assert.doesNotMatch(refusal.error, /OS username|real (?:OS )?home|uid and gid/u, "no refusal names a missing OS username or home");
  }
});

// The one rule a user or group id is read by: an id that is absent or empty is none, never 0, which is root's.
test("an absent or empty user or group id reads as none, and 0 as root's", () => {
  for (const value of [undefined, null, "", "  ", "unknown", -1, 1.5]) assert.equal(normalizeInteger(value), null, String(value));
  for (const [value, id] of [[0, 0], ["0", 0], [1001, 1001], ["1001", 1001]]) assert.equal(normalizeInteger(value), id, String(value));
  assert.equal(normalizeVibe64CommandRequest({
    command: "gh", credentialHome: { home: "/home/ada", username: "ada" }
  }).credentialHome.uid, null);
});
