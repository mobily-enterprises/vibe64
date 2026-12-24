import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { after } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  ACTION_PREVIEW_MODEL_ROUTING,
  ACTION_READ_ACCOUNTS,
  ACTION_READ_ACCOUNT_AUTH_SESSION,
  ACTION_SAVE_GIT_IDENTITY,
  ACTION_SAVE_PERSONAL_AI_PROFILE
} from "../../packages/vibe64-accounts/src/server/accountsActions.js";
import { registerRoutes } from "../../packages/vibe64-accounts/src/server/registerRoutes.js";
import { registerAuthTerminalRoutes } from "../../packages/vibe64-accounts/src/server/authTerminalRoutes.js";
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";
import { configureStudioProjectContext, getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import {
  findRegisteredRoute,
  routeProjectParams,
  testReply,
  withRouteProject
} from "./vibe64RouteTestHelpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The server configures the Studio project context before any feature reads it: here from this file's own home,
// never the host's environment or the account's home.
const home = mkdtempSync(path.join(os.tmpdir(), "vibe64-account-routes-"));
after(() => rmSync(home, { recursive: true, force: true }));
configureStudioProjectContext({ env: {}, home });

function testAccountRouteRuntime() {
  const registeredRoutes = [];
  return {
    accounts: {
      async subscribeAuthTerminal() {
        return null;
      }
    },
    fastify: {
      get(path, options, handler) {
        registeredRoutes.push({ handler, method: "GET", options, path });
      }
    },
    http: {
      router: {
        register(method, path, options, handler) {
          registeredRoutes.push({ handler, method, options, path });
        }
      }
    },
    registeredRoutes
  };
}

test("workspace account terminal accepts authorization input without a selected project", async () => {
  const runtime = testAccountRouteRuntime();
  const calls = [];
  const vibe64User = { email: "owner@example.test", role: "owner" };
  const input = { sessionId: "claude-login", vibe64User };
  const denied = { ok: false, error: "Account access denied." };
  let allowAccess = true;
  runtime.accounts = {
    subscribeAuthTerminal(received, subscriber) {
      assert.deepEqual(received, input);
      assert.equal(currentProjectScopeKey(), "global");
      if (!allowAccess) return denied;
      subscriber({ type: "output", data: "Paste code here if prompted > " });
      return { id: received.sessionId, status: "running", unsubscribe() { calls.push("unsubscribe"); } };
    },
    writeAuthTerminal(received, data) {
      assert.deepEqual(received, input);
      assert.equal(currentProjectScopeKey(), "global");
      calls.push(["write", data]);
      return { ok: true };
    },
    resizeAuthTerminal(received, size) {
      assert.deepEqual(received, input);
      calls.push(["resize", size]);
      return { ok: true };
    }
  };
  registerAuthTerminalRoutes(runtime.fastify, {
    accounts: runtime.accounts,
    projectContext: getStudioProjectContext()
  });
  const route = findRegisteredRoute(runtime, {
    method: "GET",
    path: "/api/vibe64/accounts/auth/:terminalSessionId/ws"
  });
  assert.ok(route);
  const sent = [];
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.send = (payload) => sent.push(JSON.parse(payload));
  socket.close = (code) => calls.push(["close", code]);
  const request = {
    headers: { host: "studio.example.test", origin: "https://studio.example.test" },
    ip: "10.0.0.8",
    protocol: "https",
    params: { terminalSessionId: input.sessionId },
    vibe64User
  };
  route.handler(socket, request);
  await setImmediate();
  assert.deepEqual(sent, [
    { type: "output", data: "Paste code here if prompted > " },
    { type: "snapshot", session: { id: input.sessionId, status: "running" } }
  ]);
  socket.emit("message", Buffer.from(JSON.stringify({ type: "input", data: "test-code\r" })));
  socket.emit("message", Buffer.from(JSON.stringify({ type: "resize", cols: 100, rows: 30 })));
  await setImmediate();
  socket.emit("close");
  assert.deepEqual(calls, [["write", "test-code\r"], ["resize", { cols: 100, rows: 30 }], "unsubscribe"]);

  allowAccess = false;
  sent.length = 0;
  route.handler(socket, request);
  await setImmediate();
  assert.deepEqual(sent, [{ type: "error", error: denied.error }]);
  assert.deepEqual(calls.at(-1), ["close", 1008]);
});

test("accounts read route omits signed-in user in local editor mode", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const runtime = testAccountRouteRuntime();
    registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext });

    const route = findRegisteredRoute(runtime, {
      method: "GET",
      path: `${apiRouteBase}/vibe64/accounts`
    });
    assert.ok(route);

    let executedAction = null;
    const reply = testReply();
    // The request carries a signed-in user, which the route must not pass on: only the action context sets it.
    await route.handler({
      input: {
        query: {}
      },
      params: routeProjectParams(),
      vibe64User: { role: "owner", username: "owner" },
      async executeAction(action) {
        executedAction = action;
        return {
          accounts: [],
          ok: true
        };
      }
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(executedAction, {
      actionId: ACTION_READ_ACCOUNTS,
      input: {}
    });
  });
});

