// How a pass's AI works with the ledger Vibe64 keeps for each pass (vibe64-terminals' passLedger.js): one line a
// file, ticked only by reads the editor saw, so the plan holds only the work (the owner's design, 24 Dec 2026). Genesis
// 1.10.66's DEEP RUN (prompts/pass-deep.txt) still asks for a checklist whose first line is `Deep run:`, parts with
// `Files:` lines, that line in every helper's brief, a host refusing a part's tick, the person accepting a part as it is
// and a read-coverage check before each tick. The gate those served made plan commands take 80 s and more and sent 214
// files back to be read for one missing brief line (23 Dec 2026). So Vibe64 replaces those subsections of the DEEP RUN
// section in the pass prompt it composes (renderGenesisPrompt), and its session guidance says the same for a prompt or
// skill it does not compose, until Genesis says it itself (the Genesis change is the plan's Leftover).

// The words the session guidance uses where the pass prompt names the pass and its request.
const ANY_PASS = "<pass id>";
const ANY_REQUEST = "<the pass's request, word for word>";

/** A value as one shell word, in single quotes. */
const shellWord = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** The command that starts a pass's ledger, for this pass and request or with placeholders. */
const startCommand = (pass, request) =>
  `vibe64-helper pass start --pass ${pass || ANY_PASS} --request ${request ? shellWord(request) : `'${ANY_REQUEST}'`}`;

const BATCHES = "Give the unread files (`vibe64-helper pass status`) to helper agents in batches by directory order, " +
  "about 6,500 lines a batch. A file over that, or one a reader couldn't finish, is a batch of its own with explicit " +
  "line ranges, which join up.";
const BRIEFS = "A helper's brief says only what to read and what to report: each finding with its file and lines. It " +
  "needs no run line: Vibe64 sees the reads of every agent of this session.";
const TICKS = "After each batch, run `vibe64-helper pass tick <the batch's files>`: it ticks each file an agent of this " +
  "session received whole since the pass started. Nobody's word ticks a file; one the tick names as not read whole goes " +
  "to a reader again, in line ranges when it is long. A tick is never undone.";
// Every full tick needs a passed plan check or a Checked: by hand line (MANUAL_PROOF_FORM, vibe64-terminals'
// shared/assistantWorkPlan.js), and the Review and Deslop's Item coverage a line for every item: a batch's proof is the
// ledger's ticks.
const BATCH_PROOF = "A readers' batch item has no test: once `vibe64-helper pass tick` has ticked its files, write under " +
  "it `Checked: by hand — no test covers reading; its files are ticked on the pass's ledger` and full-tick it; its Item " +
  "coverage line names the ledger's ticks.";
const FIXES = "Each finding becomes a fix item on the plan with its test. A fix never sends a file back to be read.";
const PLAN_HOLDS_WORK = "The plan holds only the work (the readers' batches, the findings and their fixes): no `Files:` " +
  "lines, no parts and no `Deep run:` line.";
const DONE = "The pass is done when `vibe64-helper pass status` shows nothing unread, nothing waiting for the person, " +
  "and every fix is proven.";

/**
 * What the AI does first: start the ledger and tell the person at once what it lists and leaves out.
 * @param {string} [pass]
 * @param {string} [request]
 */
const startSentences = (pass, request) => `Before anything else, run \`${startCommand(pass, request)}\`. Tell the ` +
  "person at once, in one short paragraph, what it printed: the files to read, and which it leaves out and why. Never " +
  "wait for an answer: what it leaves out by its rules needs no one. A file the person names goes on with " +
  "`vibe64-helper pass add --person <file>`, and one they want out comes off with " +
  "`vibe64-helper pass leave-out --person --reason '<why>' <file>`, recorded as yours. A file you leave out, at their " +
  "word or on your own, still holds the pass open: it waits for the person's own Leave out or Add in the chat's Passes, " +
  "which only they can do, so tell them which files wait and why, and go on with the rest. When the pass already has " +
  "its ledger (a run resumed), `vibe64-helper pass status` says where it stands.";

// What the session guidance says, for every pass: a pass prompt Vibe64 composes says it again for its own pass, and a
// prompt or skill Genesis gives the AI directly still describes the checklist the ledger replaces.
const PASS_LEDGER_INSTRUCTIONS = "Pass ledgers: Vibe64 keeps a Genesis pass's files in its own ledger, one " +
  `line a file (\`vibe64-helper pass --help\`). ${PLAN_HOLDS_WORK} ${startSentences()} ${BATCHES} ${BRIEFS} ${TICKS} ` +
  `${BATCH_PROOF} ${FIXES} ${DONE} This replaces what Genesis's DEEP RUN or a pass's skill says about the checklist's ` +
  "`Deep run:` first line, parts and their `Files:` lines, the run line in every helper's brief, a host refusing a part's tick, " +
  "accepting a part as it is and the read-coverage check.";

