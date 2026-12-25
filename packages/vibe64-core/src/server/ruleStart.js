import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomicFile.js";

// When a rule that changes what stored records mean first ran on this machine: a time written once, in the editor's
// private state, the first time anyone asks. A rule that ends what sat unused (personal access tokens unused for 90
// days, editor sign-ins unused for 7) counts a record from before it from this moment, so a release that ships the rule
// months after it was written cuts nobody off on the day it ships, and no stored record needs rewriting.

/**
 * The rule's start, in milliseconds: the time `file` holds, or, when there is none yet, `now`, written there for good.
 * Two callers racing to write it agree, since the file is created only when absent (an exclusive link of a complete
 * temporary file) and the loser reads the winner's. A file that does not hold a time (damaged) starts the rule at
 * `now` for this run without being rewritten: the rule then never ends a record sooner than it would have.
 * @param {string} file
 * @param {number} now
 * @returns {Promise<number>}
 */
async function ruleStartedAt(file, now) {
  const recorded = await readStart(file);
  if (recorded !== null) return recorded;
  try {
    const record = `${JSON.stringify({ startedAt: new Date(now).toISOString() })}\n`;
    await writeFileAtomic(file, record, { exclusive: true, directoryMode: 0o700, fileMode: 0o600 });
    return now;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  return (await readStart(file)) ?? now;
}

/** The time a start file holds, or null when there is none or it holds no time. */
async function readStart(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const startedAt = Date.parse(JSON.parse(text).startedAt);
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

export { ruleStartedAt };
