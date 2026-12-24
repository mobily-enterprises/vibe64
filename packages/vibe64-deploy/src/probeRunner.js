#!/usr/bin/env node
// The outside-service probe as a program, to run where the application runs (a host's machine, a provider's release
// task): it reads one request, `{ kind, values, requireTls, timeoutMs }` as JSON, on stdin and never on the command
// line, which other users of a machine can read; it prints the answer, `{ ok, reason, words }`, as one JSON line,
// and exits 0 when the service passed, 1 when it did not. It needs Node 18 or later and the files PROBE_RUNNER_FILES
// names, at the same places relative to each other, and nothing else: no package, no network but the service's own.
// Copied out of this package, it needs a package.json saying "type": "module" beside it on a Node before 22.12.
import { PROBE_REQUEST_MAX, probeRequestText } from "./probe.js";

// One byte past the limit is kept, cut from the chunk that crosses it, so an oversized request is answered as one.
const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
  if (size <= PROBE_REQUEST_MAX) chunks.push(chunk.subarray(0, PROBE_REQUEST_MAX + 1 - size));
  size += chunk.length;
}
const answer = await probeRequestText(Buffer.concat(chunks).toString("utf8"));
process.stdout.write(`${JSON.stringify(answer)}\n`);
process.exitCode = answer.ok ? 0 : 1;
