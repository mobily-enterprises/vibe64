// Colleague kept every chat a person started fresh from whole inside their one record, so each save rewrote all of them
// (27 Dec 2026): each kept chat moves to a file of its own beside the record, written once, and the record keeps its
// index entry. Colleague owns the move; the candidate CLI supplies it.
export default {
  id: "20261227-colleague-archived-chats",
  async run({ moveColleagueArchivedChats, ...context }) {
    if (typeof moveColleagueArchivedChats !== "function") {
      throw new Error("Use the candidate upgrade-state command; the Colleague owner is required.");
    }
    await moveColleagueArchivedChats(context);
  }
};
