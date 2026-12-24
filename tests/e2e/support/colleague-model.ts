import type { Page } from "@playwright/test";

/**
 * The status server's Colleague streams from a model at colleague.invalid. Its requests are answered here, in this
 * process, with one short reply, so none leaves it; every other request is the original fetch's. Returns the function
 * that puts the original fetch back.
 */
export function answerColleagueModel(reply = "Looking now.") {
  const original = globalThis.fetch;
  const frame = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== "http://colleague.invalid") return original(input, init);
    return new Response(frame({ role: "assistant", content: reply }) + frame({}, "stop"), { headers: { "content-type": "text/event-stream" } });
  };
  return () => { globalThis.fetch = original; };
}

/** Colleague's open surface: below 600px a full-screen dialog, from 600px a 380px drawer at the right edge, beside the page. */
export function colleaguePanel(page: Page, width: number) {
  return width < 600
    ? page.getByRole("dialog", { name: "Colleague conversation", exact: true })
    : page.locator(".v-navigation-drawer--active").filter({ has: page.locator(".vibe64-colleague") });
}