test("accounts auth-session route preserves scoped slug params", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const runtime = testAccountRouteRuntime();
    registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext });

    const route = findRegisteredRoute(runtime, {
      method: "GET",
      path: `${apiRouteBase}/vibe64/accounts/auth/:sessionId`
    });
    assert.ok(route);

    const paramsValidation = route.options.params.schema.patch(routeProjectParams({
      sessionId: "auth-session-1"
    }));
    assert.deepEqual(paramsValidation.errors, {});
    assert.equal(paramsValidation.validatedObject.slug, "unit_project");
    assert.equal(paramsValidation.validatedObject.sessionId, "auth-session-1");

    let executedAction = null;
    const reply = testReply();
    await route.handler({
      params: routeProjectParams({
        sessionId: "auth-session-1"
      }),
      async executeAction(action) {
        executedAction = action;
        return {
          account: {
            id: "codex"
          },
          id: "auth-session-1",
          ok: true,
          status: "authenticating"
        };
      }
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(executedAction, {
      actionId: ACTION_READ_ACCOUNT_AUTH_SESSION,
      input: {
        sessionId: "auth-session-1"
      }
    });
  });
});

test("accounts git identity route preserves scoped user input", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const runtime = testAccountRouteRuntime();
    registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext });

    const route = findRegisteredRoute(runtime, {
      method: "POST",
      path: `${apiRouteBase}/vibe64/accounts/git-identity`
    });
    assert.ok(route);

    let executedAction = null;
    const reply = testReply();
    await route.handler({
      body: {
        gitUserEmail: "tony@example.test",
        gitUserName: "Tony"
      },
      params: routeProjectParams(),
      async executeAction(action) {
        executedAction = action;
        return {
          ok: true
        };
      }
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(executedAction, {
      actionId: ACTION_SAVE_GIT_IDENTITY,
      input: {
        gitUserEmail: "tony@example.test",
        gitUserName: "Tony"
      }
    });
  });
});

test("accounts personal profile route accepts a standalone preferred name", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const runtime = testAccountRouteRuntime();
    registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext });

    const route = findRegisteredRoute(runtime, {
      method: "PATCH",
      path: `${apiRouteBase}/vibe64/accounts/personal-ai-profile`
    });
    assert.ok(route);

    let executedAction = null;
    const reply = testReply();
    await route.handler({
      body: {
        preferredName: "Ada"
      },
      params: routeProjectParams(),
      async executeAction(action) {
        executedAction = action;
        return {
          ok: true,
          personalProfile: {
            available: true,
            preferredName: "Ada",
            scope: "installation",
            version: 1
          }
        };
      }
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(executedAction, {
      actionId: ACTION_SAVE_PERSONAL_AI_PROFILE,
      input: {
        preferredName: "Ada"
      }
    });
  });
});

test("curated Codex routes use trusted request identity and accept only curated provider ids", async () => {
  const runtime = testAccountRouteRuntime();
  registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext: getStudioProjectContext() });
  for (const [method, suffix] of [["GET", ""], ["PATCH", ""], ["POST", "/remove"]]) {
    const route = findRegisteredRoute(runtime, { method, path: `/api/vibe64/accounts/codex-providers${suffix}` });
    assert.ok(route);
    if (method !== "GET") {
      assert.notDeepEqual(route.options.body.schema.patch({ modelProviderId: "https://custom.invalid" }).errors, {});
      assert.deepEqual(route.options.body.schema.patch({ modelProviderId: "deepseek", apiKey: "fixture" }).errors, {});
      assert.equal(route.options.body.schema.patch({ modelProviderId: "deepseek", apiKey: "fixture", vibe64User: { role: "owner" } })
        .errors.vibe64User.code, "FIELD_NOT_ALLOWED", "the request's own user is the only identity");
    }
    let action;
    const member = { role: "member", username: "member" };
    await route.handler({ vibe64User: member,
      input: { body: { modelProviderId: "deepseek", apiKey: "fixture" } },
      async executeAction(value) { action = value; return { ok: true, providers: [] }; }
    }, testReply());
    assert.deepEqual(action.input, method === "GET" ? {} : { modelProviderId: "deepseek", apiKey: "fixture" });
    assert.ok(action.actionId);
  }
});

test("routing draft preview uses trusted request identity and carries both setups", async () => {
  const runtime = testAccountRouteRuntime();
  registerRoutes(runtime.http, { localhostCheckBypassed: true, projectContext: getStudioProjectContext() });
  const route = findRegisteredRoute(runtime, { method: "POST", path: "/api/vibe64/accounts/model-routing/preview" });
  assert.ok(route);
  const body = { revision: 4, owner: { fix: { follows: "junior" } }, nonOwner: {} };
  assert.equal(route.options.body.schema.patch({ ...body, vibe64User: { role: "owner" } }).errors.vibe64User.code, "FIELD_NOT_ALLOWED");
  for (const vibe64User of [{ role: "member", username: "member" }, undefined]) {
    let action;
    await route.handler({ vibe64User, input: { body },
      async executeAction(value) { action = value; return { ok: true }; }
    }, testReply());
    assert.equal(action.actionId, ACTION_PREVIEW_MODEL_ROUTING);
    assert.deepEqual([action.input.owner, action.input.nonOwner], [{ fix: { follows: "junior" } }, {}]);
    assert.equal(Object.hasOwn(action.input, "vibe64User"), false);
  }
});

test("the per-tool workflow choices route is gone", () => {
  const runtime = testAccountRouteRuntime();
  registerRoutes(runtime.http, { projectContext: getStudioProjectContext() });
  assert.equal(findRegisteredRoute(runtime, { method: "GET", path: "/api/vibe64/accounts/model-routing/workflows" }), null);
});
