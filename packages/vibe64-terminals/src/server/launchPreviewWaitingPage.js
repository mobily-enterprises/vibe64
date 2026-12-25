// The pages a Preview answers while it has no app to show, in one design: the starting page while its app starts or
// restarts, the waking page while a sleeping Preview someone opened wakes, and the page a Preview, asleep or running,
// refuses a page load without its access with, which says to open it from the editor (launchPreviewForwarding.js).
//
// Each is one HTML document with nothing fetched: its style, its mark (a moon turning sun inside a breathing ring) and
// its script are inline, in light and dark, still under reduced motion, and its words sit in a polite live region.
//
// Each page's checks of its own address carry PREVIEW_CHECK_HEADER, so they are no page load (requestIsPageLoad) even
// from a browser that names no Sec-Fetch-Dest: a plain-HTTP origin, or an older Safari.
//
// The starting page asks for its own address once a second and reloads when the answer is no longer 503, so it stays
// still until then; a redirect stays unfollowed: one to another origin would read as a network error, and it is an
// answer. Its words move on by time as the waking page's do: after SLOW_AFTER_SECONDS it says it is still starting,
// after FAILED_AFTER_SECONDS that the app may have stopped, with Try again, and it keeps asking. The waking page
// keeps the waking protocol: every WAKING_POLL_MS it asks for its own address; while the answer carries
// PREVIEW_WAKING_HEADER it stays, and an answer whose root says `data-state="failed"` is a wake that failed,
// which it shows with Try again and stops asking; the first answer without the header below 500 is the Preview, and
// it reloads into it; a failed request, or a 5xx without the header, is asked again. It asks nothing while the tab is
// hidden. Its words move on by time: after SLOW_AFTER_SECONDS it says it is still waking, after FAILED_AFTER_SECONDS
// it says so plainly and offers Try again.

/** The header every waking answer carries, naming what wakes; an answer without it is the Preview itself. */
const PREVIEW_WAKING_HEADER = "X-Vibe64-Waking";
const PREVIEW_WAKING_STAGE = "preview";
/** The header a waiting page's check of its own address carries: someone's page load never does. */
const PREVIEW_CHECK_HEADER = "X-Vibe64-Preview-Check";
const CHECK_HEADERS = `{ Accept: "text/html", ${JSON.stringify(PREVIEW_CHECK_HEADER)}: "1" }`;

const STARTING_HEADING = "Starting preview.";
const STARTING_DETAIL = "This page carries on by itself once it is ready.";
const STARTING_SLOW_DETAIL = "Still starting. Big apps can take a minute.";
const STARTING_LATE_DETAIL = "The app may have stopped. Look at its output in the editor's Preview, or try again.";
const WAKING_DETAIL = "This takes a few seconds. This page carries on by itself.";
const SLOW_DETAIL = "Still waking. Big apps can take a minute.";
const LATE_HEADING = "This is taking longer than it should.";
const LATE_DETAIL = "It may still be on its way. Keep this page open, or try again.";
const WAKE_FAILED_HEADING = "This Preview could not wake up.";
const WAKE_FAILED_DETAIL = "Try again, or start it from the editor's Preview.";
const OPEN_FROM_EDITOR_HEADING = "Open this Preview from the editor";
const OPEN_FROM_EDITOR_DETAIL = "This Preview is asleep, and this browser has no access to it. Opening it from the editor wakes it.";
const OPEN_FROM_EDITOR_AWAKE_DETAIL = "This browser has no access to this Preview. Opening it from the editor lets it in.";
const WAKING_POLL_MS = 1500;
const SLOW_AFTER_SECONDS = 45;
const FAILED_AFTER_SECONDS = 300;

