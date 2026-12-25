import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it } from "vitest";
import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import Vibe64SessionArchiveProblem from "../../src/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue";
import { sessionArchiveReportNote, sessionArchiveState } from "../../src/lib/vibe64SessionArchiveState.js";

function render(metadata, { fixAllowed = true } = {}) {
  const view = createSSRApp({
    render: () => h(Vibe64SessionArchiveProblem, {
      archive: { command: { isRunning: false }, fixClosed: async () => ({ ok: true }), retry: () => true },
      fixAllowed,
      fixRestriction: "Only the workspace owner can use Fix it with AI.",
      session: { sessionId: "s1", metadata }
    })
  });
  view.use(createVuetify({ ssr: true }));
  view.provide(VIBE64_AI_TASKS_KEY, { projection: {}, show() {}, start() {}, starting: false, task: null });
  return renderToString(view);
}

const failed = (code, error, extra = {}) => ({
  session_archive_operation: JSON.stringify({ status: "failed", phase: "stopping", code, error, ...extra })
});

// Every refusal a person can hit, and failures while the archive ran, as the server saves them.
const STOPPED = [
  ["vibe64_session_renewal_blocks_archive", "This session has an unfinished renewal. Open its renewal and choose Retry to finish it, or Cancel renewal to discard its fresh session, before archiving this session."],
  ["vibe64_workspace_setup_running", "Wait for workspace preparation to finish before archiving this session."],
  ["vibe64_conversation_close_unfinished", "A chat in this session could not finish closing: Codex is not signed in. Resolve that, then try again."],
  ["vibe64_assistant_routing_pending", "Chat routing changed while closing. Retry archive to cancel its remaining work."],
  ["vibe64_planned_restart_refused", "Vibe64 restarts in 2 minutes. Archive this session after the restart."],
  ["vibe64_session_pinned", "Unpin this session before archiving it."],
  ["vibe64_agent_write_mode_busy", "The session's assistant is writing. Try again when it finishes."],
  ["", "Database dump failed: disk full"]
];

it("an archive stopped for any reason shows the reason in plain words, Retry archive and Fix it with AI", async () => {
  for (const [code, error] of STOPPED) {
    const html = await render(failed(code, error));
    expect(html, code).toContain("Archiving this session stopped");
    expect(html, code).toContain(error.replaceAll("'", "&#39;"));
    expect(html, code).toContain("Retry archive");
    expect(html, code).toContain("Fix it with AI");
    expect(html, code).toContain("Report a problem");
    expect(html, code).toContain("This session&#39;s files are still here.");
  }
});

it("an archive that stopped after removing the session's files says so, and still offers both", async () => {
  const metadata = {
    ...failed("EACCES", "EACCES: permission denied, rmdir '/w/tmp/v64s-277a3147a033/x/.jskit'", { phase: "source", sourceRemoved: true }),
    session_closing_reason: "archived"
  };
  const html = await render(metadata);
  expect(html).toContain("removed its files, so the session can&#39;t be worked in");
  expect(html).toContain("Retry archive");
  expect(html).toContain("Fix it with AI");
  // A closed session has no AI of its own: its Fix it with AI starts the task in another open session.
  expect(html).toContain("data-vibe64-archive-fix-elsewhere");
  expect(html).toContain("Report a problem");
  expect(sessionArchiveReportNote({ sessionId: "s1", metadata: { ...metadata, session_temp_leftover: "{\"path\":\"/w/tmp/v64s-1\"}" } }))
    .toBe([
      "Archiving session s1 stopped.",
      "Error: EACCES: permission denied, rmdir '/w/tmp/v64s-277a3147a033/x/.jskit'",
      "Error code: EACCES",
      "Step: source",
      "The session stays closed; its files were already removed.",
      "Throwaway files left: {\"path\":\"/w/tmp/v64s-1\"}"
    ].join("\n"));
  expect(sessionArchiveState({ metadata })).toMatchObject({ archiveHalted: true, archiveSourceRemoved: true });
  // Release 22 saved no sourceRemoved: a failed source step while still closing reads as removed.
  const legacy = { ...failed("", "EACCES", { phase: "source" }), session_closing_reason: "archived" };
  expect(sessionArchiveState({ metadata: legacy }).archiveSourceRemoved).toBe(true);
});

it("without a stopped archive nothing shows, and Fix it with AI stays offered to a person who may not use it", async () => {
  expect(await render({})).not.toContain("Archiving this session stopped");
  const html = await render(failed("vibe64_workspace_setup_running", "Wait."), { fixAllowed: false });
  expect(html).toContain("Fix it with AI");
  expect(html).toContain("Only the workspace owner can use Fix it with AI.");
});

// A disabled button shows no title on hover and cannot be focused, so why Fix it with AI is unavailable is said as text.
it("says in the page, not only in a title, why Fix it with AI is unavailable, and says nothing when it is allowed", async () => {
  const restriction = "Only the workspace owner can use Fix it with AI.";
  for (const metadata of [failed("vibe64_workspace_setup_running", "Wait."), {
    ...failed("EACCES", "EACCES", { phase: "source", sourceRemoved: true }), session_closing_reason: "archived"
  }]) {
    const refused = await render(metadata, { fixAllowed: false });
    expect(refused).toMatch(/<p[^>]*data-vibe64-archive-fix-restriction[^>]*>Only the workspace owner can use Fix it with AI\.<\/p>/u);
    expect(await render(metadata, { fixAllowed: true })).not.toContain(restriction);
  }
});
