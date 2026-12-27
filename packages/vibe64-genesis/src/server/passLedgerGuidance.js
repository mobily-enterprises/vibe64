// How a pass's AI runs a Genesis pass that Vibe64 hosts. 26 Dec 2026: passes come out of plans (the owner's decision).
// A pass makes no plan; its state is Genesis's, in a folder Vibe64 keeps where no agent writes, reached only through
// `vibe64-helper pass`, and it runs Genesis's six steps (started, read, fixed, reviewed, verified, finished), of which
// Vibe64 does the start, the review, the final check, the finish and the save. Genesis owns the pass prompt and its
// skills, which Vibe64 never rewrites: it composes them with the host's variables (GENESIS_PASS_HOST_ENV), so Genesis
// names Vibe64's command and, from its host mode on, only the agent's own steps. Vibe64's session guidance says the
// host's split in its own words.

const STATUS = "`vibe64-helper pass status` says where it stands (Step N of 6) and lists what is unread.";
const BATCHES = "Give the unread files (`vibe64-helper pass status`) to helper agents in batches by directory order, " +
  "about 6,500 lines a batch. A file over that, or one a reader couldn't finish, is a batch of its own with explicit " +
  "line ranges, which join up.";
const BRIEFS = "A helper's brief says only what to read and what to report: each finding with its file and lines. It " +
  "needs no run line: Vibe64 sees the reads of every agent of this session.";
const TICKS = "After each batch, run `vibe64-helper pass tick <the batch's files>`: it ticks each file an agent of this " +
  "session received whole since the pass started. Nobody's word ticks a file; one the tick names as not read whole goes " +
  "to a reader again, in line ranges when it is long. A tick is never undone.";
const ADD_LEAVE_OUT = "A file the person names goes on with `vibe64-helper pass add <file>`. One to leave out, at their " +
  "word or on your own, goes with `vibe64-helper pass leave-out <file> --reason '<why>'`, which then waits for the " +
  "person's own Leave out or Add in the chat's Passes: tell them which files wait and why, and go on with the rest.";
const FIXES = "For each finding, commit its fix with the test that proves it, run `vibe64-helper pass fix add " +
  "'<summary>' --test <file>... [--file <file>...]`, then `vibe64-helper pass fix check <n> --commit <sha>`: Vibe64 runs " +
  "that test on a test machine on the session's HEAD, green there and red there with the commit's other changes " +
  "reverted (when they don't revert cleanly, red on the commit's parent with its test files laid on it and green at the " +
  "commit), and records both results: never run or report them yourself. A finding that needs no change is dismissed " +
  "with its reason: `vibe64-helper pass fix dismiss <n> --reason '<why>'`. A fix never sends a file back to be read.";
const VIBE64_ENDS = "When nothing is unread or waiting and every finding is proven or dismissed, end your turn. Vibe64 " +
  "then runs the Review and Deslop of the run's changes (its findings come back to you the same way), the final check " +
  "on test machines, finishes the pass (its record commit) and saves.";

// What the session guidance says, for every pass, whatever a prompt or skill Genesis gives the AI says of the steps.
const PASS_LEDGER_INSTRUCTIONS = "Passes: a Genesis pass runs in no plan, never in `vibe64-helper plan`: its state " +
  "is Genesis's, which Vibe64 keeps where no agent writes, reached only through `vibe64-helper pass` (`--help`). Vibe64 " +
  `starts a pass and says so in the pass's turn; ${STATUS} A pass "since it last ran" runs since its last record ` +
  "(since-last), never since another commit, whose run finishes without a record. " +
  `${BATCHES} ${BRIEFS} ${TICKS} ${ADD_LEAVE_OUT} ${FIXES} ${VIBE64_ENDS} Of the pass commands Genesis's prompt or a ` +
  "pass's skill names, yours are status, tick, add, leave-out and fix add, check and dismiss: Vibe64 runs start, step, " +
  "review, verify, finish and queue itself, and abandon is the person's, from the chat's Passes; it refuses them from " +
  "you, so when your part is done, end your turn. Run only focused checks: never lint, the whole suite or a final " +
  "check yourself.";

// What Genesis reads, when it composes a pass's prompt or runs a pass command, to host the pass here: the command its
// prompts and refusals name, and the host whose own steps its prompts leave to it (Genesis's host mode). Genesis
// composing a prompt in this process reads them from `process.env` (genesis-compiler's passCommandName).
const GENESIS_PASS_HOST_ENV = Object.freeze({ GENESIS_PASS_COMMAND: "vibe64-helper pass", GENESIS_PASS_HOST: "vibe64" });

export { GENESIS_PASS_HOST_ENV, PASS_LEDGER_INSTRUCTIONS };
