import assert from "node:assert/strict";
import test from "node:test";

import {
  __testables,
  createStreamingLogSanitizer,
  createVibe64FastifyLoggerOptions,
  logOperationalEvent,
  sanitizeLogText
} from "../../packages/vibe64-core/src/server/logging.js";
import {
  __testables as sharedLoggingTestables,
  isVibe64BrowserFlagEnabled,
  isVibe64DebugLoggingEnabled,
  resolveVibe64LogLevel
} from "../../packages/vibe64-core/src/shared/logging.js";
import {
  configureVibe64SessionDebugLog,
  vibe64SessionDebugLog
} from "../../packages/vibe64-runtime/src/shared/sessionDebugLog.js";

const { operationalLogFields } = __testables;
const { isVibe64LogLevelEnabled } = sharedLoggingTestables;

test("Vibe64 log level defaults to warnings and honors env overrides", () => {
  assert.deepEqual(resolveVibe64LogLevel({
    env: {}
  }), {
    defaultLevel: "warn",
    level: "warn",
    requestedLevel: "",
    source: "default",
    valid: true
  });

  assert.equal(resolveVibe64LogLevel({
    env: {
      VIBE64_LOG_LEVEL: "info"
    }
  }).level, "info");
  assert.equal(resolveVibe64LogLevel({
    env: {
      LOG_LEVEL: "error"
    }
  }).level, "error");
  assert.equal(resolveVibe64LogLevel({
    env: {
      VIBE64_LOG_LEVEL: "error"
    },
    level: "debug"
  }).level, "debug");
});

test("Vibe64 Fastify logger options disable noisy request logs by default", () => {
  const defaults = createVibe64FastifyLoggerOptions({
    env: {}
  });
  assert.equal(defaults.level, "warn");
  assert.equal(defaults.logger.level, "warn");
  assert.deepEqual(defaults.warnings, []);
  assert.equal(isVibe64LogLevelEnabled("info", defaults.level), false);
  assert.equal(isVibe64LogLevelEnabled("warn", defaults.level), true);
  const serialized = defaults.logger.serializers.error(new Error("Disk is full."));
  assert.equal(serialized.message, "Disk is full.");
  assert.match(serialized.stack, /Disk is full\./u);

  const silent = createVibe64FastifyLoggerOptions({
    env: {
      VIBE64_LOG_LEVEL: "silent"
    }
  });
  assert.equal(silent.level, "silent");
  assert.equal(silent.logger, false);
});

test("Vibe64 logging reports invalid configured log levels", () => {
  const options = createVibe64FastifyLoggerOptions({
    env: {
      VIBE64_LOG_LEVEL: "verbose"
    }
  });
  assert.equal(options.level, "warn");
  assert.equal(options.logger.level, "warn");
  assert.deepEqual(options.warnings, [
    {
      defaultLevel: "warn",
      requestedLevel: "verbose",
      source: "VIBE64_LOG_LEVEL"
    }
  ]);
});

test("Vibe64 operational log fields are stable and redact secret-shaped fields", () => {
  const fields = operationalLogFields({
    component: "runtime config",
    event: "vibe64.test event",
    nested: {
      accessToken: "access-secret",
      publicValue: "visible",
      message: "command failed with DB_PASSWORD=secret and Authorization: Bearer token-value",
      values: {
        DATABASE_URL: "mysql://root:secret@example/db",
        OPENAI_API_KEY: "sk-secret",
        ordinary: "kept"
      }
    },
    password: "secret-password"
  });

  assert.deepEqual(fields, {
    component: "runtime_config",
    event: "vibe64.test_event",
    nested: {
      accessToken: "[redacted]",
      message: "command failed with DB_PASSWORD=[redacted] and Authorization: [redacted]",
      publicValue: "visible",
      values: {
        DATABASE_URL: "[redacted]",
        OPENAI_API_KEY: "[redacted]",
        ordinary: "kept"
      }
    },
    password: "[redacted]"
  });
});

