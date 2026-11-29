// A chat stops being one record that every read and write loads whole (22 MB at 12,000 turns, parsed again by each
// first read after another process wrote it): its
// newest turns stay in transcript.jsonl, and its older ones move to history files a page, a turn count, a message, a
// receipt or a status never reads (sessionTranscriptHistory.js). Each chat's files are made from its record, read
// back and compared with it before anything is staged; history's files are published before the current file, which
// is the chat's new record from then on. The previous release refuses the new current file. Runtime owns the session
// records and the format; the candidate CLI supplies the operation.
export default {
  id: "20261129-chat-history-segments",
  async run({ upgradeChatHistorySegments, ...context }) {
    if (typeof upgradeChatHistorySegments !== "function") {
      throw new Error("Use the candidate upgrade-state command; the session record owner is required.");
    }
    await upgradeChatHistorySegments(context);
  }
};
