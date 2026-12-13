// The Vibe64 browser extension as the editor offers it: its Chrome Web Store listing, empty until the listing exists,
// and until then the editor's download of the unpacked extension.
const BROWSER_EXTENSION_STORE_URL = "";
const BROWSER_EXTENSION_DOWNLOAD_PATH = "/api/vibe64/browser-extension.zip";
// The lent browser's socket, which the extension opens: the editor's own address with this path.
const BROWSER_LOAN_SOCKET_PATH = "/api/vibe64/browser-loan/socket";
// The browser lent to a session was lent, paired, connected, used or ended: its banner reads the loan again.
const BROWSER_LOAN_CHANGED_EVENT = "vibe64.session.browser-loan";
// A loan length with no end time: the loan lasts until its lender stops it, where the lender policy offers it.
const UNTIL_STOPPED = "until-stopped";

export {
  BROWSER_EXTENSION_DOWNLOAD_PATH,
  BROWSER_EXTENSION_STORE_URL,
  BROWSER_LOAN_CHANGED_EVENT,
  BROWSER_LOAN_SOCKET_PATH,
  UNTIL_STOPPED
};