test("log text hides a private key, a name ending in _PWD or _PASS, and a cookie, but keeps working folders", () => {
  assert.equal(
    sanitizeLogText("MYSQL_PWD=root-secret db-pwd: other SMTP_PASS=mail-secret PRIVATE_KEY=pem-body private-key='k'"),
    "MYSQL_PWD=[redacted] db-pwd: [redacted] SMTP_PASS=[redacted] PRIVATE_KEY=[redacted] private-key=[redacted]"
  );
  assert.equal(
    sanitizeLogText("session_cookie=abc123 Cookie: sid=abc123"),
    "session_cookie=[redacted] Cookie: [redacted]"
  );
  assert.equal(
    sanitizeLogText("PWD=/home/dev/shop OLDPWD=/home/dev cd /tmp"),
    "PWD=/home/dev/shop OLDPWD=/home/dev cd /tmp"
  );
});

test("Vibe64 operational logging sanitizes embedded secrets in ordinary strings", () => {
  assert.equal(
    sanitizeLogText("token=private-token; password: 'private password'; secret=private-secret"),
    "token=[redacted]; password: [redacted]; secret=[redacted]"
  );
  assert.equal(
    sanitizeLogText("DATABASE_URL=mysql://root:secret@example/db authorization: Bearer abc123"),
    "DATABASE_URL=[redacted] authorization: [redacted]"
  );
  assert.equal(
    sanitizeLogText("fetch https://user:secret@example.com/path with OPENAI_API_KEY='sk-test'"),
    "fetch https://[redacted]@example.com/path with OPENAI_API_KEY=[redacted]"
  );

  const error = new Error("phase failed: API_TOKEN=secret-token");
  error.code = "phase_failed";
  assert.deepEqual(operationalLogFields({
    component: "deploy",
    error,
    event: "vibe64.deploy.failed"
  }), {
    component: "deploy",
    error: {
      code: "phase_failed",
      message: "phase failed: API_TOKEN=[redacted]",
      name: "Error"
    },
    event: "vibe64.deploy.failed"
  });
});

test("Vibe64 operational logging keeps the redacted causes and inner errors of a failure", () => {
  const providerCause = Object.assign(new Error("Claude requires a prepared session workspace."), { code: "vibe64_workspace_missing" });
  const provider = Object.assign(new Error('Provider "vibe64.terminals" shutdown failed: token=private-token', { cause: providerCause }), {
    providerId: "vibe64.terminals"
  });
  const runtime = new AggregateError([provider], "Capability runtime shutdown failed: vibe64.terminals.");
  const operation = new Error(`Shutdown operation "capability-runtime" failed: ${runtime.message}`, { cause: runtime });
  const fastify = new Error('Shutdown operation "fastify" failed: close failed', { cause: new Error("close failed") });
  const aggregate = new AggregateError([operation, fastify], "2 shutdown operation(s) failed.");
  const looping = new Error("looping failure");
  looping.cause = looping;

  assert.deepEqual(operationalLogFields({ component: "server-lifecycle", error: aggregate, event: "vibe64.server.stop_failed" }).error, {
    code: "",
    message: "2 shutdown operation(s) failed.",
    name: "AggregateError",
    errors: [{
      code: "",
      message: 'Shutdown operation "capability-runtime" failed: Capability runtime shutdown failed: vibe64.terminals.',
      name: "Error",
      cause: {
        code: "",
        message: "Capability runtime shutdown failed: vibe64.terminals.",
        name: "AggregateError",
        errors: [{
          code: "",
          message: 'Provider "vibe64.terminals" shutdown failed: token=[redacted]',
          name: "Error",
          cause: { code: "vibe64_workspace_missing", message: "Claude requires a prepared session workspace.", name: "Error" }
        }]
      }
    }, {
      code: "",
      message: 'Shutdown operation "fastify" failed: close failed',
      name: "Error",
      cause: { code: "", message: "close failed", name: "Error" }
    }]
  });
  assert.deepEqual(operationalLogFields({ error: looping }).error, {
    code: "", message: "looping failure", name: "Error", cause: "[circular]"
  });
});

test("streaming operation output redacts exact secrets across process chunk boundaries", () => {
  const secret = "canary-secret-value";
  const sanitizer = createStreamingLogSanitizer({
    secrets: [secret]
  });
  const output = [
    sanitizer.push("starting\nvalue=canary-se"),
    sanitizer.push("cret-value\nfinished\n"),
    sanitizer.flush()
  ].join("");

  assert.equal(output.includes(secret), false);
  assert.equal(output.includes("canary-se"), false);
  assert.match(output, /value=\[redacted\]/u);
  assert.match(output, /starting/u);
  assert.match(output, /finished/u);
});

