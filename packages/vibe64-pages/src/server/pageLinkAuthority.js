// What a host's sign-in lets through of Pages: a viewing link's files, and
// nothing else. The page's frame is sandboxed without allow-same-origin, so
// its documents have an opaque origin, and every request they make (the page's
// index.html from the frame host, and its stylesheets, scripts, data and
// images) carries no SameSite session cookie. A host that admits its API by
// that cookie would refuse each one, and the browser would show its blocked
// page in the page's frame. The viewing link is their whole authority
// (pageViewLinks.js): a random link a project member's request opens after the
// project access check, which names one page and lapses on its own. The frame
// host (/api/vibe64/pages/view/:token) is opened by the editor's frame or a tab
// of its own, both with the cookie, so it stays behind the sign-in.

const PAGE_FILES_ROUTE = "/api/vibe64/pages/files";
const PAGE_FILES_ROUTE_PATH = `${PAGE_FILES_ROUTE}/:token/*`;

/**
 * Whether the server routed this request to a viewing link's files: a GET or
 * HEAD whose matched route (Fastify's request.routeOptions.url, set once the
 * request is routed) is the files route. A path that merely looks like one
 * routes nowhere else, and is not one.
 * @param {{ method?: string, raw?: { method?: string }, routeOptions?: { url?: string } } | null | undefined} request
 */
function isPageFilesRequest(request) {
  const method = String(request?.method || request?.raw?.method || "").toUpperCase();
  return (method === "GET" || method === "HEAD") && request?.routeOptions?.url === PAGE_FILES_ROUTE_PATH;
}

export { isPageFilesRequest, PAGE_FILES_ROUTE, PAGE_FILES_ROUTE_PATH };
