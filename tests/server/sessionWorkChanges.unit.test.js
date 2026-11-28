import assert from "node:assert/strict";
import test from "node:test";
import { sessionWorkChanges } from "../../packages/vibe64-terminals/src/shared/sessionWorkChanges.js";

// A connections-lock pin Save would move is a change: every count of a session's changes includes it and names it,
// the repository, from which commit to which, so nothing says "0 changes" while Save would save a pin.
const from = "6b7a1c878ff6".padEnd(40, "1");
const to = "67bd56f62b4e".padEnd(40, "2");
const pin = { fullName: "mobily-enterprises/vibe64", from, commit: to };

test("a session whose only change is a pin has 1 change, the pin, named from which commit to which", () => {
  assert.deepEqual(sessionWorkChanges({ changedPaths: [], connected: [{ changedPathCount: 0 }], pinsToRecord: [pin], unsaved: true }), {
    count: 1,
    fileCount: 0,
    pins: [pin],
    label: "1 change",
    pinMoves: "the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e in vibe64.connections.lock.json",
    detail: "the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e in vibe64.connections.lock.json",
    text: "1 change: the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e in vibe64.connections.lock.json"
  });
});

test("the count takes the session's own changed files, each connected copy's and each pin", () => {
  const work = { changedPaths: ["a.js"], connected: [{ changedPathCount: 2 }, { changedPathCount: 0 }], pinsToRecord: [pin] };
  const changes = sessionWorkChanges(work);
  assert.deepEqual([changes.count, changes.fileCount, changes.label], [4, 3, "4 changes"]);
  assert.equal(changes.text,
    "4 changes: 3 changed files and the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e in vibe64.connections.lock.json");
  // The pin moves alone, for what says only what Save does to the lock.
  assert.equal(changes.pinMoves, "the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e in vibe64.connections.lock.json");
  // The Changes page counts the session's own files from its own list.
  assert.equal(sessionWorkChanges(work, { ownFileCount: 5 }).count, 8);
});

test("with no pin to move the files say it all; a pin the lock never named moves from none; several are listed", () => {
  assert.deepEqual(sessionWorkChanges({ changedPaths: ["a.js"], connected: [{ changedPathCount: 1 }] }),
    { count: 2, fileCount: 2, pins: [], label: "2 changes", pinMoves: "", detail: "", text: "2 changed files" });
  assert.equal(sessionWorkChanges({ changedPaths: ["a.js"] }).text, "1 changed file");
  assert.equal(sessionWorkChanges(null).text, "0 changed files");
  const other = { fullName: "example/library", from: "", commit: "c".repeat(40) };
  assert.equal(sessionWorkChanges({ pinsToRecord: [pin, other] }).text,
    "2 changes: the pin of mobily-enterprises/vibe64 from 6b7a1c878ff6 to 67bd56f62b4e and the pin of example/library from none to cccccccccccc " +
    "in vibe64.connections.lock.json");
  // An entry with no repository or commit is no pin.
  assert.deepEqual(sessionWorkChanges({ pinsToRecord: [{ fullName: "", commit: to }, { fullName: "x/y" }] }).pins, []);
});