const HTML_ESCAPES = Object.freeze({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" });

/** @param {unknown} text */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/gu, (character) => HTML_ESCAPES[character]);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f1ea;--glow:#e6ecf8;--card:#fff;--ink:#1c2230;--muted:#4b5467;--line:#e3e6ee;--accent:#3446c9;--on-accent:#fff;--moon:#8d97b5;--sun:#e9a21b}
@media (prefers-color-scheme:dark){:root{--bg:#0e121b;--glow:#1a2135;--card:#171c29;--ink:#eef1f7;--muted:#b3bbcc;--line:#2a3142;--accent:#a9b6ff;--on-accent:#0e121b;--moon:#c3cbe2;--sun:#f6bd45}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:grid;place-items:center;padding:1rem;background:radial-gradient(ellipse at 50% 30%,var(--glow),var(--bg) 70%) var(--bg);color:var(--ink);font:400 1rem/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(100%,26rem);padding:2.5rem 1.75rem 2rem;border:1px solid var(--line);border-radius:1.5rem;background:var(--card);box-shadow:0 1px 2px rgb(16 24 40 / .04),0 12px 32px -12px rgb(16 24 40 / .16);text-align:center}
.mark{display:block;width:6rem;height:6rem;margin:0 auto 1.5rem}
.ring{fill:none;stroke:var(--accent);stroke-width:1.5;opacity:.45;transform-box:fill-box;transform-origin:center;animation:breathe 4.8s ease-in-out infinite alternate}
.body{fill:var(--moon);animation:glow 7s ease-in-out infinite alternate}
.shade{animation:rise 7s ease-in-out infinite alternate}
.rays{stroke:var(--sun);stroke-width:2.5;stroke-linecap:round;opacity:0;animation:shine 7s ease-in-out infinite alternate}
h1{margin:0 0 .5rem;font-size:1.375rem;font-weight:600;line-height:1.3;letter-spacing:-.01em;overflow-wrap:anywhere}
p{margin:0;color:var(--muted);overflow-wrap:anywhere}
.progress{height:3px;margin:1.75rem auto 0;width:min(100%,14rem);border-radius:3px;background:var(--line);overflow:hidden}
.progress span{display:block;height:100%;background:var(--accent);transform:scaleX(.02);transform-origin:left;animation:fill var(--fill) cubic-bezier(.1,.6,.3,1) forwards}
[data-state="failed"] .progress{display:none}
button,.action{margin-top:1.5rem;min-height:2.75rem;padding:.625rem 1.5rem;border:0;border-radius:999px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:600;cursor:pointer}
.action{display:inline-block;text-decoration:none}
button:focus-visible,.action:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
[data-state="refused"] *{animation:none!important}
button[hidden]{display:none}
@keyframes breathe{from{transform:scale(.9);opacity:.25}to{transform:scale(1);opacity:.6}}
@keyframes glow{from{fill:var(--moon)}to{fill:var(--sun)}}
@keyframes rise{from{transform:translate(0,0)}to{transform:translate(30px,-30px)}}
@keyframes shine{from{opacity:0}to{opacity:1}}
@keyframes fill{to{transform:scaleX(1)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.ring{opacity:.45}.body{fill:var(--sun)}.shade{transform:translate(30px,-30px)}.rays{opacity:1}.progress span{display:none}}
`;

// Eight short rays around the mark's body, drawn once.
const RAYS = Array.from({ length: 8 }, (_, index) => {
  const angle = (index * Math.PI) / 4;
  const point = (radius) => [48 + radius * Math.cos(angle), 48 + radius * Math.sin(angle)].map((value) => value.toFixed(2));
  const [x1, y1] = point(25);
  const [x2, y2] = point(31);
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
}).join("");

const MARK = `<svg class="mark" viewBox="0 0 96 96" aria-hidden="true" focusable="false"><defs><mask id="crescent"><rect width="96" height="96" fill="#fff"/><circle class="shade" cx="58" cy="40" r="17" fill="#000"/></mask></defs><circle class="ring" cx="48" cy="48" r="44"/><g class="rays">${RAYS}</g><circle class="body" cx="48" cy="48" r="18" mask="url(#crescent)"/></svg>`;

// SETTINGS is replaced by its JSON, which holds only numbers and this module's own words.
const STARTING_SCRIPT = `(() => {
  "use strict";
  const settings = SETTINGS;
  const heading = document.getElementById("waiting-heading");
  const detail = document.getElementById("waiting-detail");
  const retry = document.getElementById("waiting-retry");
  const words = { heading: heading.textContent, detail: detail.textContent };
  const show = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const render = () => {
    const seconds = performance.now() / 1000;
    const late = seconds >= settings.lateAfterSeconds;
    show(heading, late ? settings.lateHeading : words.heading);
    show(detail, late ? settings.lateDetail : seconds >= settings.slowAfterSeconds ? settings.slowDetail : words.detail);
    retry.hidden = !late;
  };
  const wait = () => { render(); setTimeout(check, 1000); };
  const check = () => fetch(location.href, {
    cache: "no-store",
    headers: ${CHECK_HEADERS},
    redirect: "manual"
  }).then((response) => response.status === 503 ? wait() : location.reload(), wait);
  retry.addEventListener("click", () => location.reload());
  wait();
})();`;

// SETTINGS is replaced by its JSON, which holds only numbers and this module's own words.
const WAKING_SCRIPT = `(() => {
  "use strict";
  const settings = SETTINGS;
  const heading = document.getElementById("waiting-heading");
  const detail = document.getElementById("waiting-detail");
  const retry = document.getElementById("waiting-retry");
  const words = { heading: heading.textContent, detail: detail.textContent };
  let failed = document.documentElement.getAttribute("data-state") === "failed";
  let timer = null;
  let polling = false;
  let reloading = false;
  const show = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const render = () => {
    const seconds = performance.now() / 1000;
    const late = seconds >= settings.failedAfterSeconds;
    show(heading, failed ? settings.failedHeading : late ? settings.lateHeading : words.heading);
    show(detail, failed ? settings.failedDetail : late ? settings.lateDetail
      : seconds >= settings.slowAfterSeconds ? settings.slowDetail : words.detail);
    retry.hidden = !failed && !late;
  };
  const schedule = () => {
    if (timer === null && !polling && !reloading && !failed && document.visibilityState !== "hidden") {
      timer = setTimeout(poll, settings.pollMs);
    }
  };
  async function poll() {
    timer = null;
    polling = true;
    try {
      const answer = await fetch(location.href, { method: "GET", cache: "no-store", headers: ${CHECK_HEADERS} });
      if (answer.headers.get(settings.header)) {
        failed = /<html[^>]* data-state="failed"/.test(await answer.text());
      } else if (answer.status < 500) {
        reloading = true;
        location.reload();
        return;
      }
    } catch {
      // The Preview is still waking: ask again.
    } finally {
      polling = false;
    }
    render();
    schedule();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      clearTimeout(timer);
      timer = null;
      return;
    }
    render();
    schedule();
  });
  retry.addEventListener("click", () => location.reload());
  render();
  schedule();
})();`;

/**
 * One waiting page: its words escaped, its script as given. `state` "failed" is a wake that failed; "refused" is a page
 * that waits for nothing: still, with no progress line and no script, and `link` its one action.
 * @param {{ title: string, heading: string, detail: string, state?: "" | "failed" | "refused", retry?: boolean,
 *   link?: { href: string, label: string } | null, script?: string }} page
 */
function previewWaitingPageHtml({ title, heading, detail, state = "", retry = false, link = null, script = "" }) {
  const progress = state === "refused" ? "" : '<div class="progress" aria-hidden="true"><span></span></div>\n';
  const retryButton = retry ? `<button id="waiting-retry" type="button"${state === "failed" ? "" : " hidden"}>Try again</button>\n` : "";
  const action = link ? `<a class="action" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>\n` : "";
  return `<!doctype html>
<html lang="en"${state ? ` data-state="${state}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main style="--fill:${FAILED_AFTER_SECONDS}s">
${MARK}
<div role="status" aria-live="polite">
<h1 id="waiting-heading">${escapeHtml(heading)}</h1>
<p id="waiting-detail">${escapeHtml(detail)}</p>
</div>
${progress}${retryButton}${action}</main>
${script ? `<script>${script}</script>\n` : ""}</body>
</html>
`;
}

/**
 * What a page request gets while the app can't be reached, such as while it starts or in the gap of a development
 * server's restart. The editor requests the frame only when Preview becomes ready, so nothing else would replace this
 * page: it checks its own address once a second and reloads when the answer is no longer this 503. An app that went
 * away for good is told by time: the page says it is slow, then that the app may have stopped, with Try again.
 */
function previewStartingHtml() {
  const settings = {
    lateAfterSeconds: FAILED_AFTER_SECONDS,
    lateDetail: STARTING_LATE_DETAIL,
    lateHeading: LATE_HEADING,
    slowAfterSeconds: SLOW_AFTER_SECONDS,
    slowDetail: STARTING_SLOW_DETAIL
  };
  return previewWaitingPageHtml({
    detail: STARTING_DETAIL,
    heading: STARTING_HEADING,
    retry: true,
    script: STARTING_SCRIPT.replace("SETTINGS", () => JSON.stringify(settings)),
    title: "Starting preview"
  });
}

/**
 * What a page load of a sleeping Preview gets while it wakes, or, `failed`, once its wake failed: the waking page,
 * whose answers carry PREVIEW_WAKING_HEADER. `label` is the Preview's name, from the project.
 * @param {{ label?: string, failed?: boolean }} [options]
 */
function previewWakingHtml({ label = "", failed = false } = {}) {
  const heading = `Waking up ${String(label || "").trim() || "the Preview"}`;
  const settings = {
    failedAfterSeconds: FAILED_AFTER_SECONDS,
    failedDetail: WAKE_FAILED_DETAIL,
    failedHeading: WAKE_FAILED_HEADING,
    header: PREVIEW_WAKING_HEADER,
    lateDetail: LATE_DETAIL,
    lateHeading: LATE_HEADING,
    pollMs: WAKING_POLL_MS,
    slowAfterSeconds: SLOW_AFTER_SECONDS,
    slowDetail: SLOW_DETAIL
  };
  return previewWaitingPageHtml({
    detail: failed ? WAKE_FAILED_DETAIL : WAKING_DETAIL,
    heading: failed ? WAKE_FAILED_HEADING : heading,
    retry: true,
    script: WAKING_SCRIPT.replace("SETTINGS", () => JSON.stringify(settings)),
    state: failed ? "failed" : "",
    title: heading
  });
}

/**
 * What a page load without a Preview's access gets: the way in, which is the editor that shows the Preview, linked
 * when the Preview knows its origin (`editorOrigin`). It waits for nothing and wakes nothing. A sleeping Preview's
 * says opening it wakes it; a running one's (`asleep` false) says only that this browser has no access.
 * @param {{ editorOrigin?: string, asleep?: boolean }} [options]
 */
function previewOpenFromEditorHtml({ editorOrigin = "", asleep = true } = {}) {
  return previewWaitingPageHtml({
    detail: asleep ? OPEN_FROM_EDITOR_DETAIL : OPEN_FROM_EDITOR_AWAKE_DETAIL,
    heading: OPEN_FROM_EDITOR_HEADING,
    link: editorOrigin ? { href: `${editorOrigin}/`, label: "Open the editor" } : null,
    state: "refused",
    title: OPEN_FROM_EDITOR_HEADING
  });
}

export {
  PREVIEW_CHECK_HEADER,
  PREVIEW_WAKING_HEADER,
  PREVIEW_WAKING_STAGE,
  previewOpenFromEditorHtml,
  previewStartingHtml,
  previewWakingHtml
};
