import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { createAccountGitIdentityStore } from "@local/vibe64-core/server/accountGitIdentities";

import {
  VIBE64_LOCAL_RUNTIME_NAMESPACE,
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  projectSlugFromName
} from "@local/vibe64-core/server/studioProjectContext";
import { resolveDefaultLocalEditorSystemRoot } from "@local/vibe64-core/server/studioRoots";
import {
  browserUrlForListenAddress,
  browserUrlForPublicOrigin,
  resolveServerRuntimeProfile,
  startupBrowserPath
} from "../../server.js";
import {
  applyLocalCliAppEnvironment,
  applyLocalCliRuntimeNamespace,
  isDirectServerExecution,
  parseStartupArgs,
  prepareLocalSystemRoot,
  serverStartOptions,
  shouldOpenBrowser
} from "../../bin/server.js";
import { startupRedirectPathForRequest } from "../../server/lib/startupUrls.js";

function expectedCurrentDirectoryStartupSlug() {
  return projectSlugFromName(path.basename(path.resolve(".")));
}

test("server CLI starts local editor mode for the current directory with no target", () => {
  assert.deepEqual(parseStartupArgs([]), {
    openOnStart: true,
    startupSlug: expectedCurrentDirectoryStartupSlug(),
    targetRoot: path.resolve(".")
  });
  assert.equal(startupBrowserPath(), "/app");
  assert.equal(
    browserUrlForListenAddress("http://127.0.0.1:3001"),
    "http://127.0.0.1:3001/app"
  );
  assert.equal(
    browserUrlForPublicOrigin("https://person.example.test"),
    "https://person.example.test/app"
  );
});

test("server CLI accepts one target directory and opens local editor mode", () => {
  assert.deepEqual(parseStartupArgs(["alpha_1"]), {
    openOnStart: true,
    startupSlug: "alpha_1",
    targetRoot: path.resolve("alpha_1")
  });
  assert.deepEqual(parseStartupArgs(["--no-open", "beta-2"]), {
    openOnStart: false,
    startupSlug: "beta-2",
    targetRoot: path.resolve("beta-2")
  });
  assert.deepEqual(parseStartupArgs(["--open", "beta-2"]), {
    openOnStart: true,
    startupSlug: "beta-2",
    targetRoot: path.resolve("beta-2")
  });
  assert.deepEqual(parseStartupArgs(["--project", "beta-2"]), {
    openOnStart: true,
    startupSlug: "beta-2",
    targetRoot: path.resolve("beta-2")
  });
  assert.deepEqual(parseStartupArgs(["--project=beta-2"]), {
    openOnStart: true,
    startupSlug: "beta-2",
    targetRoot: path.resolve("beta-2")
  });
  assert.equal(startupBrowserPath({
    startupSlug: "alpha_1"
  }), "/app/project/alpha_1");
  assert.equal(
    browserUrlForListenAddress("http://0.0.0.0:3001", {
      startupSlug: "beta-2"
    }),
    "http://127.0.0.1:3001/app/project/beta-2"
  );
  assert.equal(
    browserUrlForPublicOrigin("https://person.example.test/", {
      startupSlug: "beta-2"
    }),
    "https://person.example.test/app/project/beta-2"
  );
  // "/" and /app open the started project, with the query they came with; an address that is none (a port past 65535,
  // which the router still matches to "/") opens it too, never failing the request.
  assert.equal(startupRedirectPathForRequest("/app?from=test", { startupSlug: "beta-2" }), "/app/project/beta-2?from=test");
  assert.equal(startupRedirectPathForRequest("http://a:99999/?from=test", { startupSlug: "beta-2" }), "/app/project/beta-2");
});

test("server CLI accepts target paths as local editor mode", () => {
  assert.deepEqual(parseStartupArgs(["."]), {
    openOnStart: true,
    startupSlug: expectedCurrentDirectoryStartupSlug(),
    targetRoot: path.resolve(".")
  });
  assert.deepEqual(parseStartupArgs(["/tmp/My App"]), {
    openOnStart: true,
    startupSlug: "my-app",
    targetRoot: path.resolve("/tmp/My App")
  });
  assert.deepEqual(parseStartupArgs(["--no-open", "."]), {
    openOnStart: false,
    startupSlug: expectedCurrentDirectoryStartupSlug(),
    targetRoot: path.resolve(".")
  });
  assert.deepEqual(parseStartupArgs(["--open", "../app"]), {
    openOnStart: true,
    startupSlug: "app",
    targetRoot: path.resolve("../app")
  });
});

