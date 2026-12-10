import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { turnInterruptionAccountWait, turnInterruptionOutcomeLine } from "../../packages/vibe64-terminals/src/shared/turnInterruptionText.js";

// 29 Nov 2026: the owner's screen named controls it did not have. What continues waiting work, a goal's too, is the
// one Continue of the chat's next step above the message box (the Goal menu has no Resume goal), and what leaves it is
// that step's Stop. Red history entries, goal errors, the AI's guidance, logs and the guides say so, and nothing names
// Resume goal, or a Cancel that means that Stop.
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const NAMES_A_MISSING_CONTROL = /Resume goal|Cancel to leave it/u;
const clock = () => "13:32";

// A goal waits for its Continue; a turn's request ended (10 Dec 2026: a request never waits), so its entries name no control.
test("a goal's red entries name its Continue; a turn's name none, its request having ended", () => {
  for (const goal of [false, true]) {
    for (const outcome of ["resumed", "resuming", "loop", "stopped", "sign-in", "account", "usage-limit", "not-resumed", "uncertain", "failed"]) {
      for (const extra of [{}, { error: "Sign in to Claude Code with your Claude account before continuing." }, { connected: true }]) {
        const line = turnInterruptionOutcomeLine({ cause: "account", at: "2026-11-29T05:32:00.000Z", outcome, goal, ...extra }, clock);
        assert.doesNotMatch(line, NAMES_A_MISSING_CONTROL, `${goal ? "a goal's" : "a turn's"} ${outcome} entry: ${line}`);
      }
    }
    const loop = turnInterruptionOutcomeLine({ cause: "crash", outcome: "loop", goal }, clock);
    const notResumed = turnInterruptionOutcomeLine({ cause: "restart", outcome: "not-resumed", goal }, clock);
    if (goal) {
      assert.match(loop, /Choose Continue to try again\.$/u); assert.match(notResumed, /choose Continue to try again\.$/u);
    } else {
      assert.doesNotMatch(loop, /Continue/u, loop); assert.equal(notResumed, "Not resumed.");
    }
    for (const connected of [false, true]) {
      const wait = turnInterruptionAccountWait("account", "The AI account needs signing in again.", { goal, connected });
      assert.doesNotMatch(wait, NAMES_A_MISSING_CONTROL, wait);
    }
  }
});

/** Every file under `dir` with one of `extensions`, as paths from the repository's root. */
async function filesUnder(dir, extensions) {
  const entries = await readdir(join(ROOT, dir), { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension)) &&
    !join(entry.parentPath, entry.name).includes("/node_modules/"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

test("no source or guide names a Resume goal control, or a Cancel the next step lacks", async () => {
  const packages = await readdir(join(ROOT, "packages"));
  const files = [
    ...(await Promise.all(packages.map((name) => filesUnder(join("packages", name, "src"), [".js", ".mjs", ".vue"]).catch(() => [])))).flat(),
    ...await filesUnder("src", [".js", ".mjs", ".vue"]),
    ...await filesUnder("docs/colleague-usage", [".md"]),
    ...await filesUnder("genesis", [".md"])
  ];
  assert.ok(files.length > 500, `the scan reads the editor's sources and guides (${files.length} files)`);
  // A guide wraps its lines, so its words are read with each run of spaces and line breaks as one space.
  const anywhere = new RegExp(NAMES_A_MISSING_CONTROL.source, "gu");
  const named = [];
  for (const file of files) {
    const text = (await readFile(join(ROOT, file), "utf8")).replace(/\s+/gu, " ");
    for (const { index } of text.matchAll(anywhere)) named.push(`${file}: …${text.slice(Math.max(0, index - 60), index + 60)}…`);
  }
  assert.deepEqual(named, []);
});
