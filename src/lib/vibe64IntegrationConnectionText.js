// What a chat's integration request says about its connection, in the person's words with the next step. A status this
// app does not know says to check the connection again rather than printing the server's word.
const CONNECTION_TEXT = Object.freeze({
  cancelled: "The connection was cancelled. Choose Connect to try again, or Skip.",
  connected: "An account is connected. Choose Connect to confirm it for this request, or Skip.",
  disconnected: "No account is connected. Choose Connect to link one, or Skip.",
  "reconnect-required": "The connection has expired. Choose Connect to reconnect, or Skip."
});
const UNKNOWN_CONNECTION_TEXT = "The connection could not be understood. Choose Connect to check it again, or Skip.";

/**
 * @param {string} status a connection status as the server reports it
 * @returns {string}
 */
function integrationConnectionText(status) {
  return CONNECTION_TEXT[status] || UNKNOWN_CONNECTION_TEXT;
}

export { integrationConnectionText };
