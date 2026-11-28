// The changes a session's Save would save, counted and said in one place for every surface that counts them: the
// session's tab, Save's title and review, the Changes page, the archive warning, the AI's session status and
// Colleague's work tool. A change is a changed file, the session's own or a connected copy's, or a pin Save would
// move in the connections lock (`pinsToRecord`), as after Update moved a composition copy or when a new session's copy
// is made at a main newer than the one the lock pins. Until Save records it the project's main, and so Staging and
// Production, build the earlier commit, so a pin is a change: a session whose only change is one has 1 change,
// named with its repository and from which commit to which, never "0 changes".

import { CONNECTIONS_LOCK_FILE } from "@local/vibe64-genesis/shared/connectedPackageTypes";

const shortCommit = (commit) => String(commit || "").slice(0, 12);

function listed(items) {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] || "";
}

/** One pin move: the repository, from the commit the lock pins now (none before its first pin) to the copy's. */
function pinMoveText(pin) {
  return `the pin of ${pin.fullName} from ${pin.from ? shortCommit(pin.from) : "none"} to ${shortCommit(pin.commit)}`;
}

/**
 * @param {{ changedPaths?: string[], connected?: Array<{ changedPathCount?: number }>,
 *   pinsToRecord?: Array<{ fullName: string, from?: string, commit: string }> } | null | undefined} work
 *   the session's work answer
 * @param {{ ownFileCount?: number }} [options] the session's own changed files when counted elsewhere, as the
 *   Changes page's own list does
 * @returns {{ count: number, fileCount: number, pins: Array<{ fullName: string, from: string, commit: string }>,
 *   label: string, pinMoves: string, detail: string, text: string }} how many changes (`count`: files and pins),
 *   how many changed files, the pins; `label` ("1 change"), `pinMoves` (each pin move in the lock, "" with none),
 *   `detail` ("" with no pin to move, else the files and the pin moves) and `text`, what Save would save in one line
 *   ("2 changed files", or "1 change: the pin of …")
 */
function sessionWorkChanges(work, { ownFileCount } = {}) {
  const own = Number.isInteger(ownFileCount) ? ownFileCount : (Array.isArray(work?.changedPaths) ? work.changedPaths.length : 0);
  const copies = Array.isArray(work?.connected) ? work.connected : [];
  const fileCount = copies.reduce((count, copy) => count + (Number(copy?.changedPathCount) || 0), own);
  const pins = (Array.isArray(work?.pinsToRecord) ? work.pinsToRecord : [])
    .filter(pin => pin?.fullName && pin.commit)
    .map(pin => ({ fullName: String(pin.fullName), from: String(pin.from || ""), commit: String(pin.commit) }));
  const count = fileCount + pins.length;
  const files = `${fileCount} changed ${fileCount === 1 ? "file" : "files"}`;
  const label = `${count} ${count === 1 ? "change" : "changes"}`;
  const lock = ` in ${CONNECTIONS_LOCK_FILE}`;
  const pinMoves = pins.length ? `${listed(pins.map(pinMoveText))}${lock}` : "";
  const detail = pins.length ? `${listed([...(fileCount ? [files] : []), ...pins.map(pinMoveText)])}${lock}` : "";
  return { count, fileCount, pins, label, pinMoves, detail, text: detail ? `${label}: ${detail}` : files };
}

export { sessionWorkChanges };
