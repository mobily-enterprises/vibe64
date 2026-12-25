import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64Result } from "../../packages/vibe64-core/src/server/serverResponses.js";

// 24 Dec 2026 (security pass, production lens): vibe64Result, the answer of every Vibe64 service operation that fails
// (projects, sessions, terminals, accounts, database tools...), sent a file system failure's own words, which name the
// host's paths ("ENOENT: no such file or directory, open '/srv/app/private/state.json'"), to the browser. The editor answers it
// in its own words and keeps the code, so the person's refusal still reads as it did.
test("a file system failure is answered in the editor's words with its code, never with the host path it failed on", async (t) => {
  const missing = path.join(tmpdir(), "vibe64-result-host-path", "private", "state.json");
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  const answer = await vibe64Result(() => readFile(missing, "utf8"), {
    fallbackCode: "vibe64_project_request_failed",
    fallbackMessage: "Vibe64 project request failed."
  });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "ENOENT");
  assert.equal(answer.error, "Vibe64 project request failed.");
  assert.deepEqual(answer.errors, [{ code: "ENOENT", message: "Vibe64 project request failed." }]);
  assert.ok(!JSON.stringify(answer).includes(path.dirname(missing)), JSON.stringify(answer));
  assert.ok(warned.some((line) => line.includes(missing)), "the server's log keeps the failure's own words");
});

test("a refusal, and a failure that names no path, keep their own words", async () => {
  const refused = await vibe64Result(() => {
    throw Object.assign(new Error("This session is not yours."), { code: "vibe64_session_not_owned" });
  });
  assert.deepEqual([refused.code, refused.error], ["vibe64_session_not_owned", "This session is not yours."]);
  const unreached = await vibe64Result(() => {
    throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 5432 });
  });
  assert.deepEqual([unreached.code, unreached.error], ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:5432"]);
});

// The rest of L145-1: a fault JavaScript throws (reading a property of undefined) or Node's own ERR_ error, which quotes
// the values and paths it was given, still reached the browser in its own words. A refusal in the person's words, with
// a code or without one, keeps them.
test("a server fault, JavaScript's or Node's own, is answered in the editor's words; a refusal keeps its own", async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  const options = { fallbackCode: "vibe64_project_request_failed", fallbackMessage: "Vibe64 project request failed." };
  const crashed = await vibe64Result(() => {
    const record = undefined;
    return record.privateHostField;
  }, options);
  assert.deepEqual([crashed.code, crashed.error], ["vibe64_project_request_failed", "Vibe64 project request failed."]);
  assert.doesNotMatch(JSON.stringify(crashed), /privateHostField/u);
  const nodeOwn = await vibe64Result(() => new URL("/srv/app/private-host-path"), options);
  assert.deepEqual([nodeOwn.code, nodeOwn.error], ["ERR_INVALID_URL", "Vibe64 project request failed."]);
  assert.doesNotMatch(JSON.stringify(nodeOwn), /private-host-path/u);
  assert.ok(warned.some((line) => line.includes("privateHostField")) && warned.some((line) => line.includes("Invalid URL")),
    "the server's log keeps the faults' own words");

  const refusal = await vibe64Result(() => {
    throw new Error("Choose whether to require pull requests.");
  }, options);
  assert.deepEqual([refusal.code, refusal.error], ["vibe64_project_request_failed", "Choose whether to require pull requests."]);
  const withStatus = await vibe64Result(() => {
    throw Object.assign(new TypeError("Name the repository as owner/name."), { statusCode: 400 });
  }, options);
  assert.equal(withStatus.error, "Name the repository as owner/name.");
});