test("streaming operation output bounds an unterminated line without splitting known secrets", () => {
  const secret = "four-part-secret";
  const sanitizer = createStreamingLogSanitizer({
    pendingLimit: 1024,
    secrets: [secret]
  });
  const output = [
    sanitizer.push(`${"x".repeat(1100)}four-part-`),
    sanitizer.push("secret"),
    sanitizer.flush()
  ].join("");

  assert.equal(output.includes(secret), false);
  assert.equal(output.includes("four-part-"), false);
  assert.match(output, /\[redacted\]/u);
});

test("Vibe64 operational log helper writes redacted structured payloads", () => {
  const calls = [];
  logOperationalEvent({
    warn(data, message) {
      calls.push({
        data,
        message
      });
    }
  }, "warn", {
    component: "deployment",
    event: "vibe64.deploy.test",
    apiToken: "secret"
  }, "Deployment event.");

  assert.deepEqual(calls, [
    {
      data: {
        apiToken: "[redacted]",
        component: "deployment",
        event: "vibe64.deploy.test"
      },
      message: "Deployment event."
    }
  ]);
  assert.throws(() => logOperationalEvent(null, "warn", {}, "Skipped."), TypeError);
});

test("Vibe64 debug streams are opt-in", () => {
  assert.equal(isVibe64DebugLoggingEnabled({
    env: {}
  }), false);
  assert.equal(isVibe64DebugLoggingEnabled({
    env: {
      VIBE64_LOG_LEVEL: "debug"
    }
  }), true);
  assert.equal(isVibe64DebugLoggingEnabled({
    env: {
      VIBE64_SESSION_DEBUG: "1"
    },
    flagName: "VIBE64_SESSION_DEBUG"
  }), true);

  const lines = [];
  const originalInfo = console.info;
  console.info = (...args) => {
    lines.push(args.map((part) => String(part)).join(" "));
  };
  try {
    configureVibe64SessionDebugLog({});
    vibe64SessionDebugLog("test.off", {});
    configureVibe64SessionDebugLog({ VIBE64_SESSION_DEBUG: "1" });
    vibe64SessionDebugLog("test.on", {});
  } finally {
    configureVibe64SessionDebugLog({});
    console.info = originalInfo;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /test\.on/u);
});

test("a browser flag is on from its query parameter or its stored value, and a page whose storage throws leaves it off", () => {
  const flag = (search, storage, extra = {}) => isVibe64BrowserFlagEnabled({
    globalObject: { location: { search }, localStorage: storage },
    queryParam: "debug",
    storageKey: "debugFlag",
    ...extra
  });
  const storing = (value) => ({ getItem: (key) => (key === "debugFlag" ? value : null) });
  const throwing = { getItem() { throw new Error("storage is blocked"); } };

  assert.equal(flag("?debug", storing(null)), true, "the bare parameter turns it on");
  assert.equal(flag("?debug=", storing(null)), true, "an empty value turns it on");
  assert.equal(flag("?debug=1", storing(null)), true);
  assert.equal(flag("?x=1&debug=true", storing(null)), true);
  for (const off of ["0", "false", "off", "no"]) {
    assert.equal(flag(`?debug=${off}`, storing(null)), false, `?debug=${off}`);
  }
  assert.equal(flag("?other=1", storing(null)), false, "another parameter leaves it off");
  assert.equal(flag("", undefined), false);

  assert.equal(flag("", storing("1")), true, "a stored 1 turns it on");
  assert.equal(flag("", storing("off")), false, "a stored off leaves it off");
  assert.equal(flag("", storing(null)), false);
  assert.equal(flag("?debug=0", storing("1")), true, "the stored value still counts when the parameter says off");

  assert.equal(flag("", throwing), false, "blocked storage does not throw from the reader");
  assert.equal(flag("?debug", throwing), true, "the parameter is read before storage is touched");

  assert.equal(flag("?debug", storing("1"), { queryParam: "" }), true, "no parameter name falls back to storage");
  assert.equal(flag("?debug", storing(null), { queryParam: "" }), false);
  assert.equal(flag("", storing("1"), { storageKey: "" }), false, "no storage key reads no storage");
  assert.equal(isVibe64BrowserFlagEnabled({ globalObject: { window: { location: { search: "?debug" } } }, queryParam: "debug" }), true, "a window's location counts");
  assert.equal(isVibe64BrowserFlagEnabled({ globalObject: {}, queryParam: "debug", storageKey: "debugFlag" }), false);
});
