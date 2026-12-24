import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  REPOSITORY_CANONICAL_RECHECK_REASONS,
  REPOSITORY_STATUS_SESSION_REASONS
} from "../../src/lib/vibe64RepositoryRealtime.js";

const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");

/**
 * Every string literal in the value of each `reason:` (or `publishReason:`) property of a source: the value ends at the
 * first comma, closing bracket or semicolon outside quotes and brackets, so a conditional's two branches both count.
 * A reason named elsewhere (a constant list, a map key, a comment) is not one.
 * @param {string} source
 * @returns {Set<string>}
 */
function reasonsPublished(source) {
  const published = new Set();
  const text = withoutComments(source);
  for (const start of text.matchAll(/\b(?:publishReason|reason)\s*:\s*/gu)) {
    let depth = 0;
    let quote = "";
    let literal = "";
    for (let index = start.index + start[0].length; index < text.length; index += 1) {
      const character = text[index];
      if (quote) {
        if (character === quote) {
          if (quote === "\"") published.add(literal);
          quote = "";
          literal = "";
        } else literal += character;
      } else if (character === "\"" || character === "'" || character === "`") quote = character;
      else if ("([{".includes(character)) depth += 1;
      else if (")]}".includes(character)) {
        if (depth === 0) break;
        depth -= 1;
      } else if ((character === "," || character === ";") && depth === 0) break;
    }
  }
  return published;
}

async function serverSources() {
  const packagesRoot = new URL("../../packages/", import.meta.url);
  const entries = await readdir(packagesRoot, { recursive: true });
  return Promise.all(entries
    .filter((entry) => /^[^/]+\/src\/server\/.+\.js$/u.test(entry))
    .map((entry) => readFile(new URL(entry, packagesRoot), "utf8")));
}

// The Codex turn's end is published by JSKIT's assistant-core, which runs inside this server: its journal names the
// reason, so the test reads it where it is installed.
async function assistantCoreJournalSource() {
  const conversation = fileURLToPath(import.meta.resolve("@jskit-ai/assistant-core/server/conversation"));
  const packageRoot = conversation.slice(0, conversation.indexOf(`${path.sep}src${path.sep}`));
  return readFile(path.join(packageRoot, "src/server/conversation/codexRunJournal.js"), "utf8");
}

test("the reason reader takes both branches of a conditional and ignores a reason that is only named", () => {
  const published = reasonsPublished([
    "const NAMED = [\"only-named\"];",
    "// reason: \"only-in-a-comment\"",
    "publish({ reason: active ? \"turn-active\" : \"turn-idle\", other: \"not-a-reason\" });",
    "publish({ reason: \"plain\" });",
    "await publishSessionChanged(id, { operation: \"updated\", reason: \"after-comma\", session });"
  ].join("\n"));
  assert.deepEqual([...published].sort(), ["after-comma", "plain", "turn-active", "turn-idle"]);
});

// The client refreshes repository status only for reasons it names, so a name
// no server publishes silently disables that refresh.
test("every repository status refresh reason is one a server publishes", async () => {
  const published = new Set();
  for (const source of [...await serverSources(), await assistantCoreJournalSource()]) {
    for (const reason of reasonsPublished(source)) published.add(reason);
  }
  for (const reason of [...REPOSITORY_STATUS_SESSION_REASONS, ...REPOSITORY_CANONICAL_RECHECK_REASONS]) {
    assert.ok(published.has(reason), `${reason} is not published by any server`);
  }
  for (const reason of REPOSITORY_CANONICAL_RECHECK_REASONS) {
    assert.ok(REPOSITORY_STATUS_SESSION_REASONS.has(reason), `${reason} rechecks without refreshing`);
  }
});
