// Short-lived viewing links. Viewing a page starts with a project member's
// request that passed the project access check; it gets a random link that
// names one page and nothing else. The page's frame and files are reached
// only through it, so a page needs no cookie and never holds one. A link stays
// the member's who opened it: while it is used, whether they may still open
// the project is asked again at least every minute, and a link whose member
// may not ends at once.
import { randomBytes } from "node:crypto";

const VIEW_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
// A link lasts while the page is in use: it lapses after 15 minutes without
// a request, and after 4 hours in any case.
const IDLE_MS = 15 * 60 * 1000;
const LIFETIME_MS = 4 * 60 * 60 * 1000;
const MAX_LINKS = 2000;
const RECHECK_MS = 60 * 1000;
const PAGE_THEMES = Object.freeze(["light", "dark"]);

/**
 * @typedef {object} PageViewLink
 * @property {string} pagesRoot the project's pages folder
 * @property {string} slug the project's slug
 * @property {{ id: string, name: string }} viewer the member who opened the link
 * @property {string} pageId
 * @property {"light" | "dark" | ""} theme the viewer's Vibe64 theme, for the optional stylesheet
 * @property {number} createdAt
 * @property {number} usedAt
 * @property {number} checkedAt when the viewer's access was last asked
 * @property {Promise<boolean>} allowed what that ask answered: true while the viewer may still open the project
 */

/**
 * The viewing links this server process has minted.
 * @param {object} options
 * @param {() => number} [options.clock]
 * @param {(viewer: { id: string, name: string }, slug: string) => Promise<string>} options.viewerRefusal
 *   why this member may no longer open the project, or ""; it throws when it cannot tell
 */
function createPageViewLinks({ clock = Date.now, viewerRefusal }) {
  /** @type {Map<string, PageViewLink>} */
  const links = new Map();

  function lapsed(link, at) {
    return at - link.usedAt > IDLE_MS || at - link.createdAt > LIFETIME_MS;
  }

  function sweep(at) {
    for (const [token, link] of links) {
      if (lapsed(link, at)) links.delete(token);
    }
    while (links.size >= MAX_LINKS) links.delete(links.keys().next().value);
  }

  /**
   * A new link to one page, for the member whose request passed the project access check just now.
   * @param {{ pagesRoot: string, slug: string, viewer: { id: string, name: string }, pageId: string, theme?: string }} input
   */
  function mint({ pagesRoot, slug, viewer, pageId, theme = "" }) {
    const at = clock();
    sweep(at);
    const token = randomBytes(32).toString("base64url");
    links.set(token, {
      pagesRoot,
      slug,
      viewer,
      pageId,
      theme: PAGE_THEMES.includes(theme) ? /** @type {"light" | "dark"} */ (theme) : "",
      createdAt: at,
      usedAt: at,
      checkedAt: at,
      allowed: Promise.resolve(true)
    });
    return { token, expiresAt: new Date(at + IDLE_MS).toISOString() };
  }

  /**
   * Whether the link's member may still open its project, asked again once the last answer is a minute old. A
   * refusal ends the link; an ask that cannot answer refuses this use only, and is asked again on the next.
   * @param {string} token
   * @param {PageViewLink} link
   * @param {number} at
   */
  function viewerAllowed(token, link, at) {
    if (at - link.checkedAt <= RECHECK_MS) return link.allowed;
    link.checkedAt = at;
    link.allowed = viewerRefusal(link.viewer, link.slug).then((refusal) => {
      if (!refusal) return true;
      if (links.get(token) === link) links.delete(token);
      return false;
    }, () => {
      link.checkedAt = -Infinity;
      return false;
    });
    return link.allowed;
  }

  /**
   * The link's page while the link lasts and its member may still open the project, which this use extends; null
   * otherwise.
   * @param {unknown} token
   * @returns {Promise<PageViewLink | null>}
   */
  async function use(token) {
    if (typeof token !== "string" || !VIEW_LINK_TOKEN_PATTERN.test(token)) return null;
    const link = links.get(token);
    if (!link) return null;
    const at = clock();
    if (lapsed(link, at)) {
      links.delete(token);
      return null;
    }
    if (!(await viewerAllowed(token, link, at))) return null;
    link.usedAt = at;
    return link;
  }

  /**
   * Ends every link to a page, when it is deleted.
   * @param {string} pagesRoot
   * @param {string} pageId
   */
  function revokePage(pagesRoot, pageId) {
    for (const [token, link] of links) {
      if (link.pagesRoot === pagesRoot && link.pageId === pageId) links.delete(token);
    }
  }

  return Object.freeze({
    mint,
    revokePage,
    use
  });
}

export { createPageViewLinks, PAGE_THEMES };
