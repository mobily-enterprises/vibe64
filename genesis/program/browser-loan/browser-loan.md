# Lent browser

A person can lend their own Chrome to one session's AI for a while, so it can use a real browser signed in as them,
with the person watching. The Vibe64 browser extension lends the tabs of one purple "Vibe64" tab group over a socket
to the editor, and the session's AI drives them with `vibe64-helper browser`. The loan is the editor's alone, in
memory; the extension enforces the per-site prompts, the confirmations, the CDP allowlist and the lender's site lists
in the browser. Who may lend, for how long, and which editor addresses the extension pairs with are the host's two
hooks; everything else is the same in every editor.

## Sources

- Main: `packages/vibe64-browser-loan/src/server/browserLoan.js`
- `packages/vibe64-browser-loan/src/server/lenderPolicy.js`
- `packages/vibe64-browser-loan/src/server/browserLoanRelay.js`
- `packages/vibe64-browser-loan/src/server/browserSiteLists.js`
- `packages/vibe64-browser-loan/src/server/browserCommandGroup.js`
- `packages/vibe64-browser-loan/src/server/browserLoanActions.js`
- `packages/vibe64-browser-loan/src/server/browserLoanRoutes.js`
- `packages/vibe64-browser-loan/src/server/browserExtensionZip.js`
- `packages/vibe64-browser-loan/src/server/Vibe64BrowserLoanFeature.js`
- `packages/vibe64-browser-loan/src/shared/browserExtension.js`
- `packages/vibe64-browser-loan/src/client/useBrowserLoan.js`
- `packages/vibe64-browser-loan/src/client/BrowserLoanSwitch.vue`
- `packages/vibe64-browser-loan/src/client/BrowserLoanBanner.vue`
- `packages/vibe64-browser-loan/src/client/BrowserExtensionSettings.vue`
- `packages/vibe64-browser-loan/extension/manifest.json`
- `packages/vibe64-browser-loan/extension/background.js`
- `packages/vibe64-browser-loan/extension/permissions.js`
- `packages/vibe64-browser-loan/extension/protocol.js`
- `packages/vibe64-browser-loan/extension/popup.js`
- `packages/vibe64-browser-loan/extension/options.js`
- `packages/vibe64-browser-loan/extension/prompt.js`
- `packages/vibe64-browser-loan/bin/pack-extension.mjs`
- `packages/vibe64-terminals/src/server/serviceHostSlots.js`
- `src/pages/app/project/[slug].vue`
- `src/components/studio/Vibe64AuthSettingsButton.vue`
- `server/lib/localAccess.js`
- `tooling/release/runtime-package.mjs`
- `docs/colleague-usage/browser-loan.md`

## Public contract

- **The host's two hooks.** A host composition may provide two optional capabilities, and nothing else of the loan is
  the host's:
  - `vibe64.browser-loan.lender-policy` (`BROWSER_LOAN_LENDER_POLICY_TOKEN`, `@local/vibe64-browser-loan/server/lender-policy`):
    `{ admit, durations }`. `admit({ operation, request, vibe64User, context })` answers the lender, `{ username,
    displayName }`, or throws an AppError saying why not; `operation` is `"lend"`, `"stop"`, `"status"` or
    `"site-lists"`, so a host can ask more of one than of another (a recent sign-in only to lend). `durations` are the
    lengths offered, whole minutes up to 35791 (the longest a timer waits, about 24.8 days) and optionally
    `"until-stopped"` (`UNTIL_STOPPED`). The feature refuses at setup a policy without `admit` or without such lengths
    (`assertLenderPolicy`).
  - `vibe64.browser-loan.editor-origins` (`BROWSER_EXTENSION_EDITOR_ORIGINS_TOKEN`,
    `@local/vibe64-browser-loan/server/extension-download`): an array of Chrome match patterns of the host's own
    editors (`http` or `https`, a host whose first label may be `*`, any path), such as `https://*.example.studio/*`,
    which the extension's download adds to its manifest's `externally_connectable.matches`; a value that is not such
    an array is refused at setup (`assertEditorOrigins`). A host's store pack passes the same patterns to the packer.
