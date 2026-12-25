import { createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it } from "vitest";
import Vibe64ActiveSessionNavItem from "../../src/components/studio/Vibe64ActiveSessionNavItem.vue";
import { VIBE64_ACTIVE_SESSION_NAV_KEY } from "../../src/lib/vibe64ActiveSessionNav.js";

// The session heading in the navigation says the session's state in words, as well as by the colour of its dot.

async function renderHeading(nav) {
  const app = createSSRApp({ render: () => h(Vibe64ActiveSessionNavItem, { role: "heading" }) });
  app.use(createVuetify({ ssr: true }));
  app.provide(VIBE64_ACTIVE_SESSION_NAV_KEY, ref({ visible: true, selectTool() {}, tools: [], ...nav }));
  return renderToString(app);
}

it("names the session's state beside its label, for a screen reader, and hides the dot from it", async () => {
  const html = await renderHeading({ label: "Fix login", status: "failed", statusLabel: "Failed" });
  expect(html).toContain('title="Fix login: Failed"');
  expect(html).toMatch(/<span class="d-sr-only"[^>]*>, Failed<\/span>/u);
  expect(html).toMatch(/<span aria-hidden="true" class="[^"]*vibe64-active-session-nav-item__status"/u);
});

it("adds nothing for a session with no state label", async () => {
  const html = await renderHeading({ label: "Fix login", status: "" });
  expect(html).toContain('title="Fix login"');
  expect(html).not.toContain("d-sr-only");
});