test("server CLI rejects invalid slugs and unsupported startup flags, naming the argument it refused", () => {
  // Each input is refused for its own argument: the second target is the one named, not the first.
  for (const [args, refused] of [
    [["alpha", "beta"], "beta"],
    [["--target", "/tmp/app"], "--target"],
    [["--target=/tmp/app"], "--target=/tmp/app"],
    [["--projects-root=/tmp/vibe64"], "--projects-root=/tmp/vibe64"]
  ]) {
    assert.throws(
      () => parseStartupArgs(args),
      { code: "vibe64_invalid_startup_argument", message: `Unsupported Vibe64 startup argument: ${refused}` },
      `Expected startup args to be rejected: ${args.join(" ")}`
    );
  }
});

test("server CLI browser-open flags are explicit", () => {
  assert.equal(shouldOpenBrowser(["alpha"]), false);
  assert.equal(shouldOpenBrowser(["--open", "alpha"]), true);
  assert.equal(shouldOpenBrowser(["--open=true", "alpha"]), true);
  assert.equal(shouldOpenBrowser(["--open=1", "alpha"]), true);
  assert.equal(shouldOpenBrowser(["--no-open", "alpha"]), false);
  assert.equal(shouldOpenBrowser(["--open=false", "alpha"]), false);
  assert.equal(shouldOpenBrowser(["--open=0", "alpha"]), false);
});

test("server CLI enables browser lifecycle shutdown for local editor mode", () => {
  assert.deepEqual(serverStartOptions({
    env: {},
    openOnStart: true,
    startupSlug: "vibe64",
    targetRoot: "/workspace/vibe64"
  }), {
    browserLifecycleShutdown: true,
    port: 3001,
    runtimeMode: "local",
    startupSlug: "vibe64",
    strictPort: false,
    targetRoot: "/workspace/vibe64"
  });
  assert.deepEqual(serverStartOptions({
    env: {},
    openOnStart: false,
    startupSlug: "vibe64",
    targetRoot: "/workspace/vibe64"
  }), {
    browserLifecycleShutdown: true,
    port: undefined,
    runtimeMode: "local",
    startupSlug: "vibe64",
    strictPort: false,
    targetRoot: "/workspace/vibe64"
  });
  assert.deepEqual(serverStartOptions({
    env: {
      PORT: "4567"
    },
    openOnStart: true,
    startupSlug: "vibe64",
    targetRoot: "/workspace/vibe64"
  }), {
    browserLifecycleShutdown: true,
    port: undefined,
    runtimeMode: "local",
    startupSlug: "vibe64",
    strictPort: true,
    targetRoot: "/workspace/vibe64"
  });
});

test("server CLI supplies a reserved local runtime namespace only when env is missing", () => {
  const missingEnv = {};
  assert.equal(applyLocalCliRuntimeNamespace({
    env: missingEnv
  }), VIBE64_LOCAL_RUNTIME_NAMESPACE);
  assert.equal(missingEnv[VIBE64_RUNTIME_NAMESPACE_ENV], VIBE64_LOCAL_RUNTIME_NAMESPACE);

  const configuredEnv = {
    [VIBE64_RUNTIME_NAMESPACE_ENV]: "owner-a"
  };
  assert.equal(applyLocalCliRuntimeNamespace({
    env: configuredEnv
  }), "owner-a");
  assert.equal(configuredEnv[VIBE64_RUNTIME_NAMESPACE_ENV], "owner-a");
});

