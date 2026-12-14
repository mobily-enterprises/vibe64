// The event Pages publishes when a page gets a new version, is archived, restored or
// deleted: `{ projectSlug, pages: { pageId, version, action } }`, never the page's
// contents. It is Pages' own, so the project's other screens do not read again for it.
const VIBE64_PAGES_CHANGED_EVENT = "vibe64.pages.changed";

/**
 * Whether a Pages changed event announces a change to this project's pages,
 * or to this one page when `pageId` names it.
 * @param {unknown} payload
 * @param {string} projectSlug
 * @param {string} [pageId]
 */
function pagesChangedPayloadMatches(payload, projectSlug, pageId = "") {
  const pages = payload?.pages;
  if (!pages || typeof pages !== "object" || !pages.pageId) return false;
  if (!projectSlug || payload.projectSlug !== projectSlug) return false;
  return !pageId || pages.pageId === pageId;
}

export { VIBE64_PAGES_CHANGED_EVENT, pagesChangedPayloadMatches };
