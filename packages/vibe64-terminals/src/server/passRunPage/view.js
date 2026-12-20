// What the pass-run page shows, from Genesis's run status (`genesis inspect run`, the page's data.json): what happens
// now first, then each pass with its own checklist and its catch-up runs folded inside, what needs the person, passes
// undoing each other, the newest changes and the whole-suite question (the design beepollen's Master pass page showed,
// 20 Dec 2026). Plain words and numbers only: index.html draws them. Every field of the status may be missing.
// The page loads this file beside index.html; tests run it in a sandbox and read globalThis.passRunView.
(function definePassRunView(scope) {
  const NEWEST_CHANGES = 15;
  const PILLS = {
    "to-do": ["later", "to do"],
    running: ["running", "running"],
    "catching-up": ["running", "re-checking"],
    settled: ["done", "done"],
    questions: ["attention", "needs you"],
    skipped: ["neutral", "skipped"]
  };
  const list = (value) => (Array.isArray(value) ? value : []);
  // A commit as Genesis gives it: { id, short }.
  const short = (commit) => commit?.short || String(commit?.id || "").slice(0, 7) || "—";
  const percent = (done, total) => (total ? Math.round((100 * done) / total) : 0);
  const pill = (state) => {
    const [status, label] = PILLS[state] || ["neutral", String(state || "unknown").replaceAll("-", " ")];
    return { status, label };
  };

  /**
   * @param {object} data the run status, with generatedAt
   * @param {(iso: string) => string} when a time as the reader reads it
   */
  function passRunView(data, when = (iso) => iso || "—") {
    const master = data?.run === "master-pass";
    const title = master ? "Master pass" : `Pass: ${data?.run || "—"}`;
    if (!data || !data.state || data.state === "none") return { empty: true, title, subtitle: `Updated ${when(data?.generatedAt)}` };

    const passes = list(data.passes);
    const byId = Object.fromEntries(passes.map((pass) => [pass.id, pass]));
    const passTitle = (id) => byId[id]?.title || id || "—";
    // A pass's checklist: Genesis's per pass (genesis 1.10.57: items with text, mark to-do, built or done), or a single
    // pass's run's own, else the run's map of them, else the counts its runs carry.
    const checklistOf = (pass) => list(pass?.checklist?.items || (pass?.id === data.run ? data.checklist?.items : null) ||
      data.checklists?.[pass?.id]?.items).map((item) => ({
      text: String(item?.text ?? ""),
      done: item?.done === true,
      mark: item?.mark || (item?.done === true ? "done" : "to-do")
    }));
    const counts = (pass, run) => {
      const items = checklistOf(pass);
      if (items.length) return { done: items.filter((item) => item.done).length, total: items.length, items };
      return { done: run?.itemsDone || 0, total: run?.itemsTotal || 0, items: [] };
    };
    const settled = passes.filter((pass) => pass.state === "settled").length;
    const finished = ["finished", "ended"].includes(data.state);
    const openRound = [...list(data.catchUps)].reverse().find((round) => !round.endedAt) || null;
    const step = data.step || null;
    const roundRuns = (id, ended) => list(byId[id]?.runs).filter((run) =>
      run.kind === "catch-up" && run.round === openRound?.round && Boolean(run.endedAt) === ended);

    // Needs you: open questions, what the run lists for the person, and the whole suite once it is asked.
    const needs = [
      ...passes.flatMap((pass) => list(pass.questions).filter((question) => !question.answer)
        .map((question) => `${pass.title || pass.id}: ${question.text}`)),
      ...list(data.needsYou).map(String),
      ...(data.wholeSuite?.asked && !data.wholeSuite.answer && !data.wholeSuite.result ? ["The whole test suite waits for your OK."] : [])
    ];

    const stepper = master ? passes.map((pass, index) => {
      const rechecking = Boolean(openRound && list(openRound.passes).includes(pass.id));
      const current = step?.pass === pass.id && step.kind !== "catch-up";
      const done = pass.state === "settled" && !rechecking;
      return { label: pass.title || pass.id, mark: done ? "✓" : String(index + 1), state: current ? "current" : rechecking ? "recheck" : done ? "done" : "" };
    }) : [];
    const overall = master ? { done: settled, total: passes.length, label: `${settled} of ${passes.length} passes done`, right: `${percent(settled, passes.length)}%` } : null;
    const checks = ({ done, total }, noun) => ({
      done,
      total,
      label: total ? `${done} of ${total} ${noun}` : `${done} ${noun} done`,
      right: total ? `${percent(done, total)}%` : ""
    });

    let now;
    if (finished) {
      now = { tone: "done", eyebrow: "Finished", headline: master ? "Every pass is done" : `${passTitle(data.run)} is done` };
    } else if (step?.kind === "catch-up" && openRound) {
      const next = passes.find((pass) => pass.state === "to-do");
      const rows = list(openRound.passes).map((id) => {
        const ended = roundRuns(id, true).length > 0;
        const progress = counts(byId[id], roundRuns(id, false)[0]);
        return {
          title: `${passTitle(id)} catch-up`,
          pill: pill(ended ? "settled" : roundRuns(id, false).length ? "running" : "to-do"),
          progress: { ...checks(progress, "checks"), status: ended ? "done" : "running" },
          items: progress.items
        };
      });
      const roundDone = list(openRound.passes).filter((id) => roundRuns(id, true).length).length;
      now = {
        tone: "running",
        eyebrow: `Now · catch-up round ${openRound.round}`,
        headline: `Re-checking what ${passTitle(openRound.after)} changed`,
        why: `Each earlier pass re-reads only those changes, judged against the whole app, before ${next ? next.title || next.id : "the end"}.`,
        progress: {
          done: roundDone,
          total: list(openRound.passes).length,
          status: "running",
          label: `${roundDone} of ${list(openRound.passes).length} catch-ups finished in this round`,
          right: next ? `Next: ${next.title || next.id}` : ""
        },
        rows
      };
    } else if (step?.pass) {
      const pass = byId[step.pass];
      const progress = counts(pass, [...list(pass?.runs)].reverse().find((run) => !run.endedAt));
      const index = passes.indexOf(pass);
      now = {
        tone: "running",
        eyebrow: master && index >= 0 ? `Now · pass ${index + 1} of ${passes.length}` : "Now",
        headline: passTitle(step.pass),
        progress: { ...checks(progress, "checklist items"), status: "running" },
        items: progress.items
      };
    } else {
      now = {
        tone: needs.length ? "attention" : "running",
        eyebrow: needs.length ? "Needs you" : "Between passes",
        headline: master ? `${settled} of ${passes.length} passes done` : passTitle(data.run)
      };
    }

    const changes = list(data.changes);
    const newest = changes.slice(-NEWEST_CHANGES).reverse();
    const suite = data.wholeSuite;
    return {
      empty: false,
      master,
      title,
      subtitle: [data.request, `started ${when(data.startedAt)} at ${short(data.startCommit)}`, data.headCommit ? `now at ${short(data.headCommit)}` : "",
        `updated ${when(data.generatedAt)}`].filter(Boolean).join(" · "),
      now: { ...now, stepper, overall },
      tiles: [
        { status: "done", value: `${settled} / ${passes.length}`, label: "Passes done" },
        { status: "running", value: String(list(data.catchUps).length), label: "Catch-up rounds" },
        { status: "neutral", value: String(changes.length), label: "Changes" },
        { status: needs.length ? "attention" : "neutral", value: String(needs.length), label: "Need you" }
      ],
      needs,
      passesSummary: `${settled} of ${passes.length} done`,
      passes: passes.map((pass, index) => {
        const runs = list(pass.runs);
        const full = runs.find((run) => run.kind === "full");
        const progress = counts(pass, full);
        const behind = pass.behindBy?.commits ? ` · ${pass.behindBy.commits} commits behind` : "";
        return {
          title: `${index + 1}. ${pass.title || pass.id}`,
          pill: pill(pass.state),
          meta: full ? `${progress.done} of ${progress.total || "?"} checklist items · ${full.fixes ?? 0} fixes${full.endedAt ? ` · finished ${when(full.endedAt)}` : " · running"}${behind}`
            : "Not started",
          checklist: progress.items.length ? { summary: `Checklist: ${progress.done} of ${progress.total}`, items: progress.items } : null,
          catchUps: runs.filter((run) => run.kind === "catch-up").map((run) => ({
            done: Boolean(run.endedAt),
            text: `Round ${run.round ?? "?"}: ${short(run.from)} → ${short(run.to)} · ${run.itemsDone ?? 0}${run.itemsTotal ? ` of ${run.itemsTotal}` : ""} items · ${run.fixes ?? 0} fixes${run.endedAt ? "" : " · running"}`
          }))
        };
      }),
      bounces: list(data.bounces).map((entry) => [list(entry.passes).join(" ↔ "), list(entry.files).map((file) => file.path).join(", "),
        entry.question || "", when(entry.at)]),
      changes: {
        summary: changes.length > newest.length ? `newest ${newest.length} of ${changes.length}` : String(changes.length),
        rows: newest.map((change) => [short(change.commit), passTitle(change.pass), change.subject || ""])
      },
      wholeSuite: !suite ? "Not asked yet." : !suite.asked ? "Not asked." : suite.result || (suite.answer ? `Answered: ${suite.answer}` : "Asked, waiting for your OK.")
    };
  }

  scope.passRunView = passRunView;
})(globalThis);