- **The local editor's rule.** Without a lender policy, `createLocalLenderPolicy` applies: Colleague or an automation
  (`context.colleague`, `context.channel === "automation"`) is refused (`403 vibe64_browser_owner_page_required`);
  a user the host's action context supplies must be its owner (`403 vibe64_owner_required`) and is the lender;
  otherwise only a request from this computer (`isLocalStudioRequest`) is admitted, for every operation (`403
  vibe64_browser_local_request_required`), and the lender is the editor's own account (`currentActorUser()`), the
  actor this person's helper requests carry, so the driver rule below holds. It offers 15, 30 or 60 minutes or until
  stopped. Without editor origins, the extension pairs only with the editor on this computer.
- **Who.** No loan action is an assistant tool, so the action policy refuses Colleague every one of them. Status,
  Lend and Stop are project operations of the project in the path; where the loan is, the site lists and the download
  are workspace operations. The lender policy alone decides who lends, stops, reads where the loan is and reads or
  writes the site lists. Anyone who can open the project reads one session's state (`vibe64.browser-loan.status`,
  `GET /api/vibe64/projects/:slug/browser-loan?sessionId=`): `active`, `lentByName`, `endsAt` (`null` for a loan
  until stopped), `connected`, the newest command (`op`, CDP `method`, `at`) and `canLend`, which is whether the
  policy admits this person for `status`. The lender's view also carries `durations`, the loan's `projectSlug`,
  `sessionId` and `startedAt`, the `elsewhere` loan when another session holds it, and the last ending's reason. The
  pairing code and its hash are never in any view.
- **Lend.** `vibe64.browser-loan.lend`, `POST /api/vibe64/projects/:slug/browser-loan` with `{ sessionId, minutes }`,
  `minutes` a whole number or `"until-stopped"`. The action's input check comes first: a session id that is not one by
  public's session rule, or `minutes` of another kind, is refused before anything else (`ACTION_VALIDATION_FAILED`);
  the loan's own `400 vibe64_browser_session_invalid` guards only a direct caller. Then the editor's socket address is
  worked out (`400 vibe64_browser_host_unknown` when the request's host is not a plain host and port), the policy
  admits the lender, and `minutes` must be one of the policy's `durations` (`400 vibe64_browser_minutes_invalid`, its
  sentence naming them). One loan holds at a time: `409
  vibe64_browser_already_lent` for this session, `409 vibe64_browser_lent_elsewhere` for another. It answers, this
  once, `{ loan, pairingCode, socketUrl, extensionIds }`: a random one-time code, the editor's own
  `<scheme>://<host>/api/vibe64/browser-loan/socket` (`ws` only when the request came over plain HTTP to a loopback
  host, else `wss`) and the extension IDs the page sends `{ type: "pair", socketUrl, code }` to through
  `chrome.runtime.sendMessage`. A loan until stopped has no end time and no timer.
- **Pairing.** Only a page the extension's manifest lists (`externally_connectable.matches`: in this repository's
  manifest the local editor, `http://localhost/*` and `http://127.0.0.1/*`, plus a host's editor origins) can message
  the extension. A pattern's `*.` stands for exactly one label; Chrome's matching ignores the port, so a page over
  HTTPS counts only on its default port and a page over plain HTTP only on a loopback host, on any port; and the
  socket must be on the page's own host and port (else `refused-host`). The extension answers at once `{ ok: true, pending: true }`, then asks in its own window "Lend this
  browser to <host>?" (Allow or Decline; closing it declines, `declined`) and only then opens the socket; a second
  pairing while one is lent or pairing is `already-lent`. The page waits up to 20 s for that answer, follows the
  loan's `connected` and closes its dialog when it turns true, and says each refusal as a sentence; with no answer it
  shows the address and code to paste into the extension's popup, which pairs with any `wss://` address (`ws://` only
  on a loopback host) after the same question. While the extension asks, the dialog also offers **Pair by pasting**
  and **Stop**; it stays open while it shows the code. The code lives only in the page that lent: until the extension
  connects, that page's banner offers the lender **Pair by pasting**, which opens the dialog on the code again. A
  socket that sends no `ready` within 15 s of the person allowing it, or a `ready` without an `endsAt` key holding a
  valid date or `null` (no end, by the host's policy), fails the pairing with a reason the popup shows, with Cancel
  meanwhile.
- **Stop.** `vibe64.browser-loan.stop`, `POST /api/vibe64/projects/:slug/browser-loan/stop` with `{ sessionId }`;
  `404 vibe64_browser_not_lent` when the loan is not this session's. The extension's popup Stop, and closing the
  group's last tab, send the extension's `stop`, which ends the loan as `stopped` too. `vibe64.browser-loan.current`,
  `GET /api/vibe64/browser-loan`, shows the lender where the loan is, wherever they look from, for Your browser's Stop.
- **Ending.** The loan ends (`stopped`, `expired`, `disconnected`, `session-archived`, `signed-out`, `editor-restart`)
  when the sign-in that lent it ends, where the host's lender policy holds it to one (the lender's `whileSignedIn(end)`,
  `lenderPolicy.js`; a loan that ends first releases it, and one whose sign-in is already gone answers
  `401 vibe64_browser_signed_out`), at its time if
  it has one (the editor's timer, and the extension's own alarm at `endsAt`), at Stop from either side, when the
  extension's socket closes or stops answering pings for 45 s, when the session it is lent to is archived (a public
  `session` change of that project and session), and when the editor shuts down, paired or not; a new editor starts
  with none. Every change is published to the session's viewers' realtime room as `vibe64.session.browser-loan`
  (`BROWSER_LOAN_CHANGED_EVENT`), on which the banner reads the loan again; the relay fails waiting commands, sends
  `end` and closes the socket; the extension detaches the debugger, declines open prompts, forgets the lender's lists
  and renames the group "Vibe64 (ended)". A restarted extension worker finds its stored loan, detaches its tabs and
  marks the group ended.
