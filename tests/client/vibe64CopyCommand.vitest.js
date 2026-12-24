import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({ write: null }));
vi.mock("@/lib/clipboard.js", () => ({ writeClipboardText: (...args) => clipboard.write(...args) }));

import Vibe64CopyCommand from "../../src/components/common/Vibe64CopyCommand.vue";

// A command the person runs in their own terminal, with its copy button, used as the person uses it: the button says
// Copied only once the command is on the clipboard, and a browser that refuses to copy says so beside the command.
async function render(props, use) {
  const app = createSSRApp({ render: () => h(Vibe64CopyCommand, props) });
  app.use(createVuetify({ ssr: true }));
  app.mixin({
    async serverPrefetch() {
      if (this.$.type === Vibe64CopyCommand) await use(this.$.setupState);
    }
  });
  return text(await renderToString(app));
}
const text = (html) => html.replace(/<[^>]*>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ");

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

it("copies what it was given to copy and says Copied", async () => {
  clipboard.write = vi.fn(async () => true);
  const shown = await render({ command: "export TOKEN=••••", copyText: "export TOKEN=secret" }, (state) => state.copy());
  expect(clipboard.write).toHaveBeenCalledWith("export TOKEN=secret");
  expect(shown).toContain("Copied");
  expect(shown).not.toContain("would not copy");
});

it("tells the person when the browser refuses to copy, and never says Copied", async () => {
  clipboard.write = vi.fn(async () => { throw new Error("Clipboard API is unavailable."); });
  const shown = await render({ command: "npm run dev" }, (state) => state.copy());
  expect(shown).not.toContain("Copied");
  expect(shown).toContain("This browser would not copy. Select the command and copy it yourself.");
});
