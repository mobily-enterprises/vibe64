import assert from "node:assert/strict";
import test from "node:test";

import {
  PREVIEW_IDENTITY_SUBJECT_SELECTOR
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import { VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL as PREVIEW_IDENTITY_COMMAND_PROTOCOL } from "../../packages/vibe64-genesis/src/server/index.js";
import {
  __testables,
  createPreviewIdentityCommandRunner,
  previewIdentityCommandRequest
} from "../../packages/vibe64-terminals/src/server/previewIdentityCommand.js";
import { previewHeldSessionCookie, previewTokenCookie } from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";

const { normalizePreviewIdentityCommandResponse } = __testables;

// The shape @local/vibe64-genesis returns for an Outputs `#### Preview identity`.
function capability() {
  return {
    command: ["tools/preview-identity"],
    environment: { enabled: "", secret: "" },
    identityTypes: ["email", "user-id"],
    protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
    runtimes: ["node26"],
    timeoutMs: 10_000
  };
}

test("preview identity command request contains only the resolved application selector", () => {
  const request = previewIdentityCommandRequest({
    operation: "login-as",
    selector: {
      type: "email",
      value: "ADA@EXAMPLE.COM"
    }
  }, {
    requestId: "request-1",
    targetHref: "http://127.0.0.1:4100/home"
  });

  assert.deepEqual(request, {
    operation: "login-as",
    protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
    requestId: "request-1",
    subject: {
      kind: PREVIEW_IDENTITY_SUBJECT_SELECTOR,
      selector: {
        type: "email",
        value: "ada@example.com"
      }
    },
    target: {
      href: "http://127.0.0.1:4100/home",
      origin: "http://127.0.0.1:4100"
    }
  });
});

test("preview identity command runner invokes the app directly with bounded managed execution", async () => {
  let invocation;
  const runner = createPreviewIdentityCommandRunner({
    allowedRoots: ["/workspace/app"],
    capability: capability(),
    env: {
      APP_DATABASE_URL: "managed-database",
      APP_PREVIEW_IDENTITY_SECRET: "private-secret"
    },
    project: {
      sessionSourceRoot: "/workspace/app"
    },
    runCommand: async (input) => {
      invocation = input;
      const request = JSON.parse(input.input);
      return {
        ok: true,
        stdout: JSON.stringify({
          identity: {
            displayName: "Ada",
            email: "ada@example.com",
            userId: "42"
          },
          ok: true,
          protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
          requestId: request.requestId,
          setCookie: ["app_session=native-session; Path=/; HttpOnly; SameSite=Lax"],
          signedOut: false
        })
      };
    },
    session: {
      sessionId: "session-1"
    },
    sourceRoot: "/workspace/app",
    targetHref: "http://127.0.0.1:4100/home"
  });
  const result = await runner({
    operation: "login-as",
    selector: {
      type: "email",
      value: "ada@example.com"
    }
  });

  assert.equal(invocation.actor, "app");
  assert.equal(invocation.command, "/workspace/app/tools/preview-identity");
  assert.deepEqual(invocation.args, []);
  assert.equal(invocation.cwd, "/workspace/app");
  assert.equal(invocation.envPolicy, "preview");
  assert.equal(invocation.mode, "capture");
  assert.equal(invocation.purpose, "preview");
  assert.deepEqual(invocation.runtimes, ["node26"]);
  assert.equal(invocation.env.APP_DATABASE_URL, "managed-database");
  assert.equal(result.identity.userId, "42");
  assert.deepEqual(result.setCookie, [
    "app_session=native-session; Path=/; HttpOnly; SameSite=Lax"
  ]);
});

// 23 Dec 2026: only `vibe64_preview_token` and `vibe64_preview_token_*` were refused, so an HTTPS Preview's own access
// cookie (`__Host-vibe64_preview_token_443`) and the held session cookie under any name reached the browser.
test("preview identity command response rejects cross-origin cookies and every cookie the Preview keeps for itself", () => {
  const ownCookies = ["http://127.0.0.1:5173", "https://shop.example.test"].flatMap((proxyOrigin) => [
    previewTokenCookie("forged", { proxyOrigin }),
    previewHeldSessionCookie("x".repeat(43), { proxyOrigin })
  ]);
  for (const cookie of [
    "app_session=value; Domain=example.com; Path=/",
    "vibe64_preview_token_443=forged; Path=/",
    "__Host-vibe64_preview_token_443=forged; Secure; Path=/",
    "vibe64_preview_session=x; Path=/",
    "vibe64_preview_session_80=x; Path=/",
    "__Host-vibe64_preview_session_443=x; Secure; Path=/",
    "__Secure-vibe64_preview_token_443=forged; Secure; Path=/",
    ...ownCookies,
    "missing_value"
  ]) {
    assert.throws(() => normalizePreviewIdentityCommandResponse({
      identity: {
        email: "ada@example.com"
      },
      ok: true,
      protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
      requestId: "request-1",
      setCookie: [cookie]
    }, {
      operation: "login-as",
      requestId: "request-1"
    }), /invalid cookie/u);
  }
});

test("preview identity command response requires a cookie array", () => {
  assert.throws(() => normalizePreviewIdentityCommandResponse({
    identity: {
      email: "ada@example.com"
    },
    ok: true,
    protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
    requestId: "request-1",
    setCookie: "app_session=native-session"
  }, {
    operation: "login-as",
    requestId: "request-1"
  }), /invalid cookies/u);
});

test("preview identity command response preserves structured application failures", () => {
  assert.deepEqual(normalizePreviewIdentityCommandResponse({
    code: "user_not_found",
    error: "User not found.",
    ok: false,
    protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
    requestId: "request-1",
    setCookie: ["app_session=; Max-Age=0; Path=/"],
    signedOut: true,
    statusCode: 404
  }, {
    operation: "login-as",
    requestId: "request-1"
  }), {
    code: "user_not_found",
    error: "User not found.",
    ok: false,
    setCookie: ["app_session=; Max-Age=0; Path=/"],
    signedOut: true,
    statusCode: 404
  });
});

test("an application's own refusal reaches the person when it sends no cookie list", () => {
  for (const cookies of [{ setCookie: null }, {}]) {
    assert.deepEqual(normalizePreviewIdentityCommandResponse({
      error: "No such user",
      ok: false,
      protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
      requestId: "request-1",
      ...cookies
    }, {
      operation: "login-as",
      requestId: "request-1"
    }), {
      code: "vibe64_preview_identity_application_rejected",
      error: "No such user",
      ok: false,
      setCookie: [],
      signedOut: false,
      statusCode: 400
    });
  }
});

function failingRunner(result, env = {}) {
  return createPreviewIdentityCommandRunner({
    capability: capability(),
    env,
    runCommand: async () => ({ ok: false, timedOut: false, ...result }),
    sourceRoot: "/workspace/app",
    targetHref: "http://127.0.0.1:4100/home"
  });
}

const LOGIN = Object.freeze({ operation: "login-as", selector: { type: "email", value: "ada@example.com" } });

test("a failed identity command's error names its exit status and the protocol answer's code and error", async () => {
  const runner = failingRunner({
    exitCode: 1,
    stderr: "",
    stdout: `${JSON.stringify({
      code: "browser_test_identity_failed",
      error: "DB_NAME, TEST_DB_NAME and BROWSER_TEST_DB_NAME must name different databases.",
      ok: false,
      protocol: PREVIEW_IDENTITY_COMMAND_PROTOCOL,
      requestId: "request-from-the-command",
      setCookie: ["app_session=leaked-session-value; Path=/; HttpOnly"]
    })}\n`
  });
  await assert.rejects(runner(LOGIN), (error) => {
    assert.equal(error.code, "vibe64_preview_identity_command_failed");
    assert.equal(error.message, "Application preview identity command failed (exit status 1): browser_test_identity_failed: "
      + "DB_NAME, TEST_DB_NAME and BROWSER_TEST_DB_NAME must name different databases.");
    assert.doesNotMatch(error.message, /leaked-session-value/u);
    return true;
  });
});

test("a failed identity command that writes only stderr shows its last lines, bounded", async () => {
  const runner = failingRunner({
    exitCode: 2,
    stderr: `${"noise line\n".repeat(200)}Error: connect ECONNREFUSED 127.0.0.1:5432\n    at preview-identity.js:12\n`,
    stdout: ""
  });
  await assert.rejects(runner(LOGIN), (error) => {
    assert.match(error.message, /^Application preview identity command failed \(exit status 2\): …/u);
    assert.match(error.message, /Error: connect ECONNREFUSED 127\.0\.0\.1:5432\n {4}at preview-identity\.js:12$/u);
    assert.ok(error.message.length < 620, `${error.message.length} characters`);
    return true;
  });
});

test("a failed identity command's error never carries cookies, credentials or its Env's secret", async () => {
  const runner = failingRunner({
    exitCode: 1,
    stderr: [
      "\u001b[31mSet-Cookie: app_session=stderr-session-value; Path=/\u001b[0m",
      "cookie app_session=another-session-value",
      "APP_PREVIEW_IDENTITY_SECRET=env-assigned-secret",
      "exchange used one-time-exchange-secret-value",
      "postgres://app:database-password@127.0.0.1/app failed"
    ].join("\n"),
    stdout: "not json"
  }, { APP_PREVIEW_IDENTITY_SECRET: "one-time-exchange-secret-value" });
  await assert.rejects(runner(LOGIN), (error) => {
    for (const secret of ["stderr-session-value", "another-session-value", "env-assigned-secret",
      "one-time-exchange-secret-value", "database-password", "\u001b"]) {
      assert.ok(!error.message.includes(secret), `${JSON.stringify(secret)} in ${error.message}`);
    }
    assert.match(error.message, /\(exit status 1\): Set-Cookie: \[redacted\]\n/u);
    return true;
  });
});

// The development Env's values reached the message only when their names looked secret: SMTP_PASS, STRIPE_SK or a
// PRIVATE_KEY the person marked secret was printed in full.
test("a failed identity command's error hides every development Env value marked secret, whatever its name", async () => {
  const runtimeConfigEnv = {
    APP_URL: "http://127.0.0.1:4100/home-page",
    SMTP_PASS: "smtp-pass-value",
    STRIPE_SK: "stripe-secret-key-value",
    SIGNING_PEM: "signing-pem-value",
    DB_PASSWORD: "named-secret-value"
  };
  const stderr = Object.values(runtimeConfigEnv).map((value) => `printed ${value}`).join("\n");
  const failing = (envSecretKeys) => createPreviewIdentityCommandRunner({
    capability: capability(),
    envSecretKeys,
    project: { runtimeConfigEnv },
    runCommand: async () => ({ exitCode: 1, ok: false, stderr, stdout: "", timedOut: false }),
    sourceRoot: "/workspace/app",
    targetHref: "http://127.0.0.1:4100/home"
  });
  await assert.rejects(failing(async () => ["STRIPE_SK", "SIGNING_PEM"])(LOGIN), (error) => {
    assert.equal(error.code, "vibe64_preview_identity_command_failed");
    for (const secret of ["stripe-secret-key-value", "signing-pem-value", "named-secret-value", "smtp-pass-value"]) {
      assert.ok(!error.message.includes(secret), `${secret} in ${error.message}`);
    }
    assert.match(error.message, /printed http:\/\/127\.0\.0\.1:4100\/home-page/u, "an ordinary value still says why");
    return true;
  });
  // When the marks can't be read, every Env value is hidden rather than one marked secret shown.
  await assert.rejects(failing(async () => { throw new Error("Env unreadable"); })(LOGIN), (error) => {
    for (const value of Object.values(runtimeConfigEnv)) assert.ok(!error.message.includes(value), `${value} in ${error.message}`);
    return true;
  });
});

test("a timed-out identity command keeps its own message", async () => {
  const runner = failingRunner({ exitCode: 1, stderr: "slow", stdout: "", timedOut: true });
  await assert.rejects(runner(LOGIN), {
    code: "vibe64_preview_identity_command_timed_out",
    message: "Application preview identity command timed out."
  });
});
