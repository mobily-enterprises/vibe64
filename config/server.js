export const config = {
  realtime: {
    // Every WebSocket route of the editor's own (its terminals, the browser loan, the browser lifecycle) is under /api,
    // served by @fastify/websocket's 'upgrade' listener. Realtime recognises that listener by its name and source, which
    // the release's minified bundle renames: undeclared, it took it for an application listener with no path and the
    // released server failed to start.
    upgradePaths: ["/api"]
  },
  securityHeaders: {
    // The editor's own hook (@local/vibe64-core/server/editorFraming) is the one writer of its framing headers and of
    // its Content-Security-Policy, object-src 'none'; base-uri 'self'; frame-ancestors 'self': it merges frame-ancestors
    // into a route's own policy, adds X-Frame-Options and leaves the Pages viewer framed.
    frameAncestors: false,
    // No endpoint receives its reports, so a report-only policy would only log console messages on every load, for
    // the page's inline start-up scripts and every Preview frame among others. An enforced script-src waits for the
    // training visual player's blob: module frame to move to an origin or route of its own (editorFraming.js).
    contentSecurityPolicy: { mode: "off" },
    // A year of HTTPS for the editor's own host name only: no includeSubDomains, as each Preview is a name below it,
    // and no preload.
    strictTransportSecurity: "max-age=31536000"
  }
};
