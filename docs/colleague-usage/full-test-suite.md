# The plan's Verification (the full test suite)

A plan runs the project's full test suite once, by itself, at its end: once
every item is built and the implementing turn reports the plan finished,
Vibe64 runs the plan's **Verification** before the plan's **Review and
Deslop**, which then sees the results. Nothing asks you about it, and nothing
runs it again. If the implementing turn ended without reporting the plan
finished, **Continue** above the message box runs the Verification first, then
the Review and Deslop.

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

An item's own tests, and a rerun of the items that failed, run only the files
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
  the whole Verification once. The chat notes **Every item is built: Vibe64
  runs the plan's Verification once.**, and the next step above the message
  box reads **Plan: running its Verification**. Vibe64 reads each item's result
  from that run, by the test files the item names and the failed test files
  each part's own output names (node and jskit, vitest, Playwright and pytest
  print them):
  - when nothing failed, the chat notes **The plan's Verification passed: …**
    and the plan's Review and Deslop starts;
  - when the output names an item's test files as failed, that item shows
    **Built** with exactly those files named (**… failed in the plan's
    Verification (…)**), with no run again to confirm it, the chat notes **The
    plan's Verification failed: …**, and the implementation goes on to fix it
    (**Fix what the plan's Verification found.**). The plan can't complete
    while an item failed. Meanwhile the line above the message box reads
    **Plan: fixing what its Verification found**. Once the implementation
    reports the plan finished again, Vibe64 runs only the failed items' tests
    again, never the whole Verification, and the Review and Deslop starts when
    they pass;
  - when a part failed without naming a failed test file (a setup step, a
    crash, a time limit), Vibe64 runs each other item's tests once to find
    out, and sends back only items whose run fails, with the files it names
    (or **its tests' run failed without naming a failed test file**);
  - when the run failed but every item's tests pass (lint, say, or a test no
    item names), no item is blamed: the chat notes **The plan's Verification
    failed outside every item's own tests: …**, the implementation is told
    each failed part's command, exit and named files, fixes it, and the whole
    Verification runs again;
  - when the host can't run an item's tests (a machine lost, say), one AI turn
    runs the Verification instead, as below, told why.
- **Where the host runs no checks**, one AI turn on Senior (**Run the plan's
  Verification.**, labelled **The plan's Verification**) runs each entry of the
  project's Verification once, fixes what it finds, each fix proven by a test
  that failed first, and reports the results plainly: each check, its command,
  whether it passed and its counts. It never runs the suite a second time:
  after a fix it runs that fix's focused tests. It explains every failure and
  never calls one pre-existing or environmental. Items stay **Built** with the
  reason **This host runs no checks for Vibe64.** Then the plan's Review and
  Deslop starts.

## Review and Deslop recorded in Genesis

The plan's Review and Deslop never records itself in Genesis. When the plan's
Verification passed where the host runs checks, Vibe64 records Review and
Deslop as completed once the plan is finished (completed, archived and, with
**Automatically save changes** on, saved), and only when Git proves the plan's
review covered exactly what Genesis's own **Since last** runs would have; the
chat says so (**Review and Deslop recorded as completed: …**), or why they stay
unrecorded (**Review and Deslop stay unrecorded: …**). A Verification an AI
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
the plan's changes pass), notes in Progress that the plan's Verification ran
the whole suite once before the review, and reviews the plan again as it now
stands, ticking what the evidence proves.
