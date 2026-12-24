import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SessionInfoPage from "../../src/pages/app/project/[slug]/dashboard/session/index.vue";

// Session info's Copy context and per-fact copy buttons, used as the person uses them: the button says Copied only
// when the text reached the clipboard, and a browser that refuses to copy says so on the page. Before the page is
// rendered, the test uses it through the handlers its buttons call, then reads what it shows.

const SESSION = { sessionId: "2026-08-17_01-02-03", status: "active" };

async function render(copyText, use) {
  const app = createSSRApp({ render: () => h(SessionInfoPage, { dashboardContext: { copyText, session: SESSION } }) });
  app.use(createVuetify({ ssr: true }));
  app.mixin({
    async serverPrefetch() {
      if (this.$.type === SessionInfoPage) await use(this.$.setupState);
    }
  });
  return text(await renderToString(app));
}
const text = (html) => html.replace(/<[^>]*>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ");

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

describe("Session info page copy", () => {
  it("says Copied once the context reached the clipboard", async () => {
    const copyText = vi.fn(async () => true);
    const shown = await render(copyText, (page) => page.copyAll());
    expect(copyText).toHaveBeenCalledWith(expect.stringContaining("2026-08-17_01-02-03"));
    expect(shown).toContain("Copied");
    expect(shown).not.toContain("This browser would not copy");
  });

  it("does not say Copied when the page wrote nothing to the clipboard", async () => {
    const shown = await render(vi.fn(async () => undefined), (page) => page.copyAll());
    expect(shown).toContain("Copy context");
    expect(shown).not.toContain("Copied");
  });

  it("tells the person when the browser refuses to copy the context", async () => {
    const shown = await render(vi.fn(async () => { throw new Error("Document is not focused."); }), (page) => page.copyAll());
    expect(shown).not.toContain("Copied");
    expect(shown).toContain("This browser would not copy");
  });

  it("tells the person when the browser refuses to copy one fact", async () => {
    const shown = await render(vi.fn(async () => { throw new Error("Clipboard API is unavailable."); }),
      (page) => page.copyFact(SESSION.sessionId));
    expect(shown).toContain("This browser would not copy");
  });
});
