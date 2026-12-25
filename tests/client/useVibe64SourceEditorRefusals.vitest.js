import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
// Imported once with the file: its module graph is transformed here, which takes seconds on a busy machine, instead of
// inside the first test's 5 s. Each test builds its own editor from it; the shared state is the `mocks` below.
import { useVibe64SourceEditor } from "../../src/composables/useVibe64SourceEditor.js";

const mocks = vi.hoisted(() => ({
  beforeUnmount: [],
  feedbackErrors: [],
  fileSyncOptions: [],
  realtimeOptions: [],
  requestCalls: [],
  requestResults: [],
  streamCalls: [],
  streamEvents: []
}));

vi.mock("vue", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    onBeforeUnmount(callback) {
      mocks.beforeUnmount.push(callback);
    }
  };
});

// The editor runs outside a mounted view here, so the shell's page activity channel is a double that hears nothing.
vi.mock("@/lib/vibe64PageActivity.js", () => ({ usePageActivity: () => () => {} }));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent(options) {
    mocks.realtimeOptions.push(options);
  }
}));

vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({
  useUiFeedback() {
    return {
      error(...args) {
        mocks.feedbackErrors.push(args);
      }
    };
  }
}));

vi.mock("@/composables/useVibe64SourceEditorFileSync.js", () => ({
  useVibe64SourceEditorFileSync(options) {
    mocks.fileSyncOptions.push(options);
  }
}));

vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient() {
    return {
      async request(...args) {
        mocks.requestCalls.push(args);
        return mocks.requestResults.shift() || {};
      },
      async requestStream(...args) {
        mocks.streamCalls.push(args.slice(0, 2));
        const events = await (mocks.streamEvents.shift() || []);
        for (const event of events) {
          args[2]?.onEvent?.(event);
        }
      }
    };
  }
}));

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function treeResponse() {
  return {
    ok: true,
    policy: {},
    tree: {
      children: [],
      name: "",
      path: "",
      type: "directory"
    }
  };
}

function fileResponse({
  hash = "hash-1",
  path = "src/app.js",
  revealTree = null,
  text = "console.log('one');\n"
} = {}) {
  return {
    file: {
      hash,
      mtimeMs: 1,
      path,
      size: text.length,
      text
    },
    ...(revealTree ? { revealTree } : {}),
    ok: true
  };
}

// The host takes no referenced-source navigation over, so the editor opens the file itself.
async function leaveNavigationToEditor() {
  return false;
}

async function createLoadedEditor({
  active = true,
  agentActive = false,
  currentText,
  navigateReferencedSource = leaveNavigationToEditor,
  openFile = true,
  projectSlug = "shop",
  sessionId = "session-1"
} = {}) {
  mocks.requestResults.push(treeResponse());
  const editor = useVibe64SourceEditor({
    active,
    agentActive,
    navigateReferencedSource,
    projectSlug: ref(projectSlug),
    readCurrentText: () => currentText.value,
    sessionId: ref(sessionId),
    sessionsApiPath: ref("/api/app/vibe64/sessions")
  });
  await flushPromises();
  if (openFile) {
    mocks.requestResults.push(fileResponse());
    await editor.openFile("src/app.js");
    currentText.value = editor.text.value;
    await flushPromises();
  }
  return editor;
}

// Refusals the person must hear about, where the editor that would show them is gone or the click was consumed.
describe("useVibe64SourceEditor refusals", () => {
  beforeEach(() => {
    mocks.beforeUnmount.length = 0;
    mocks.feedbackErrors.length = 0;
    mocks.fileSyncOptions.length = 0;
    mocks.realtimeOptions.length = 0;
    mocks.requestCalls.length = 0;
    mocks.requestResults.length = 0;
    mocks.streamCalls.length = 0;
    mocks.streamEvents.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("tells the person when the final save at unmount is refused, as the editor is gone", async () => {
    const currentText = ref("");
    const editor = await createLoadedEditor({ currentText });
    currentText.value = "console.log('leaving');\n";
    editor.updateText();
    mocks.requestResults.push({ ok: false, error: "This file changed on disk. Reload it before saving." });

    for (const beforeUnmount of mocks.beforeUnmount) {
      beforeUnmount();
    }
    await flushPromises();

    expect(mocks.feedbackErrors).toEqual([[
      expect.objectContaining({
        message: "Your edits to src/app.js in session session-1 were not saved: This file changed on disk. Reload it before saving."
      }),
      "Your edits to src/app.js in session session-1 were not saved."
    ]]);
  });

  it("tells the person when a path they ctrl-clicked is not a file of this session", async () => {
    const editor = await createLoadedEditor({ currentText: ref("") });
    mocks.requestResults.push({ path: "", resolved: false, target: "./gone.js" });

    await expect(editor.openReferencedSourcePath({ fromPath: "src/app.js", target: "./gone.js" })).resolves.toBe(false);

    expect(mocks.feedbackErrors).toEqual([[
      expect.objectContaining({ message: "That file was not found in this session." }),
      "That file was not found in this session."
    ]]);
  });

  it("tells the person why a ctrl-clicked path could not be looked up", async () => {
    const editor = await createLoadedEditor({ currentText: ref("") });
    mocks.requestResults.push({ ok: false, error: "That session is archived." });

    await expect(editor.openReferencedSourcePath({ fromPath: "src/app.js", target: "./other.js" })).resolves.toBe(false);

    expect(mocks.feedbackErrors).toEqual([[
      expect.objectContaining({ message: "That session is archived." }),
      "That file could not be opened."
    ]]);
  });

  it("keeps the person's follow-up question in the box when sending it fails", async () => {
    const editor = await createLoadedEditor({ currentText: ref("") });
    editor.activeExplanation.value = {
      agentThreadId: "",
      body: "This handles startup.",
      engine: "agent-cache",
      id: "exp-cache",
      messages: [{ id: "assistant-cache", role: "assistant", status: "complete", text: "This handles startup." }],
      status: "ready"
    };
    mocks.streamEvents.push([{
      error: "The selected AI connection is unavailable for this account.",
      ok: false,
      type: "source-explanation.error"
    }]);
    editor.updateExplanationFollowup("A long question about startup");

    await editor.sendExplanationFollowup();

    expect(editor.explanationError.value).toBe("The selected AI connection is unavailable for this account.");
    expect(editor.explanationFollowup.value).toBe("A long question about startup");
  });

  it("does not overwrite a follow-up typed while the failed one was sending", async () => {
    const editor = await createLoadedEditor({ currentText: ref("") });
    editor.activeExplanation.value = {
      agentThreadId: "",
      body: "This handles startup.",
      engine: "agent-cache",
      id: "exp-cache",
      messages: [{ id: "assistant-cache", role: "assistant", status: "complete", text: "This handles startup." }],
      status: "ready"
    };
    let failStream;
    mocks.streamEvents.push(new Promise((resolve) => {
      failStream = resolve;
    }));
    editor.updateExplanationFollowup("The first question");

    const sending = editor.sendExplanationFollowup();
    await flushPromises();
    editor.updateExplanationFollowup("A newer question");
    failStream([{ error: "The stream failed.", ok: false, type: "source-explanation.error" }]);
    await sending;

    expect(editor.explanationFollowup.value).toBe("A newer question");
  });
});
