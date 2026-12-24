// What the pass-run page shows, from Genesis's run status (`genesis inspect run`, the page's data.json): what happens
// now first, then each pass with its own checklist and its catch-up runs folded inside, what needs the person, passes
// undoing each other, the newest changes and the whole-suite question (the design beepollen's Master pass page showed,
// 21 Dec 2026, version 66: the step running now in words, from the Master pass ledger's nowStep, the pass running now
// marked in the list, that pass's own steps from the ledger's passSteps, and each pass's commits from the run log's
// fixCounts when it has them). How far the work running now is comes from the session's plan, its count as the plan bar
// shows it (`plan`), never from the hand-kept ledger, and the page says when the plan and the ledger were last written
// (23 Dec 2026: a project's page read the ledger's "9% of this pass" all night, frozen since 18:34, while the plan bar
// said 156 of 157 built). Each pass's files come from its ledger beside the plan (`passLedgers`, 24 Dec 2026): read of
// those to read, unread and left out by reason, and the first unread files, on its card and, while its run is the one
// going on, in what happens now. Plain words and numbers only: index.html draws them. Every field of the status may be
// missing.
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
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  // The plan's count as the plan bar shows it: its items built of all, in its words.
  const planCountOf = (plan) => count(plan?.built) && count(plan?.items) && plan.items > 0 && plan.built <= plan.items
    ? { done: plan.built, total: plan.items, words: `Plan: ${plan.built} of ${plan.items} built` } : null;

  /**
   * A pass's ledger as a bar (the shape index.html's bar draws: files read of those to read) with the unread and
   * left-out counts, the files left out by reason and the first unread files with how many more; null without valid
   * counts. @param {object} ledger one of the page data's passLedgers
   */
  function ledgerOf(ledger) {
    if (!count(ledger?.read) || !count(ledger?.unread) || !count(ledger?.leftOut)) return null;
    const total = ledger.read + ledger.unread;
    const unread = list(ledger.unreadPaths).map(String);
    return {
      done: ledger.read,
      total,
      status: ledger.unread ? "running" : "done",
      label: `Files: ${ledger.read} of ${total} read`,
      right: [`${ledger.unread} unread`, ledger.leftOut ? `${ledger.leftOut} left out` : ""].filter(Boolean).join(" · "),
      leftOut: list(ledger.leftOutReasons).filter((entry) => count(entry?.count) && entry.count > 0)
        .map((entry) => `${String(entry.reason ?? "")}: ${entry.count}`),
      unread,
      unreadMore: Math.max(0, ledger.unread - unread.length)
    };
  }

  /**
   * A pass's step bar (the one shape now.stepBar, a card's stepBar and stepByStep.stepBar have), from its own steps
   * (the Master pass ledger's passSteps): the current step is the first whose done is below its total (`0 of 0` is
   * done, never current), k is its index, or the number of steps once every one is done, and the pass is (k + the
   * current step's done / total) / n through. The bar's done part is k / n. With the plan's count (planCountOf), the bar
   * and its label are the plan's instead, so they never contradict the page's headline: the steps stay the ledger's
   * words. Compact leaves out the list of steps. Null when there is no valid step.
   * @param {object} passSteps @param {boolean} [compact] @param {ReturnType<typeof planCountOf>} [plan]
   */
  function stepBarOf(passSteps, compact = false, plan = null) {
    const steps = list(passSteps?.steps).filter((step) => count(step?.done) && count(step?.total) && step.done <= step.total);
    const n = steps.length;
    if (!n) return null;
    const current = steps.findIndex((step) => step.done < step.total);
    const k = current < 0 ? n : current;
    const fraction = plan ? plan.done / plan.total : (k + (current < 0 ? 0 : steps[current].done / steps[current].total)) / n;
    const amount = (step) => [`${step.done} of ${step.total}`, step.unit].filter(Boolean).join(" ");
    const percentage = Math.round(100 * fraction);
    const view = {
      head: current < 0 ? `All ${n} steps done` : `Step ${k + 1} of ${n}: ${steps[current].name} · ${amount(steps[current])}`,
      donePercent: plan ? 0 : Math.round((100 * k) / n),
      percent: percentage,
      label: plan ? `${plan.words} · ${percentage}%` : `${percentage}% of this pass`
    };
    if (compact) return view;
    return {
      ...view,
      steps: steps.map((step, index) => ({
        name: String(step.name ?? ""),
        amount: amount(step),
        mark: index < k ? "✓" : String(index + 1),
        state: index < k ? "done" : index === k ? "current" : ""
      }))
    };
  }

  /**
   * @param {object} data the run status, with generatedAt
   * @param {(iso: string) => string} when a time as the reader reads it
   */
  function passRunView(data, when = (iso) => iso || "—") {
    const master = data?.run === "master-pass";
    const title = master ? "Master pass" : `Pass: ${data?.run || "—"}`;
    if (!data || !data.state || data.state === "none") {
      // A single pass run on its own logs no run with Genesis (only a Master pass logs its steps), so its page shows
      // its ledger alone; a Master pass's page with no run logged shows nothing, its ledgers being earlier runs'.
      const solo = master ? null : data?.passLedgers?.[data?.run];
      const ledger = ledgerOf(solo);
      if (!ledger) return { empty: true, title, subtitle: `Updated ${when(data?.generatedAt)}` };
      const done = ledger.status === "done";
      return {
        empty: false,
        master,
        title,
        subtitle: [typeof solo.request === "string" ? solo.request : "", `started ${when(solo.start)}`, `updated ${when(data.generatedAt)}`]
          .filter(Boolean).join(" · "),
        sources: "",
        now: {
          tone: done ? "done" : "running",
          eyebrow: done ? "Every file read" : "Reading every file",
          headline: data.run,
          ledger,
          stepper: [],
          overall: null
        },
        tiles: [],
        needs: [],
        passesSummary: "",
        passes: [],
        bounces: [],
        changes: { summary: "0", rows: [] },
        wholeSuite: "Not asked yet."
      };
    }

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
    // Whose ticks a checklist holds (genesis 1.10.64: `checklist.request`, its `Deep run:` line): a pass's file keeps its
    // latest run's until the next run rewrites it, so ticks count only for the run they name (21 Dec 2026, BeePollen:
    // a waiting catch-up read "11 of 11"). A run since a commit names that commit; a full run names none. A checklist
    // with no request (an earlier Genesis) is taken as it is.
    const checklistRequest = (pass) =>
      (pass?.checklist || (pass?.id === data.run ? data.checklist : null) || data.checklists?.[pass?.id])?.request;
    const belongsTo = (pass, run) => {
      const request = checklistRequest(pass);
      if (typeof request !== "string" || !run) return true;
      const since = /since (?:base )?commit ([0-9a-f]{7,64})/iu.exec(request)?.[1]?.toLowerCase();
      if (run.kind !== "catch-up") return !since;
      const from = String(run.from?.id || run.from?.short || "").toLowerCase();
      return Boolean(since && from) && (from.startsWith(since) || since.startsWith(from));
    };
    const counts = (pass, run, owner = run) => {
      const items = belongsTo(pass, owner) ? checklistOf(pass) : [];
      if (items.length) return { done: items.filter((item) => item.done).length, total: items.length, items };
      return { done: run?.itemsDone || 0, total: run?.itemsTotal || 0, items: [] };
    };
    const settled = passes.filter((pass) => pass.state === "settled").length;
    const finished = ["finished", "ended"].includes(data.state);
    const openRound = [...list(data.catchUps)].reverse().find((round) => !round.endedAt) || null;
    const step = data.step || null;
    // The pass running now, the one the stepper marks current, and the ledger's words for its step.
    const nowPass = !finished && step?.kind !== "catch-up" ? step?.pass : null;
    const nowStep = !finished && typeof data.nowStep === "string" && data.nowStep ? data.nowStep : "";
    // The ledger's steps, only for the pass running now or the pass an open catch-up round follows.
    const passSteps = !finished && data.passSteps && typeof data.passSteps.pass === "string" &&
      (data.passSteps.pass === nowPass || (step?.kind === "catch-up" && data.passSteps.pass === openRound?.after)) ? data.passSteps : null;
    const fixCounts = data.fixCounts && typeof data.fixCounts === "object" ? data.fixCounts : {};
    const ledgers = data.passLedgers && typeof data.passLedgers === "object" ? data.passLedgers : {};
    // A pass's ledger in what happens now only while its run is the one going on; its card shows its latest either way.
    const nowLedger = (id) => (ledgers[id]?.goingOn === true ? ledgerOf(ledgers[id]) : null);
    // The plan's count leads what runs now: the work's own count, read when the page was sent.
    const plan = finished ? null : planCountOf(data.plan);
    const planBar = plan && { done: plan.done, total: plan.total, status: "running", label: plan.words, right: `${percent(plan.done, plan.total)}%` };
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
        // A catch-up not started yet has no checklist of its own: the pass's checklist file still holds the round
        // before's ticks (21 Dec 2026, BeePollen: Security's waiting catch-up read "11 of 11").
        const started = ended || roundRuns(id, false).length > 0;
        const progress = started ? counts(byId[id], roundRuns(id, false)[0]) : { done: 0, total: 0, items: [] };
        const ledger = nowLedger(id);
        return {
          title: `${passTitle(id)} catch-up`,
          pill: pill(ended ? "settled" : roundRuns(id, false).length ? "running" : "to-do"),
          progress: started ? { ...checks(progress, "checks"), status: ended ? "done" : "running" }
            : { done: 0, total: 0, status: "later", label: "Not started yet", right: "" },
          ...(ledger ? { ledger } : {}),
          items: progress.items
        };
      });
      const roundDone = list(openRound.passes).filter((id) => roundRuns(id, true).length).length;
      const after = passSteps && stepBarOf(passSteps);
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
        rows,
        ...(planBar ? { plan: planBar } : {}),
        ...(after ? { stepByStep: { title: `${passTitle(openRound.after).replace(/ pass$/iu, "")} pass, step by step`, stepBar: after } } : {})
      };
    } else if (step?.pass) {
      const pass = byId[step.pass];
      const progress = counts(pass, [...list(pass?.runs)].reverse().find((run) => !run.endedAt));
      const index = passes.indexOf(pass);
      const own = passSteps && stepBarOf(passSteps, false, plan);
      // The pass's own steps, when the ledger has them (their bar the plan's when it has a count), else the plan's bar,
      // take the checklist bar's place, with the checklist in a line once its total is known.
      const lead = own ? { stepBar: own } : planBar ? { plan: planBar } : null;
      const ledger = nowLedger(step.pass);
      now = {
        tone: "running",
        eyebrow: master && index >= 0 ? `Now · pass ${index + 1} of ${passes.length}` : "Now",
        headline: passTitle(step.pass),
        ...(lead ? {
          ...lead,
          ...(progress.total ? {
            checklistLine: `Checklist: ${progress.done} of ${progress.total} items ticked (an item is ticked once its fixes are measured and its tests pass)`
          } : {})
        } : { progress: { ...checks(progress, "checklist items"), status: "running" } }),
        ...(ledger ? { ledger } : {}),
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
      // When each source was last written, beside the subtitle's time the page was sent: a source that stopped shows.
      sources: [typeof data.plan?.updatedAt === "string" && data.plan.updatedAt ? `plan: ${when(data.plan.updatedAt)}` : "",
        typeof data.ledgerWrittenAt === "string" && data.ledgerWrittenAt ? `ledger: written ${when(data.ledgerWrittenAt)}` : ""]
        .filter(Boolean).join(" · "),
      now: { ...now, ...(nowStep ? { step: nowStep } : {}), stepper, overall },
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
        // A pass whose catch-up in the open round waits shows no checklist: its file holds the round before's ticks.
        const waiting = Boolean(openRound) && list(openRound.passes).includes(pass.id) && !list(pass.runs).some((run) =>
          run.kind === "catch-up" && run.round === openRound.round);
        const progress = waiting ? { done: full?.itemsDone || 0, total: full?.itemsTotal || 0, items: [] }
          : counts(pass, full, runs.at(-1));
        const behind = pass.behindBy?.commits ? ` · ${pass.behindBy.commits} commits behind` : "";
        const isNow = Boolean(nowPass) && pass.id === nowPass;
        // The running pass's card carries its step bar in place of its meta line.
        const stepBar = isNow && passSteps ? stepBarOf(passSteps, true, plan) : null;
        // The run log's count is every fix of the pass, its catch-ups' included (Genesis counts each fix to the pass's
        // latest run, even an ended one), so it says "in all"; the full run's own count is that run's alone.
        const fixes = count(fixCounts[pass.id]) ? `${fixCounts[pass.id]} fixes in all` : `${full?.fixes ?? 0} fixes`;
        const ledger = ledgerOf(ledgers[pass.id]);
        return {
          title: `${index + 1}. ${pass.title || pass.id}`,
          pill: isNow ? { status: "running", label: "now" } : pill(pass.state),
          isNow,
          ...(stepBar ? { stepBar } : {}),
          ...(ledger ? { ledger } : {}),
          meta: stepBar ? "" : full ? `${progress.done} of ${progress.total || "?"} checklist items · ${fixes}${full.endedAt ? ` · finished ${when(full.endedAt)}` : " · running"}${behind}`
            : "Not started",
          checklist: progress.items.length ? { summary: `Checklist: ${progress.done} of ${progress.total}`, items: progress.items } : null,
          ...(waiting ? { catchUpWaiting: `Catch-up round ${openRound.round}: not started yet` } : {}),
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
