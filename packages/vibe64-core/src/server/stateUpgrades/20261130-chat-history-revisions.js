// A chat's revision (JSKIT's: one more with each write that changes a turn, stamped on what it changed) needs no
// history file: an engine coming back to a chat, a delivery check and a send read only the turns changed since the
// revision that engine saw, so they cost the same at 12,000 turns as at 500. Release 12's current file (version 3)
// says nothing about its history's revisions; this release's (version 4) holds the history's in its header, and its
// history index each segment's, found by reading each segment once. A chat's new index is published before its current
// file, which then names it. This release still reads version 3 and saves it as version 4 at its next write; the
// release after it reads only version 4. Release 12 refuses version 4. Runtime owns the session records and the
// format; the candidate CLI supplies the operation.
export default {
  id: "20261130-chat-history-revisions",
  async run({ upgradeChatHistoryRevisions, ...context }) {
    if (typeof upgradeChatHistoryRevisions !== "function") {
      throw new Error("Use the candidate upgrade-state command; the session record owner is required.");
    }
    await upgradeChatHistoryRevisions(context);
  }
};
