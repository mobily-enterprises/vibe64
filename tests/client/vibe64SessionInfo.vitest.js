import { describe, expect, it } from "vitest";

import {
  safeRepositoryRemote,
  vibe64SessionInfoFacts,
  vibe64SessionInfoText
} from "../../src/lib/vibe64SessionInfo.js";

describe("Vibe64 session info", () => {
  it("projects safe, copyable operational context from the current session", () => {
    const facts = vibe64SessionInfoFacts({
      agentSession: {
        thread: { id: "thread-123" },
        turn: { id: "turn-456" }
      },
      manifest: { createdAt: "2026-08-17T01:02:03.000Z" },
      metadata: {
        base_branch: "main",
        base_commit: "1234567890abcdef",
        branch: "vibe64/2026-08-17_01-02-03",
        source_remote_url: "https://secret@example.test/company/shop.git?token=hidden"
      },
      sessionId: "2026-08-17_01-02-03",
      sessionRoot: "/home/northwind/.local/state/vibe64/projects/shop/sessions/active/2026-08-17_01-02-03",
      sourcePath: "/home/kim/.local/state/vibe64/managed-sources/northwind/projects/shop/sessions/active/2026-08-17_01-02-03/source",
      sourceReady: true,
      status: "active"
    }, {
      githubRepository: { fullName: "company/shop" }
    });

    expect(Object.fromEntries(facts.map((fact) => [fact.label, fact.copyValue]))).toMatchObject({
      "Agent thread": "thread-123",
      "Agent turn": "turn-456",
      "Base branch": "main",
      "Base commit": "1234567890abcdef",
      "Session branch": "vibe64/2026-08-17_01-02-03",
      Repository: "https://example.test/company/shop.git",
      Session: "2026-08-17_01-02-03",
      Source: "/home/kim/.local/state/vibe64/managed-sources/northwind/projects/shop/sessions/active/2026-08-17_01-02-03/source"
    });
    const context = vibe64SessionInfoText(facts, { status: "active" });
    expect(context).toContain("Status: active");
    expect(context).toContain("Source: /home/kim/.local/state/vibe64/managed-sources/northwind/projects/shop/sessions/active/2026-08-17_01-02-03/source");
    expect(context).not.toContain("secret");
    expect(context).not.toContain("token=hidden");
  });

  it("puts Status after the Session line in a pull request session too", () => {
    const facts = vibe64SessionInfoFacts({
      metadata: {
        github_pull_request: JSON.stringify({ headBranch: "fix-cart", headRepository: "someone/shop", number: 7, title: "Fix cart" })
      },
      sessionId: "2026-08-17_01-02-03",
      status: "active"
    });
    expect(vibe64SessionInfoText(facts, { status: "active" }).split("\n").slice(0, 4)).toEqual([
      "PR #7: Fix cart",
      "Save destination: someone/shop:fix-cart",
      "Session: 2026-08-17_01-02-03",
      "Status: active"
    ]);
  });

  it("accepts safe Git SCP remotes and rejects ambiguous credential-bearing text", () => {
    expect(safeRepositoryRemote("git@example.test:company/project.git"))
      .toBe("git@example.test:company/project.git");
    expect(safeRepositoryRemote("not a remote token=secret")).toBe("");
  });

  it("shows only the server-resolved source, never raw metadata paths", () => {
    const facts = vibe64SessionInfoFacts({
      metadata: { source_path: "/unvalidated/elsewhere/source" },
      sessionId: "session-1",
      source: "/unvalidated/alias/source",
      sourcePath: "",
      sourceReady: false,
      status: "active"
    });
    expect(facts.find((fact) => fact.key === "source")?.visible).not.toBe(true);
    expect(vibe64SessionInfoText(facts, { status: "active" })).not.toContain("/unvalidated/");
  });

  it("writes the creation time as the app writes times, and copies the exact one", () => {
    const createdAt = "2026-12-12T07:11:01.383Z";
    const facts = vibe64SessionInfoFacts({ manifest: { createdAt }, sessionId: "2026-12-12_07-11-01", status: "active" });
    const created = facts.find((fact) => fact.key === "created-at");
    expect(created.value).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(Date.parse(createdAt)));
    expect(created.value).not.toContain("T07:11");
    expect(created.copyValue).toBe(createdAt);
    expect(vibe64SessionInfoText(facts)).toContain(`Created: ${createdAt}`);
    // Text that is no time is shown as it is rather than as an invalid date.
    expect(vibe64SessionInfoFacts({ createdAt: "unknown", sessionId: "s" }).find((fact) => fact.key === "created-at").value).toBe("unknown");
  });

  it("has no facts without a selected session", () => {
    expect(vibe64SessionInfoFacts(null, { projectRoot: "/project" })).toEqual([]);
  });
});
