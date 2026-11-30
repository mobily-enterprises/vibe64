import { createRequire } from "node:module";

import { formatGreeting } from "./format.ts";

const require = createRequire(import.meta.url);
const { legacyTotal } = require("./legacy.cjs");

let housekeepingRuns = 0;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function alphaStep(name) {
  return formatGreeting(name);
}

function betaStep(values) {
  return legacyTotal(values);
}

const gammaStep = (text) => text.split("").reverse().join("");

function explode() {
  const message = "boom";
  throw new Error(message);
}

export function housekeeping() {
  housekeepingRuns += 1;
}

async function readBody(request) {
  let length = 0;
  for await (const chunk of request) length += chunk.length;
  return length;
}

// Each handler's waits are the time a real handler's work would take, so that requests made at once overlap and the
// recorder must keep each one's calls apart across them. (The tracer test counts `delay` by its line, 10, and the
// steps by theirs: what is added here stays below them.)
const routes = {
  async "/alpha"() {
    // jskit-test: fixed-wait - the latency of the alpha handler's work, which this stand-in application simulates, so that the tracer test's three requests made at once are in flight together; from this app a solo request and the first of that batch look the same, so a gate in place of it needs vibe64UsageNodeTracer.unit.test.js to let the batch go once all three have arrived
    await delay(40);
    return alphaStep("alpha");
  },
  async "/beta"() {
    // jskit-test: fixed-wait - the latency of the beta handler's work before its step, which this stand-in simulates, so that the tracer test's three requests made at once are in flight together; from this app a solo request and the first of that batch look the same, so a gate in place of it needs vibe64UsageNodeTracer.unit.test.js to let the batch go once all three have arrived
    await delay(20);
    const total = betaStep([1, 2, 3]);
    // jskit-test: fixed-wait - the latency of the beta handler's work after its step, which this stand-in simulates, so that the tracer test's three requests made at once are in flight together; from this app a solo request and the first of that batch look the same, so a gate in place of it needs vibe64UsageNodeTracer.unit.test.js to let the batch go once all three have arrived
    await delay(20);
    return `total ${total}`;
  },
  async "/gamma"() {
    // jskit-test: fixed-wait - the latency of the gamma handler's work, which this stand-in application simulates, so that the tracer test's three requests made at once are in flight together; from this app a solo request and the first of that batch look the same, so a gate in place of it needs vibe64UsageNodeTracer.unit.test.js to let the batch go once all three have arrived
    await delay(10);
    return gammaStep("gamma");
  },
  async "/boom"() {
    try {
      explode();
    } catch (error) {
      return error.stack.split("\n").slice(0, 3).join("\n");
    }
    return "";
  },
  async "/odd"() {
    return require("./odd.cjs").odd();
  },
  async "/count"() {
    for (let index = 0; index < 5; index += 1) gammaStep("x");
    return `housekeeping ${housekeepingRuns > 0}`;
  },
  async "/work"() {
    let length = 0;
    for (let index = 0; index < 2000; index += 1) length += gammaStep("work").length;
    return `work ${length}`;
  }
};

export async function handleRequest(request, response) {
  const bytes = await readBody(request);
  const route = routes[new URL(request.url, "http://localhost").pathname];
  const body = route ? await route() : `not found (${bytes})`;
  response.statusCode = route ? 200 : 404;
  response.setHeader("content-type", "text/plain");
  response.end(body);
}
