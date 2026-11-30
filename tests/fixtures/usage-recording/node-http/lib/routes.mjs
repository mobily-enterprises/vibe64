import { createRequire } from "node:module";

import { formatGreeting } from "./format.ts";

const require = createRequire(import.meta.url);
const { legacyTotal } = require("./legacy.cjs");

let housekeepingRuns = 0;

let waiting = []; // the batched requests held at their current meeting: see meet, below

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

// A request sent with x-stand-in-batch: <size> meets the rest of its batch before and after its step: each waits there
// until all <size> have arrived, so every step runs while the whole batch is in flight and the recorder must keep each
// request's calls apart across the others. A request on its own does not wait. Only native calls are made while a
// request waits, so it records the same functions in a batch as alone. (The tracer test reads lines 12, 20, 24 and 27
// above, and meet's own: what is added here stays below them.)
async function meet(size) {
  if (!size) return;
  const { promise, resolve } = Promise.withResolvers();
  waiting.push(resolve);
  if (waiting.length === size) {
    const met = waiting;
    waiting = [];
    for (const release of met) release();
  }
  await promise;
}

const routes = {
  async "/alpha"(size) {
    await meet(size);
    const text = alphaStep("alpha");
    await meet(size);
    return text;
  },
  async "/beta"(size) {
    await meet(size);
    const total = betaStep([1, 2, 3]);
    await meet(size);
    return `total ${total}`;
  },
  async "/gamma"(size) {
    await meet(size);
    const text = gammaStep("gamma");
    await meet(size);
    return text;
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
  const body = route ? await route(Number(request.headers["x-stand-in-batch"]) || 0) : `not found (${bytes})`;
  response.statusCode = route ? 200 : 404;
  response.setHeader("content-type", "text/plain");
  response.end(body);
}
