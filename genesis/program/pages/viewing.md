# Viewing pages

A page opens beside the chat, in a new tab, or from a card in the chat, and it
always runs sandboxed: page content is untrusted.

## Sources

- Main: `packages/vibe64-pages/src/server/pageSandbox.js`
- `packages/vibe64-pages/src/server/pageViewLinks.js`
- `packages/vibe64-pages/src/server/pageLinkAuthority.js`
- `packages/vibe64-pages/src/server/pageStylesheet.js`
- `packages/vibe64-pages/src/server/registerRoutes.js`
- `packages/vibe64-pages/src/client/Vibe64PageViewer.vue`
- `packages/vibe64-pages/src/client/Vibe64PageLinkCards.vue`
- `src/pages/app/project/[slug]/dashboard/pages/[pageId].vue`
- `src/components/studio/vibe64-session/Vibe64ConversationLog.vue`
- `src/components/studio/vibe64-session/Vibe64EphemeralConversationMessages.vue`
- `src/components/studio/Vibe64DashboardShell.vue`

## Public contract

- `vibe64.pages.view.open` (`POST /api/app/:slug/vibe64/pages/:pageId/view`,
  `{ theme }`) passes the project access check and returns a viewing link,
  `/api/vibe64/pages/view/<token>`. A link names one page; it lapses after 15
  minutes without a request and after 4 hours in any case, ends when its page is
  deleted or the server restarts, and always shows the current version.
- The link's frame host (`GET /api/vibe64/pages/view/:token`) holds no script
  and one sandboxed frame of `GET /api/vibe64/pages/files/:token/*`. Both are
  served with a Content-Security-Policy `sandbox allow-scripts allow-forms
  allow-modals` (an opaque origin: no cookies, no reach into the Vibe64 window),
  `no-store`, `no-referrer` and `nosniff`, and both are framed on purpose, so
  they keep these headers: no `frame-ancestors` and no `X-Frame-Options`, which
  every other editor answer carries outside development (the frame host's
  opaque origin frames the files). A page's file reaches its viewer as the
  person's own bytes: it is sent as a stream, which the server's page hooks
  leave alone, so no tag naming the environment joins a page. The files'
  policy admits scripts, styles, images, fonts, media, connections and frames
  only from that link's own files, no workers, objects, form submissions or
  base changes, and the frame host lets its frame show only those files. A
  page therefore cannot read Vibe64's cookies, call Vibe64's API as the viewer,
  reach another page or project, or send anything to another address. Missing
  files, other paths, links and ended links answer 404 in plain text.
- A host that signs people in before its API lets a viewing link's files
  through without the sign-in, and nothing else of Pages:
  `@local/vibe64-pages/server/link-authority`'s `isPageFilesRequest(request)`
  is true for a GET or HEAD the server routed to `/api/vibe64/pages/files/:token/*`
  (Fastify's `request.routeOptions.url`). The page's frame and every request
  its documents make come from an opaque origin, so they carry no SameSite
  session cookie, and a sign-in that refused them would leave the frame on the
  browser's blocked page (the refusal's `frame-ancestors 'self'`). The link is
  their authority; the frame host, opened by the editor or a tab of its own
  with the cookie, stays behind the sign-in.
- `_vibe64/page.css` is Vibe64's stylesheet for pages: its colours as `--v64-*`
  custom properties, with a text colour and a tint for each status (done,
  running, waiting, attention, error, later, neutral), its font
  (`_vibe64/roboto.woff2`), the viewer's light or dark theme (the device setting
  in a tab without one), one readable 880px column with a 16px phone gutter on
  a soft background, styled headings, lists, code and tables, and components:
  header and subtitle, summary tiles, section titles with a right-aligned
  summary, cards and card lists, status pills, outlined tags, a done tick,
  callouts, progress bars, a scroll wrapper for wide tables, number alignment
  and inline SVG charts (`pageStylesheet.js`).
- Open shows the viewer in the Dashboard panel beside the chat, with the
  Dashboard menu hidden, the page's star, version and last update, a current
  page's refresh (its schedule, how it stands as in the Pages list, and Log), Reload, Versions
  (bring back a kept version), Archive or Restore, and Open in new tab, which
  gets its own viewing link and leaves the new tab no way back to Vibe64.
- While a page is open, the address is its link and nothing else
  (`/app/project/<slug>/dashboard/pages/<page id>`, `pageFromAppPath`), however
  it opened (the Pages list's title or Open, a chat card, the Starred menu,
  Back and Forward); bringing back a version, Archive and Restore keep it, as
  the viewer always shows the newest version, and All pages leaves it. No
  session or chat joins it, so a copied address opens the page in whoever opens
  it own session, with the Dashboard shown; a phone opened at it shows the page
  in front of the chat.
- Every page link in a main or temporary chat message, the AI's or a pasted
  one (a path or a full address on this Vibe64), shows as a card with the
  page's title and last update, its star, and Open shows it beside the chat. A
  main-chat card's Open, like a page opened from the Starred menu, also brings
  the project side forward on a phone (the chat's `project-attention`). A
  deleted page's card says so.
- The viewer shows a page it already knows (from the member's starred pages or
  a chat card) with its title at once, and takes the viewing link the chat's
  Starred menu asked for ahead (`stars.md`) instead of asking again, so the
  panel and its frame appear in the first render.
- An open viewer opens its page again when Pages' changed event
  announces a change to that page (`pagesChangedPayloadMatches` in
  `packages/vibe64-pages/src/shared/pagesChanged.js`) and whenever the live connection comes back,
  so it shows the newest version after a change it missed; only the latest
  opening shows its answer, so an older one arriving later never replaces it.
  Its frame loads again only for another page, version or theme, or on
  Reload: an opening that finds the version shown (a reconnect, an archive or
  restore) keeps the frame and what the person typed into it, and a failed
  opening keeps the frame with its error.