test("server CLI runs Vibe64 as production unless its environment already names one", () => {
  for (const missingEnv of [{}, { APP_ENV: " ", NODE_ENV: "development" }]) {
    assert.equal(applyLocalCliAppEnvironment({ env: missingEnv }), "production");
    assert.deepEqual([missingEnv.APP_ENV, missingEnv.NODE_ENV], ["production", "production"]);
  }
  // A Vibe64 session's command, or the server behind `npm run dev`, keeps the environment it was given.
  for (const given of [{ APP_ENV: "development" }, { APP_ENV: "development", NODE_ENV: "production" }, { APP_ENV: "staging", NODE_ENV: "production" }]) {
    const env = { ...given };
    assert.equal(applyLocalCliAppEnvironment({ env }), given.APP_ENV);
    assert.deepEqual(env, given);
  }
});

test("server accepts an explicit runtime profile from a composed product", () => {
  const externalProfile = Object.freeze({
    authRequired: true,
    local: false,
    mode: "composed",
    projectCatalogEnabled: true,
    singleTargetRoot: ""
  });

  assert.deepEqual(resolveServerRuntimeProfile({
    runtimeProfile: externalProfile
  }), externalProfile);
});

test("server CLI detects direct execution without starting when imported", () => {
  const entrypointPath = "/pkg/bin/server.js";
  const symlinkPath = "/workspace/app/node_modules/vibe64/bin/server.js";
  const realpath = (filePath) => filePath === symlinkPath ? entrypointPath : filePath;

  assert.equal(isDirectServerExecution({
    argv: ["/usr/bin/node", symlinkPath],
    entrypointPath,
    realpath
  }), true);
  assert.equal(isDirectServerExecution({
    argv: ["/usr/bin/node", "/tmp/test.js"],
    entrypointPath,
    realpath
  }), false);
});

test("server CLI creates the default local state folder before starting, and only that one", async () => {
  const made = [];
  const filled = [];
  const makeDirectory = async (root, options) => { made.push([root, options]); };
  const fillGitIdentity = async (input) => { filled.push(input.systemRoot); };
  const root = resolveDefaultLocalEditorSystemRoot({ env: {}, home: "/home/person", platform: "linux" });
  assert.equal(await prepareLocalSystemRoot({
    env: {}, exists: () => false, fillGitIdentity, home: "/home/person", platform: "linux", makeDirectory
  }), root);
  assert.deepEqual(made, [[root, { recursive: true, mode: 0o700 }]]);
  assert.deepEqual(filled, [root], "making the folder makes the install's account, whose Git identity is filled then");
  assert.equal(await prepareLocalSystemRoot({
    env: {}, exists: () => true, fillGitIdentity, home: "/home/person", platform: "linux", makeDirectory
  }), root);
  assert.deepEqual(filled, [root], "a folder already there is an account already made: nothing is filled again");
  assert.equal(await prepareLocalSystemRoot({ env: { VIBE64_SYSTEM_ROOT: "/srv/state" }, fillGitIdentity, home: "/home/person", makeDirectory }), "");
  assert.equal(made.length, 2);
  assert.equal(filled.length, 1);
});

test("a local install's account, when made, takes its Account Git identity from the person's Git config once", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "v64-local-account-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Ana Diaz\n\temail = ana@shop.example\n");
  const root = await prepareLocalSystemRoot({ env: { PATH: process.env.PATH }, home, platform: "linux" });
  const store = createAccountGitIdentityStore({ systemRoot: root });
  assert.deepEqual(await store.read("local"), { email: "ana@shop.example", name: "Ana Diaz", personKey: "local", version: 1 });
  // Git config changed later is not read again: only Account changes the record.
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Someone Else\n\temail = else@shop.example\n");
  await prepareLocalSystemRoot({ env: { PATH: process.env.PATH }, home, platform: "linux" });
  assert.equal((await store.read("local")).name, "Ana Diaz");
  // A Git config with no name fills nothing: the person is "local via Vibe64" until they save one in Account.
  const empty = await mkdtemp(path.join(os.tmpdir(), "v64-local-account-empty-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const emptyRoot = await prepareLocalSystemRoot({ env: { PATH: process.env.PATH }, home: empty, platform: "linux" });
  assert.equal(await createAccountGitIdentityStore({ systemRoot: emptyRoot }).read("local"), null);
});
