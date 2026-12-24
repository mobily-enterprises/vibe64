import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

// Each command the Env composable makes, with the options it was made with, and an Env resource that never loads.
const commands = vi.hoisted(() => []);
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    const command = { isRunning: false, options, run: vi.fn(async () => null) };
    commands.push(command);
    return command;
  }
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", async () => {
  const { ref: vueRef } = await import("vue");
  return {
    useEndpointResource: () => ({ data: vueRef(null), isInitialLoading: vueRef(false), loadError: vueRef(""), reload: vi.fn() })
  };
});

import { useRuntimeConfigDotenvDownload } from "../../src/composables/useRuntimeConfigDotenvDownload.js";
import { useVibe64ProjectEnv } from "../../src/composables/useVibe64ProjectEnv.js";
import { ENV_DOWNLOAD_ENDPOINT, VIBE64_ENV_DOWNLOAD_API_SUFFIX } from "../../src/lib/studioGateApi.js";

function stubBrowser() {
  const saved = [];
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn((blob) => {
      saved.push({ blob });
      return "blob:env";
    }),
    revokeObjectURL: vi.fn()
  });
  vi.stubGlobal("document", {
    body: { append: vi.fn() },
    createElement: () => {
      const anchor = { click: vi.fn(() => Object.assign(saved.at(-1), { fileName: anchor.download })), remove: vi.fn() };
      return anchor;
    }
  });
  return saved;
}

afterEach(() => {
  vi.unstubAllGlobals();
  commands.length = 0;
});

describe("Env .env download", () => {
  it("saves the owner's .env text as a plain file named after the project and environment", async () => {
    const saved = stubBrowser();
    const slug = ref("books");
    let finish;
    const download = useRuntimeConfigDotenvDownload({
      fileName: () => `${slug.value}-development.env`,
      readContent: () => new Promise((resolve) => { finish = resolve; })
    });

    const pending = download.downloadDotenv();
    expect(download.downloadBusy.value).toBe(true);
    expect(await download.downloadDotenv()).toBe(false);
    finish("# Project: books\nAPI_KEY=secret\n");
    expect(await pending).toBe(true);

    expect(download.downloadBusy.value).toBe(false);
    expect(download.downloadError.value).toBe("");
    expect(saved).toHaveLength(1);
    expect(saved[0].fileName).toBe("books-development.env");
    expect(saved[0].blob.type).toBe("text/plain;charset=utf-8");
    expect(await saved[0].blob.text()).toBe("# Project: books\nAPI_KEY=secret\n");
  });

  // Env stays mounted across a project switch: the file read for one project keeps that project's name.
  it("names the file after the project it was read for, even when the project changes while it is read", async () => {
    const saved = stubBrowser();
    const slug = ref("books");
    let finish;
    const download = useRuntimeConfigDotenvDownload({
      fileName: () => `${slug.value}-development.env`,
      readContent: () => new Promise((resolve) => { finish = resolve; })
    });

    const pending = download.downloadDotenv();
    slug.value = "shop";
    finish("# Project: books\n");
    expect(await pending).toBe(true);
    expect(saved.map(({ fileName }) => fileName)).toEqual(["books-development.env"]);
  });

  it("keeps a refused download's error for the panel and saves nothing", async () => {
    const saved = stubBrowser();
    const download = useRuntimeConfigDotenvDownload({
      fileName: "books-staging.env",
      async readContent() {
        throw new Error("Only the workspace owner can perform this operation.");
      }
    });

    expect(await download.downloadDotenv()).toBe(false);
    expect(download.downloadError.value).toBe("Only the workspace owner can perform this operation.");
    expect(download.downloadBusy.value).toBe(false);
    expect(saved).toEqual([]);

    const stale = useRuntimeConfigDotenvDownload({ fileName: "x.env", readContent: async () => null });
    expect(await stale.downloadDotenv()).toBe(false);
    expect(stale.downloadError.value).toBe("");
    expect(saved).toEqual([]);
  });

  // The panel's button itself is envPanelAddRow.vitest.js's, rendered.
  it("downloads the shown Env through the owner-only download command, saved as <project>-development.env", async () => {
    const saved = stubBrowser();
    const projectSlug = ref("shop");
    const selectedSessionId = ref("session-a");
    const env = useVibe64ProjectEnv({ projectSlug, selectedSessionId });
    const download = commands.find((command) => command.options.apiSuffix === VIBE64_ENV_DOWNLOAD_API_SUFFIX);
    expect(download.options.buildCommandOptions()).toEqual({ method: "POST", path: ENV_DOWNLOAD_ENDPOINT });
    expect(download.options.buildRawPayload()).toEqual({ environment: "dev", sessionId: "session-a" });
    download.run.mockResolvedValue({ content: "API_KEY=secret\n" });

    expect(await env.downloadDotenv()).toBe(true);
    expect(download.run).toHaveBeenCalledTimes(1);
    expect(saved).toHaveLength(1);
    expect(saved[0].fileName).toBe("shop-development.env");
    expect(await saved[0].blob.text()).toBe("API_KEY=secret\n");

    // The project's baseline, with no session selected, is read without one.
    selectedSessionId.value = "";
    expect(download.options.buildRawPayload()).toEqual({ environment: "dev" });
  });
});