- **Socket.** `GET /api/vibe64/browser-loan/socket` (`BROWSER_LOAN_SOCKET_PATH`), a WebSocket outside the page's
  sign-in or access key: the local editor's access gate lets this one upgrade path through, and a host's sign-in gate
  does the same. The upgrade is refused (`403 vibe64_browser_origin_refused`) unless its origin is one of the
  extension's IDs (the extension's own `EXTENSION_IDS`). A socket is accepted only while a loan waits to pair, else
  closed with 4403; at most 4 wait at once, and a fifth takes the place of the oldest, which is closed with 4408, so
  silent sockets cannot keep the lender's browser out. Its first message must be `hello` with the code within 3 s
  (4408). An extension below protocol major 1 is closed with 4426 ("Download the Vibe64 browser extension again.",
  which the popup shows), a wrong, reused or late code or a second browser with 4403. A paired browser gets `ready`
  with the loan's `endsAt`, `project`, `workspace` (the editor host it reached) and the lender's site lists with
  their asking switch (read again if a save came meanwhile; an unreadable lists file ends the loan instead), and later
  `site-lists` whenever the lender saves them. The extension sends a `keepalive` every 20 s, which the relay ignores.
- **Commands.** A command goes to the browser only for the loan the command group found for its session (by loan
  id), at most four in the browser and 32 queued (`429 vibe64_browser_busy`), each with its time limit (30 s by
  default, at most 120 s). The browser saying `asking` restarts that command's limit at 120 s, once only. A command
  that times out (`504 vibe64_browser_timed_out`) or whose caller goes away (`499 vibe64_browser_cancelled`) leaves
  the queue or is `cancel`led in the browser, which drops it, declines a prompt only it waited on, and never sends its
  result. Socket frames are at most 1 MiB (the editor's socket server, `server/lib/editorSockets.js`, closes on a
  larger one, ending the loan); a larger result comes as ordered `result-part` frames of at most 768 KiB, joined to
  at most 16 MiB (more fails only that command,
  `409 vibe64_browser_failed`, and `cancel`s it in the browser; the loan stays; too many, empty or out-of-order parts
  fail only that command too). A browser refusal comes back as `vibe64_browser_<reason>` with its sentence.
