// What the pass-run page shows of its data.json (passRunPage.js passRunPageData), and nothing else (the owner's
// request, 24 Dec 2026): which pass runs (pass N of M, by name), each pass's state (done with its commit and date,
// running, not started), and for the running pass its step (N of M), its bar of files read of those to read, each
// finding fixed in its commit or not fixed with its reason, the time since it started while no file is read yet,
// flagged in words after 3 hours, and how many files wait for the person, who decides each in the session chat's Passes
// (this page has no buttons). The time since is the reader's own clock (`now`), so it moves on while the page gets no
// new data. Plain words and numbers only: index.html draws them.
// The page loads this file beside index.html; tests run it in a sandbox and read globalThis.passRunView.
(function definePassRunView(scope) {
  const STALLED_MS = 3 * 60 * 60 * 1000;
  const MINUTE_MS = 60 * 1000;
  const PILLS = { done: ["done", "Done"], running: ["running", "Running"], "not-started": ["neutral", "Not started"] };
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  const number = (value) => Number(value).toLocaleString("en-US");
  const duration = (ms) => {
    const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
    return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
  };

  /**
   * Genesis's step as words, "Step 2 of 5: Read", the marker's name as Genesis gives it, so a marker this page doesn't
   * know still reads; null without a whole step.
   * @param {{ n?: number, of?: number, name?: string } | null | undefined} step
   */
  function stepOf(step) {
    const name = typeof step?.name === "string" ? step.name.trim() : "";
    if (!name || !Number.isSafeInteger(step.n) || !Number.isSafeInteger(step.of) || step.n < 1 || step.n > step.of) return null;
    return `Step ${step.n} of ${step.of}: ${name[0].toUpperCase()}${name.slice(1)}`;
  }

  /**
   * Whether the running pass has read every file, or, with none read yet, the time since it started, flagged once 3
   * hours pass; null once it reads files, or without a start to count from.
   * @param {object} running the data's running pass @param {number} now the reader's clock
   */
  function lastReadOf(running, now) {
    if (running.ticked >= running.total) return { stalled: false, text: "Every file read" };
    const since = Date.parse(running.start);
    if (running.ticked > 0 || Number.isNaN(since)) return null;
    const quiet = now - since;
    if (quiet >= STALLED_MS) return { stalled: true, text: `No file read for ${duration(quiet)}` };
    return { stalled: false, text: `No file read yet, ${duration(quiet)} since the pass started` };
  }

  /**
   * @param {object} data the page's data.json
   * @param {{ when?: (iso: string) => string, now?: number }} [options] when: a time as the reader reads it; now: the
   *   reader's clock
   */
  function passRunView(data, { when = (iso) => iso || "—", now = Date.now() } = {}) {
    const master = data?.run === "master-pass";
    const title = String(data?.title || "Passes");
    const subtitle = `Updated ${when(data?.generatedAt)}`;
    if (!data || data.empty || !Array.isArray(data.passes)) return { empty: true, title, subtitle };

    const passes = data.passes;
    const doneCount = passes.filter((pass) => pass.state === "done").length;
    const running = data.running && isCount(data.running.ticked) && isCount(data.running.total) ? data.running : null;
    let headline;
    if (running) headline = master ? `Pass ${running.number} of ${running.of}: ${running.title}` : running.title;
    else if (master) headline = doneCount === passes.length ? `All ${passes.length} passes done` : `${doneCount} of ${passes.length} passes done`;
    else headline = doneCount ? `${title} is done` : `${title} has not started`;

    // A bar never reads 100% while something is still unread.
    const percent = !running ? 0 : running.ticked >= running.total ? 100 : Math.min(99, Math.round((100 * running.ticked) / running.total));
    // The share read is the running card's bar alone, and the findings are listed, so no tile repeats either.
    const tiles = master ? [{ status: "done", value: `${doneCount} / ${passes.length}`, label: "Passes done" }] : [];
    const findings = running && Array.isArray(running.findings) ? running.findings.map((finding) => ({
      summary: String(finding.summary || ""),
      outcome: finding.commit ? `Fixed in ${finding.commit}` : `Not fixed: ${finding.reason}`
    })) : [];
    return {
      empty: false,
      title,
      subtitle,
      headline,
      tiles,
      findings,
      runningTitle: running ? String(running.title) : "",
      step: running ? stepOf(running.step) : null,
      progress: running ? { percent, label: `${number(running.ticked)} of ${number(running.total)} files read` } : null,
      lastRead: running ? lastReadOf(running, now) : null,
      waiting: running && isCount(running.waiting) && running.waiting > 0
        ? `${number(running.waiting)} ${running.waiting === 1 ? "file the AI left out waits" : "files the AI left out wait"} for you: ` +
          "Leave out or Add each in the session's chat, under Passes. The pass completes once you decide."
        : null,
      passes: passes.map((pass, index) => {
        const [status, label] = PILLS[pass.state] || PILLS["not-started"];
        return {
          title: `${index + 1}. ${pass.title}`,
          pill: { status, label },
          meta: pass.state === "done" ? [pass.commit, pass.doneAt ? when(pass.doneAt) : ""].filter(Boolean).join(" · ") : ""
        };
      })
    };
  }

  scope.passRunView = passRunView;
})(globalThis);
