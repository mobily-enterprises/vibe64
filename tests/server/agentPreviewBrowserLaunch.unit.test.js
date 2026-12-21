import assert from "node:assert/strict";
import test from "node:test";
import { agentPreviewBrowserWorkerSource } from "../../packages/vibe64-execution/src/server/runtime/agentPreviewBrowserWorkerSource.js";
import { previewBrowserLaunchOptions } from "../../packages/vibe64-execution/src/server/runtime/agentPreviewBrowserWorkerState.js";

const MIB = 1024 * 1024;
const DEFAULT_OPTIONS = { headless: true };

// /dev/shm as statfs reads it, with `freeBytes` available, in 4 KiB blocks.
function sharedMemory(freeBytes) {
  return (path) => {
    assert.equal(path, "/dev/shm");
    return { bavail: freeBytes / 4096, bsize: 4096 };
  };
}

// Playwright starts Chromium with --disable-dev-shm-usage, so Chrome kept its shared memory in TMPDIR, on the disk:
// the preview browser wrote gigabytes an hour while /dev/shm, in memory, stood empty.
test("a preview browser with room in /dev/shm keeps its shared memory there", () => {
  assert.deepEqual(previewBrowserLaunchOptions(sharedMemory(2048 * MIB)), {
    headless: true,
    ignoreDefaultArgs: ["--disable-dev-shm-usage"]
  });
});

// A small /dev/shm (Docker's 64 MB) makes Chrome crash, which is why Playwright moves shared memory to disk.
test("a preview browser with a small /dev/shm keeps Playwright's default", () => {
  assert.deepEqual(previewBrowserLaunchOptions(sharedMemory(64 * MIB)), DEFAULT_OPTIONS);
});

test("a preview browser that cannot read /dev/shm keeps Playwright's default", () => {
  const missing = () => {
    throw Object.assign(new Error("ENOENT: no such file or directory, statfs '/dev/shm'"), { code: "ENOENT" });
  };
  assert.deepEqual(previewBrowserLaunchOptions(missing), DEFAULT_OPTIONS);
});

test("the preview browser worker launches with these options, read from the real /dev/shm", () => {
  const source = agentPreviewBrowserWorkerSource({ playwrightModulePath: "/playwright.js" });
  assert.match(source, /import \{[^}]*\bstatfsSync\b[^}]*\} from "node:fs";/u);
  assert.match(source, /^const previewBrowserLaunchOptions = /mu);
  assert.match(source, /chromium\.launch\(previewBrowserLaunchOptions\(statfsSync\)\)/u);
});
