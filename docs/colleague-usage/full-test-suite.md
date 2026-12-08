# The plan's final check (the full test suite)

A plan runs the project's full test suite once, by itself, at its end: once
every item is built, the implementing turn reports the plan finished and the
plan's **Review and Deslop** has completed it, Vibe64 runs the plan's final
check, its **Verification**, so the check proves the reviewed code. Nothing asks
you about it. It runs every part, even after one fails, and reports every
failure: then the plan stops once, listing each failing part, and nothing runs
again until you choose **Fix it** or **Retry** above the message box. A part
that already passed on the same code isn't run again.

## Why no other step runs it

The full test suite is every check the project runs as a whole, such as one
whole run of its tests. It can take a long time, so it runs once per plan:
not during the implementation and not in the plan's Review and Deslop (see
[A plan's steps](plan-steps.md#a-plans-steps)). While an item is being built,
the AI runs only that item's own tests: Vibe64 runs the files the item names
(see [Checklist marks and item statuses](plans.md#checklist-marks-and-item-statuses)).
A turn that runs the whole suite in the shell during the implementation has its
report refused, naming the command, and where the host runs checks, its
`vibe64-helper check` refuses the whole run until the plan's end. Outside a
plan the AI follows the same rule: it runs the whole test suite only with your
OK, which it asks for once the work is complete, saying what will run and
roughly how long.

## What it runs

The plan's Verification is the checks your project's Stack declares under
**Verification**, each part its own entry: its lint, unit tests, database
tests, client tests, browser tests and build. A part missing from Verification
is a part no whole run covers, so if one is missing, ask the coding agent to
declare it. The project's one command for a whole run (`npm run verify`, for
example) runs exactly those parts, once each, the browser tests included, never
just a list of them. The coding agent sets each part up to report how long it
took and its 10 slowest test files, and to take the number of tests run at once
from the computer that runs them, never a fixed number in the project.

An item's own tests run only the files
named. Those files go after the part's Verification command, or after its entry
under **Test files** in the Stack: the test runner's own command for named
files, such as `node --test` or `python3 -m pytest`, which the coding agent
declares when the part's command can't take files (its script names files of
its own, or is the project's own script). First the test runner lists the files
it would run without running a test (pytest, PHPUnit, Pest, rspec, jest,
vitest, node --test, JSKIT, Playwright, go test and cargo test can), and only
when that is exactly the named files do they run; otherwise nothing runs and
the item says why. Your tests keep working the same without Vibe64: the entry
is the runner's ordinary command.

## Where it runs

- **Where the host runs checks** (a test machine, say), Vibe64 has the host run
  the whole Verification once. The chat notes **The plan is built and
  reviewed: Vibe64 runs its final check, the project's whole Verification,
  once.**, and the card above the message box reads **Plan: final check · part
  2 of 4 (unit tests)** (or **Plan: final check** when the host doesn't say
  which part runs).
  - When every part passes, the chat notes **The plan's final check passed:
    …**, and the plan is done: archived and, with **Automatically save
    changes** on, saved.
  - When a part fails, the host stops there (the later parts don't run) and the
    plan stops: **Plan stopped: unit tests failed**, with one message saying
    which part failed and how, its first error lines, the parts not run, and
    where the full log is (`vibe64-helper check follow <id>`).
  - When the check can't run (refused, a machine lost, a time limit), the plan
    stops the same way: **Plan stopped: the final check couldn't run**, saying
    why.
- **Where the host runs no checks**, one AI turn on Senior (**Run the plan's
  final check.**, labelled **The plan's final check**) runs each entry of the
  project's Verification once, in order, every entry even after one fails,
  fixes nothing, and reports: each check, its command, whether it passed and
  its counts, and the failing one's first error lines. It never calls a failure
  pre-existing or environmental. Its pass finishes the plan; a failure stops
  it, with the AI's report as the message.

Once the plan stops, choose:

- **Fix it**: the AI is told what failed (the message, its first error lines
  and the log), fixes it, and reports the plan finished; its Review and Deslop
  and then the final check run again.
- **Retry**: the final check runs again as it is (after a fix of your own, or a
  machine that came back, say).

A message you send while the check runs is never refused: it goes to the AI at
once, and the check runs on to its end. A message pauses the AI's work, never a
running check; only **Stop** stops a check. When the check ends, it passed (the
plan is done), or the plan stops with every failure; if the AI's answer changed
the code meanwhile, a pass counts only for the code it checked, and the plan
waits for **Resume**, which checks the new code. After the editor's
orderly restart or update the check runs again by itself; after a crash the plan
stops and waits for your **Retry**.

## Review and Deslop recorded in Genesis

The plan's Review and Deslop never records itself in Genesis. When the plan's
final check passed where the host runs checks, Vibe64 records Review and
Deslop as completed once the plan is finished (completed, archived and, with
**Automatically save changes** on, saved), and only when Git proves the plan's
review covered exactly what Genesis's own **Since last** runs would have; the
chat says so (**Review and Deslop recorded as completed: …**), or why they stay
unrecorded (**Review and Deslop stay unrecorded: …**). A final check an AI
turn ran records nothing; **Mark done** in Passes can still record them while
the proof holds (see [Mark Review and Deslop done after a
plan](passes.md#mark-review-and-deslop-done-after-a-plan)).

## A plan finished before this change

A plan finished by an earlier release may have left the question **Run the
full test suite?** in the chat. Nothing shows or answers it any more: no
**Yes** or **No** appears above the message box. Ask the AI to run the full
test suite if you still want it for that plan.

## An older plan that lists the whole run

A plan made before this rule may have an item such as **The whole test suite
passes**. The plan's Review and Deslop never ticks it on focused tests, which
would claim a proof that never ran: it rewrites the item, as a plan change
within the agreed outcome, into what its review proves (the focused tests for
the plan's changes pass), notes in Progress that the plan's final check runs
the whole suite once after the review, and reviews the plan again as it now
stands, ticking what the evidence proves.
