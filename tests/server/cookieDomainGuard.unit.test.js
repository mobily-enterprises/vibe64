import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCookieHost, withoutWideningCookieDomain } from "@local/vibe64-core/server/cookieDomainGuard";

const HOST = "app.example.test";

test("normalizeCookieHost lowercases and drops the port and trailing dots, keeping a bracketed IPv6 host whole", () => {
  assert.equal(normalizeCookieHost(" App.Example.TEST:8443 "), HOST);
  assert.equal(normalizeCookieHost("app.example.test."), HOST);
  assert.equal(normalizeCookieHost("[::1]:3000"), "[::1]");
  assert.equal(normalizeCookieHost(""), "");
});

test("withoutWideningCookieDomain takes off a Domain above the host and keeps every other part", () => {
  const cases = [
    // [header, host, expected header, widened domains]
    ["sid=1; Domain=example.test; Path=/; Secure", HOST, "sid=1; Path=/; Secure", ["example.test"]],
    ["sid=1; Domain=.example.test; Path=/", HOST, "sid=1; Path=/", ["example.test"]],
    ["sid=1; domain=.Example.TEST.; Path=/", HOST, "sid=1; Path=/", ["example.test"]],
    ["sid=1; Path=/; Domain=example.test", "APP.example.test:8443", "sid=1; Path=/", ["example.test"]],
    ["sid=1; Domain; Path=/", HOST, "sid=1; Domain; Path=/", []],
    ["sid=1; Domain=app.example.test; Path=/", HOST, "sid=1; Domain=app.example.test; Path=/", []],
    ["sid=1; Domain=.app.example.test.; Path=/", HOST, "sid=1; Domain=.app.example.test.; Path=/", []],
    ["sid=1; Domain=other.test; Path=/", HOST, "sid=1; Domain=other.test; Path=/", []],
    ["sid=1; Domain=ample.test; Path=/", HOST, "sid=1; Domain=ample.test; Path=/", []],
    ["sid=1; Domain=[::1]; Path=/", "[::1]", "sid=1; Domain=[::1]; Path=/", []],
    ["sid=1; Path=/; HttpOnly", HOST, "sid=1; Path=/; HttpOnly", []],
    ["sid=1; Domain=example.test; Path=/", "", "sid=1; Domain=example.test; Path=/", []]
  ];
  for (const [header, host, expected, widened] of cases) {
    const result = withoutWideningCookieDomain(header, host);
    assert.deepEqual([result.header, result.name, result.widenedDomains], [expected, "sid", widened], `${header} on ${host}`);
  }
});

test("withoutWideningCookieDomain names every domain it takes off and reads a cookie with no value", () => {
  const result = withoutWideningCookieDomain("flag; Domain=example.test; Domain=test; Path=/", HOST);
  assert.deepEqual(result, { header: "flag; Path=/", name: "flag", widenedDomains: ["example.test", "test"] });
});