// The DEEP RUN subsections Genesis 1.10.66 writes (prompts/pass-deep.txt), by their heading lines.
const HEADINGS = Object.freeze({
  checklist: "The checklist and its first line",
  inventory: "The inventory",
  parts: "Parts",
  readInFull: "Every file read in full",
  evidence: "Ticks need evidence a reader can check",
  agents: "Parts and several agents",
  commits: "Changes and commits",
  report: "Report"
});
const KNOWN_HEADINGS = new Set(Object.values(HEADINGS));
// The bullets of "Every file read in full" the ledger replaces, by their opening words: the run's own commits keeping a
// file read, splitting a part, the `Deep run:` line in every brief, the host's refusal of a part's tick and the
// person's acceptance, and the read-coverage check.
const REPLACED_BULLETS = Object.freeze([
  "- A file the run's own commits change",
  "- A part too big to read",
  "- Every helper agent's brief carries",
  "- A part is ticked",
  "- Read coverage."
]);
const DEEP_RUN = "\n\nDEEP RUN\n\n";
// The next section of Genesis's prompt: a line of capitals between blank lines, such as PASS REPORT.
const NEXT_SECTION = /\n\n[A-Z][A-Z0-9 -]{2,}\n\n/u;

const bullets = (lines) => lines.map((line) => `- ${line}`).join("\n");

/** The DEEP RUN body's text before its first known heading, then each known subsection, its heading and its text. */
function subsections(body) {
  const lines = body.split("\n");
  const parts = [{ heading: "", lines: [] }];
  lines.forEach((line, index) => {
    const heading = KNOWN_HEADINGS.has(line) && (index === 0 || lines[index - 1] === "") && lines[index + 1] === "";
    if (heading) parts.push({ heading: line, lines: [] });
    else parts.at(-1).lines.push(line);
  });
  return parts.map(({ heading, lines: text }) => ({ heading, text: text.join("\n").trim() }));
}

/** A subsection's bullets but those the ledger replaces; a bullet runs on through its indented and blank lines. */
const withoutReplacedBullets = (text) => text.split(/\n(?=- )/u)
  .filter((bullet) => !REPLACED_BULLETS.some((opening) => bullet.startsWith(opening)))
  .join("\n");

/**
 * A composed prompt whose DEEP RUN section works with the pass's ledger: its checklist subsection becomes the ledger's
 * start, its parts go, the bullets about the brief's run line, a part's refused tick, accepting a part as it is and the
 * read-coverage check give way to the ledger's tick, and its parts and agents become batches and agents, as does the
 * report's account of how the run was done. Everything else Genesis says (the inventory, reading in full, evidence,
 * commits, the report) stays as Genesis wrote it. A prompt
 * with no DEEP RUN, or one whose DEEP RUN has no such checklist (a Genesis that says it itself), is returned as it is.
 * @param {string} prompt the prompt Genesis composed
 * @param {{ pass: string }} run the pass's id, the ledger's name (its Genesis task, such as review)
 * @returns {string}
 */
function withPassLedger(prompt, { pass }) {
  const at = prompt.indexOf(DEEP_RUN);
  if (at < 0) return prompt;
  const bodyStart = at + DEEP_RUN.length;
  const next = prompt.slice(bodyStart).search(NEXT_SECTION);
  const bodyEnd = next < 0 ? prompt.length : bodyStart + next;
  const parts = subsections(prompt.slice(bodyStart, bodyEnd));
  const checklist = parts.find(({ heading }) => heading === HEADINGS.checklist);
  if (!checklist) return prompt;
  const request = /^ {2}Deep run: (.+)$/mu.exec(checklist.text)?.[1].trim() || "";
  const rewritten = parts.flatMap(({ heading, text }) => {
    if (heading === HEADINGS.parts) return [];
    if (heading === HEADINGS.checklist) {
      return [{
        heading: "The ledger",
        text: bullets([
          "Vibe64 keeps this run's files in the pass's own ledger, one line a file, and the plan is the " +
            `run's checklist. ${PLAN_HOLDS_WORK} Where this pass's skill speaks of those, its items are plain items of ` +
            "the plan. A plan already there for this run that is not finished is continued from its first unticked item " +
            "rather than started again; any other is replaced.",
          `${startSentences(pass, request)} The ledger lists the inventory below.`,
          DONE
        ])
      }];
    }
    if (heading === HEADINGS.readInFull) return [{ heading, text: `${withoutReplacedBullets(text)}\n${bullets([TICKS, FIXES])}` }];
    // How the run was done is told in batches, as it worked.
    if (heading === HEADINGS.report) return [{ heading, text: text.replace(/\bparts\b/gu, "batches") }];
    if (heading === HEADINGS.agents) {
      return [{
        heading: "Batches and several agents",
        text: bullets([
          BATCHES,
          BRIEFS,
          BATCH_PROOF,
          "Where your host can run several agents, run as many readers at once as its test budget and limits allow, " +
            "with the plan as their shared record. Coordinate them yourself, and do the cross-subsystem pass and the end " +
            "of the run (the whole-suite question, and the run if the person allows it) yourself, because only the " +
            "coordinator sees every batch. The agents run focused checks only, never the whole suite. A host that runs " +
            "one agent works through the batches in turn.",
          "After the batches, make one cross-subsystem pass for what no batch alone can see, as the skill's \"Deep run\" " +
            "names it for this pass. It is an item with evidence like any other."
        ])
      }];
    }
    return [{ heading, text }];
  });
  const body = rewritten.map(({ heading, text }) => (heading ? `${heading}\n\n${text}` : text)).filter(Boolean).join("\n\n");
  return `${prompt.slice(0, bodyStart)}${body}${prompt.slice(bodyEnd)}`;
}

export { PASS_LEDGER_INSTRUCTIONS, withPassLedger };