- **Helper command.** `vibe64-helper browser [--timeout <seconds>] <command>`, one of vibe64-helper's own groups
  (registered with Terminals' `registerBuiltInHelperCommandGroup`), acts for the session the session control
  admitted, never one it names: `status`, `tabs`, `open <url>`, `navigate <tabId> <url>`, `close <tabId>`, `eval
  <tabId> <js | --file path>`, `screenshot <tabId> -` (the PNG to standard output) or `screenshot <tabId> <file>`,
  and `cdp <tabId> <Domain.method> [json | --file path]`. Addresses are http or https only. Every command but `status`
  runs only when the session's latest request was sent by the person who lent the browser (`status` says whose loan
  it is, and until when or until they stop it, either way). The loan and that rule are checked before any file is
  touched; then a `cdp` method the extension would refuse (its own `cdpRefusal`) is refused with 77 before it is
  sent. A `--file`'s folder is checked where it really is to be the session's source or TMPDIR or inside one before
  the file is opened (`O_NOCTTY`, never blocking), then the open file again (`/proc/self/fd`), and read up to 64 KiB;
  a file outside and a missing file get the same sentence. A screenshot's folder is opened without following a link,
  checked the same way, and the file written into it by atomic rename through that folder's descriptor; a write that
  fails is a sentence naming the path given. Output is cut at 256 KiB with a note. It exits 77 when no loan is this
  session's, the browser is not connected, another person sent the request, the method is refused, or the browser
  refused (a declined step says it is the lender's answer); 124 at the time limit; 2 for misuse, including a file
  outside the session's folders or one that cannot be written; 1 when the browser's answer is not what the command
  expects.
- **In the browser.** A command reaches only a tab in the loan's group (`not-in-group`); a tab dragged in is shared
  and one dragged out is detached at once. The lender's block list always wins (`blocked-site`); a non-empty allow
  list limits the AI to its sites (`not-allowed-site`); otherwise, while asking is on, the first action on a site asks
  the person to allow once, always allow (kept only in this browser profile, per editor host, removable in the
  extension's settings) or decline (`declined`). With asking switched off, the lists alone decide and no per-site
  question comes. The lists are checked again after the person answers, and a tab is read again after any prompt and
  re-checked if its sites changed. `navigate`, `open` and `cdp Page.navigate` are checked by where they go. A blank
  tab takes only `tabs`, `screenshot`, `close` and a checked navigation; a page that is not a web page takes only
  `close`. Every prompt declines itself after 110 s, before the relay gives up.
- **Confirmations.** Whatever the asking switch says, and even on an always-allowed site, a fresh Allow-or-Decline
  window asks before: acting on an authorization page (OAuth authorize and consent paths, Google, Microsoft and
  `login.live.com` sign-in for an app, and the GitHub, Microsoft and Google device-login pages) with `eval`,
  `Input.*`, `Runtime.evaluate`, `Runtime.callFunctionOn` or a DOM change; typing (`Input.insertText`,
  `Input.imeSetComposition`, a key event with text) into a focused field that is sensitive, or setting a sensitive
  node's `value` attribute; and a script (`eval`, `Runtime.evaluate`, `Runtime.callFunctionOn`) whose text looks like
  it writes a value (best effort) whenever the page has any sensitive field. A field is sensitive by type `password`,
  an autocomplete of a password, one-time code or `cc-*`, a name or id naming a card, CVV/CVC, IBAN, password,
  passcode, card number or security code, or the whole word pin, otp or ssn; a focused frame the extension cannot
  read into (a cross-origin payment field) counts as sensitive, and so does a probe that fails. The probes run in an
  isolated world the page's scripts cannot redefine. A download from the group asks too: one whose address a group
  tab shows, a `blob:` of a group tab's site, one whose referrer is a group tab's page or site, or one with no
  referrer while a group tab shows a web page; a declined one is cancelled, and other downloads are left alone. The
  confirmations read every page the tab shows or is still loading, so a navigation in flight (right after `open` or
  `navigate`) is judged by where it goes, and typing into a tab that is loading another page asks, its field not yet
  known. If the tab changed sites while the person was asked, or a command that acts on the page or types would land
  on a page the tab neither showed nor was loading when it was checked, the command is refused.
- **What the AI cannot reach.** CDP is an allowlist (the extension's `CDP_ALLOWED`): `Input.*`, `DOM.*` except
  `DOM.setFileInputFiles`, `DOMSnapshot.*`, `Accessibility.*`, `CSS.get*`, `Runtime.evaluate`, `callFunctionOn`,
  `getProperties` and `releaseObject`, `Page.captureScreenshot`, `getLayoutMetrics`, `reload`, `navigate` and
  `getFrameTree`, and `Emulation.setDeviceMetricsOverride` and `clearDeviceMetricsOverride`; every other method is
  `refused-method`, and so are `Input.dispatchDragEvent` (no files dropped on a page), a key event whose `commands`
  copy, cut or paste or that presses Ctrl or Meta with C, V, X or Insert (or Shift+Insert), and a middle-button mouse
  press (the clipboard stays the person's). Parameters are narrowed too: `Page.reload` takes only `ignoreCache`, and
  `Runtime.evaluate` and `callFunctionOn` lose any `contextId`, `uniqueContextId` or `executionContextId`, so scripts
  run only in the page's main world; frames inside an allowed page, even other sites', are driven under that page's
  permission. So the AI cannot read the browser's cookie store, other sites' stored data, downloads settings, other
  tabs or the browser, use the clipboard, drop or upload files; but on a page it was allowed, a script it runs sees
  what that page's own scripts see (its readable cookies and storage included).
- **Site lists.** `vibe64.browser-loan.site-lists` and `.site-lists.write`, `GET` and `PUT
  /api/vibe64/browser-loan/site-lists` with `{ allow, block, askBeforeNewSites }`: each entry a host or `*.domain`,
  without scheme, path or port, lowercased and deduplicated, at most 200 a list (`400 vibe64_browser_site_invalid`
  naming the entry, `vibe64_browser_site_lists_too_long`); `askBeforeNewSites` is a required boolean like both lists (`400 vibe64_browser_site_lists_invalid` without it), and asking is on until
  the lender switches it off (with no file saved, or one saved before the switch existed, it reads as on). A read by
  someone the policy does not admit answers only `{ canLend: false }`. They are one `0600` file in the editor's private
  state (`<systemRoot>/editor-private/browser-loan/site-lists.json`, in a `0700` folder, written atomically), which no
  session, agent or Preview sees; an unreadable file is `500 vibe64_browser_site_lists_unreadable`. A save reaches a
  lent browser at once.
- **Screens.** The project page places the Lend my browser switch in its top bar (only for a person who `canLend`;
  the dialog's lengths are the status's `durations`, "Until I stop it" among them where offered) and the banner above
  the session ("Using <name>'s browser until 14:30", or, for a loan without an end, "until you stop it" to someone who
  `canLend` and "until <name> stops it" to anyone else, with whether the extension is connected, the newest command
  and, for the lender, **Stop**). A refusal `vibe64_browser_confirmation_required` with
  `details.signInUrl` shows **Confirm it's you**. **Your browser**, a tab of the account settings, shows the
  extension's download or store button, where the loan is with **Stop** (read when it opens, after its own Stop, when
  the realtime connection comes back, and on the loan's event, which reaches it only while the lent session is open in
  that page, since the event goes to that session's viewers), the **Ask me before the AI opens a new
  site** switch and the two lists, only after a successful read (a failed first read shows the error with Try again
  and no Save; a read again never overwrites edits not yet saved, and one that fails leaves the form as it is; of the
  loan reads, only the newest answer is shown). Someone the policy does not admit is told this account can't lend its
  browser here. A host places the same components where its own pages want them.
- **Download.** `vibe64.browser-loan.extension-download`, `GET /api/vibe64/browser-extension.zip`
  (`BROWSER_EXTENSION_DOWNLOAD_PATH`): the unpacked extension, zipped from the package's `extension/` folder at each
  request (deterministic), keeping its development key so Chrome gives it the ID the editor's page sends to, its
  manifest's matches being the committed ones and the host's editor origins. In the local editor a request from
  another computer is refused before any zip is made. Your browser offers **Add to Chrome** instead once
  `BROWSER_EXTENSION_STORE_URL` is set. `bin/pack-extension.mjs [--editor-origin <pattern>]... [--keep-key] <outDir>`
  makes the same zip from a checkout; without `--keep-key` it drops the key, as the Chrome Web Store requires. A
  release ships the `extension/` folder as files, never bundled.

## Implementation map

- `browserLoan.js` holds the one loan, its expiry timer (none until stopped), its end listeners and the banner's
  command updates (at most one a second, the last of a burst after); `pair(code)` checks the code and marks the loan
  paired. `lenderPolicy.js` holds the hook's token, its check and the local editor's rule.
- `browserLoanRelay.js` is the socket's admission, pairing, queue, cancels, pings and result parts;
  `browserLoanActions.js`'s `createBrowserLoanOperations` adds the socket address and extension IDs to Lend's answer;
  `browserLoanRoutes.js` registers the action routes and the socket route.
- `Vibe64BrowserLoanFeature.js` takes the two hooks, wires the loan, relay, site lists, the realtime publish, the
  archived-session listener and the `browser` helper group, and closes the relay at shutdown.
- `useBrowserLoan.js` reads the loan again on the realtime event, retries a failed read every 30 s (none with no
  session shown) and holds the Lend dialog's state, which the project page shares between the switch and the banner;
  `useBrowserExtension` is Your browser's state.
- In the extension, `background.js` is the loan, pairing (its editors are the manifest's matches), commands,
  confirmations and downloads; `permissions.js` the site prompts, the asking switch, always-allowed sites and the
  lender's lists; `protocol.js` the messages, CDP allowlist, sensitive fields and authorization pages, which the
  server imports from there.
