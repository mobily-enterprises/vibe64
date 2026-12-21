import { createSSRApp, effectScope, h, nextTick, ref } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme as vibe64Theme } from "../../src/theme/index.js";
import { icons } from "../../src/theme/icons.js";

// The star beside the message box is filled while anything is starred, with how many pages and files in Vuetify's
// badge at its corner, as the background tasks icon shows its count; until the stars are known it is the outline star
// with no badge, never "0". The real page stars and starred files state, over the test's own answers to their
// requests; the pages list inside the closed menu is stubbed.
const mocks = vi.hoisted(() => ({ request: vi.fn(), error: vi.fn() }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({ useUiFeedback: () => ({ error: mocks.error }) }));
vi.mock("@local/vibe64-pages/client", async () => ({
  usePageStars: (await import("../../packages/vibe64-pages/src/client/pageStars.js")).usePageStars,
  Vibe64StarredPagesList: { render: () => null }
}));
import { usePageStars } from "@local/vibe64-pages/client";
import Vibe64StarredMenu from "../../src/components/studio/vibe64-session/Vibe64StarredMenu.vue";
import { useVibe64StarredFiles } from "../../src/composables/useVibe64StarredFiles.js";

const scopes = [];
let slugs = 0;
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { while (scopes.length) scopes.pop().stop(); });

async function flush() { for (let i = 0; i < 8; i += 1) await nextTick(); }
const page = (id) => ({ id, title: `Page ${id}` });
const file = (path) => ({ path, available: true });

/**
 * A project of its own (page stars are shared per project), whose starred pages and files answer as given; a
 * missing answer never comes, as stars still loading.
 */
async function starred({ pages, files } = {}) {
  const projectSlug = `badge-${(slugs += 1)}`;
  mocks.request.mockImplementation((url, options = {}) => {
    if (/\/vibe64\/pages\/stars$/u.test(url)) return pages ? Promise.resolve({ ok: true, pages }) : new Promise(() => {});
    if (/\/source-editor\/stars$/u.test(url)) return files ? Promise.resolve({ ok: true, files }) : new Promise(() => {});
    if (/\/vibe64\/pages\/[^/]+\/star$/u.test(url)) return Promise.resolve({ ok: true, pages: options.body.starred ? pages : [] });
    return Promise.resolve({ ok: true });
  });
  const scope = effectScope();
  scopes.push(scope);
  const { bookmarks, pageStars } = scope.run(() => ({
    pageStars: usePageStars(projectSlug),
    bookmarks: useVibe64StarredFiles({ projectSlug, sessionId: ref("one"), sessionsApiPath: "/api/vibe64/sessions" })
  }));
  await flush();
  return { bookmarks, pageStars, projectSlug };
}

function render(props) {
  const view = createSSRApp({ render: () => h(Vibe64StarredMenu, props) });
  // The app's own Vuetify, so the icons are the app's.
  view.use(createVuetify({ ...createMaterialVuetifyOptions(vibe64Theme), ssr: true }));
  return renderToString(view);
}

/** The classes of the first element of `html` that is Vuetify's badge itself (class v-badge). */
function badgeClasses(html) {
  const lists = [...html.matchAll(/\sclass="([^"]*)"/gu)].map((match) => match[1].split(/\s+/u));
  return lists.find((classes) => classes.includes("v-badge")) || [];
}

/**
 * The trigger as rendered: its tag, what it holds, its icon and Vuetify's badge (its classes, whether it shows, and
 * its text).
 */
