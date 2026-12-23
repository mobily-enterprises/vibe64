import test from "node:test";
import { fileURLToPath } from "node:url";

import { verifyServerBundleStarts } from "../../tooling/release/verify-runtime.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));

// 23 Dec 2026: the release's minified server bundle threw as it began listening ("The HTTP server has 'upgrade'
// listeners of the application's own, but no upgradePaths") and its editor never started, while the source ran.
test("the editor's server bundle, built as a release builds it, starts, answers and refuses an upgrade nobody serves",
  { timeout: 45_000 }, async () => {
    await verifyServerBundleStarts(sourceRoot);
  });