async function trigger(props) {
  const html = await render(props);
  const [, tag = "", inner = ""] = html.match(/(<button[^>]*starred-menu__trigger[^>]*>)([\s\S]*?)<\/button>/u) || [];
  const [, badgeTag = "", badgeText = ""] = inner.match(/(<span[^>]*class="[^"]*v-badge__badge[^"]*"[^>]*>)([\s\S]*?)<\/span>/u) || [];
  const icon = inner.includes(icons.starFilled) ? "$starFilled" : inner.includes(icons.star) ? "$star" : "";
  return {
    html,
    tag,
    inner,
    icon,
    label: tag.match(/\saria-label="([^"]*)"/u)?.[1],
    badge: {
      classes: badgeClasses(inner),
      tag: badgeTag,
      shown: Boolean(badgeTag) && !/display:\s*none/u.test(badgeTag),
      text: badgeText.replace(/<!--[\s\S]*?-->/gu, "").trim()
    }
  };
}

it("shows the outline star and no badge when nothing is starred", async () => {
  const { bookmarks, projectSlug } = await starred({ pages: [], files: [] });
  const view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$star");
  // The icon sits in the badge's place, ready for a count, which is hidden.
  expect(view.inner).toContain("v-badge");
  expect(view.badge.shown).toBe(false);
  expect(view.label).toBe("Starred (0)");
});

it("fills the star and counts starred pages and files together in the badge and the button's name", async () => {
  const { bookmarks, projectSlug } = await starred({ pages: [page("summary"), page("results")], files: [file("src/a.js")] });
  const view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$starFilled");
  expect(view.badge).toMatchObject({ shown: true, text: "3" });
  expect(view.badge.tag).toContain("bg-error");
  expect(view.badge.tag).toContain('aria-live="off"');
  // Material 3's large badge, as the background tasks icon's count is drawn (vibe64-m3.css).
  expect(view.badge.classes).toContain("v64-large-badge");
  expect(view.label).toBe("Starred (3)");
});

it("caps the badge at 99+", async () => {
  const files = Array.from({ length: 120 }, (_, index) => file(`src/${index}.js`));
  const { bookmarks, projectSlug } = await starred({ pages: [], files });
  const view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$starFilled");
  expect(view.badge).toMatchObject({ shown: true, text: "99+" });
  expect(view.label).toBe("Starred (120)");
});

it("goes back to the outline star without a badge when the last star is removed", async () => {
  const summary = page("summary");
  const { bookmarks, pageStars, projectSlug } = await starred({ pages: [summary], files: [] });
  let view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$starFilled");
  expect(view.badge).toMatchObject({ shown: true, text: "1" });

  // Unstarred elsewhere (the page's card), through the state every star shares.
  await pageStars.toggle(summary);
  view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$star");
  expect(view.inner).toContain("v-badge");
  expect(view.badge.shown).toBe(false);
  expect(view.label).toBe("Starred (0)");
});

it("shows no badge, and never 0, before the stars have loaded", async () => {
  const { bookmarks, pageStars, projectSlug } = await starred();
  expect([pageStars.loaded.value, bookmarks.loading.value]).toEqual([false, true]);
  const view = await trigger({ bookmarks, projectSlug });
  expect(view.icon).toBe("$star");
  expect(view.inner).toContain("v-badge");
  expect(view.badge.shown).toBe(false);
  expect(view.badge.text).not.toBe("0");
});

it("keeps the trigger's size and classes, with the badge inside the button rather than beside it", async () => {
  const { bookmarks, projectSlug } = await starred({ pages: [page("summary")], files: [file("src/a.js")] });
  const view = await trigger({ bookmarks, projectSlug });
  for (const name of ["starred-menu__trigger", "v-btn--icon", "v-btn--size-small", "v-btn--variant-text"]) {
    expect(view.tag).toContain(name);
  }
  expect(view.tag).toContain('title="Your starred pages and files"');
  expect(view.tag).toContain('aria-haspopup="dialog"');
  // The badge and its icon are the button's content: nothing beside the button takes room.
  expect(view.badge.shown).toBe(true);
  expect(view.inner).toMatch(/v-badge__wrapper[\s\S]*v-icon[\s\S]*v-badge__badge/u);
  const after = view.html.slice(view.html.indexOf(view.tag) + view.tag.length + view.inner.length);
  expect(after).not.toContain("v-badge");
});
