# Run the full test suite after a plan

Once a plan is finished, Vibe64 asks you once: **Run the full test suite?**
**Yes** runs it once in a Senior turn that fixes what it finds; **No** runs
nothing.

## Why no step of a plan runs it

The full test suite is every check the project runs as a whole, such as one
whole run of its tests. It can take a long time, so no step of a plan runs it:
not the implementation and not the plan's Review and Deslop (see [A plan's
steps](plan-steps.md#a-plans-steps)). Each step runs the focused
tests for what it changed. Outside a plan the AI follows the same rule: it runs
the whole test suite only with your OK, which it asks for once the work is
complete, saying what will run and roughly how long.

## What it runs

The full test suite is the checks your project's Stack declares under
**Verification**, each part its own entry: its lint, unit tests, database
tests, client tests, browser tests and build. A part missing from Verification
is a part no whole run covers, so if one is missing, ask the coding agent to
declare it. The project's one command for a whole run (`npm run verify`, for
example) runs exactly those parts, once each, the browser tests included, never
just a list of them. The coding agent sets each part up to report how long it
took and its 10 slowest test files, and to take the number of tests run at once
from the computer that runs them, never a fixed number in the project.

For one change, the coding agent may run only some test files of a part where
the host can (a test machine check that names the files, where the host has
test machines).
Those files go after the part's Verification command, or after its entry under
**Test files** in the Stack: the test runner's own command for named files,
such as `node --test` or `python3 -m pytest`, which the coding agent declares
when the part's command can't take files (its script names files of its own,
or is the project's own script). First the test runner lists the files it would
run without running a test (pytest, PHPUnit, Pest, rspec, jest, vitest,
node --test, JSKIT, Playwright, go test and cargo test can), and only when that
is exactly the named files do they run; otherwise nothing runs and the coding
agent says why. Your tests keep working the same without Vibe64: the entry is
the runner's ordinary command.

The plan's Review and Deslop never records itself in Genesis. Vibe64 records
Review and Deslop as completed once your **Yes** run passes, and only when Git
proves the plan's review covered exactly what Genesis's own **Since last** runs
would have; otherwise they stay unrecorded (see [Mark Review and Deslop done
after a plan](passes.md#mark-review-and-deslop-done-after-a-plan)).

## The question

Once the plan is finished (completed, archived and, with **Automatically save changes**
on, saved), the chat asks, after the save's own note: **Run the full test
suite?** The next step above the message box asks the same, **The plan is
finished. Yes runs the whole suite once.**, with **Yes** and **No**. While the
assistant answers, both stay greyed out, with the reason under them.

## Your answer

- **Yes** sends **Run the full test suite.** as your message, an ordinary
  request: the plan is archived by then, so nothing about it rides on the
  message. Senior runs each entry of the project's Verification once in its own
  turn, labelled **Full test suite**, without the Router (a Custom chat's own
  agent runs it in a Custom chat). Its reply reports the results plainly: each
  check, its command, whether it passed and its counts.
  It fixes what the suite finds, each fix proven by a test that failed first,
  and never runs the suite a second time: after a fix it runs that fix's
  focused tests. It explains every failure and never calls one pre-existing or
  environmental: a missing tool or a refusal by the environment is a defect to
  fix, reported with what is missing. It runs the suite in the session, never
  detached to outlive it. It records no pass itself. When every check passes
  without changing a file, Vibe64 records the plan's Review and Deslop as
  completed while the Git proof still holds, and the chat says so (**Review and
  Deslop recorded as completed: …**), or why they stay unrecorded (**Review and
  Deslop stay unrecorded: …**). The plan stays completed. When it fixed something, the fixes
  are saved like any other finished work (with **Automatically save changes**
  on); when everything passed and nothing changed, nothing is saved.
- **No** runs nothing. The chat notes **Full test suite not run. Vibe64
  won't ask again for this plan.** When the plan's Review and Deslop could have
  been recorded, the note says so: **Review and Deslop stay unrecorded as
  completed, since the full test suite didn't run.** **Mark done** in Passes
  can still record them while the proof holds.
- **Typing a message instead** ends the question too, and that message's turn is
  told what Vibe64 had asked: when it asks for the suite (**yes, run it**,
  say), the AI runs it once; otherwise it does what you asked.

## Asked once

Vibe64 asks only once per finished plan: after Yes, No or another message, it
never asks again, and nothing runs the suite without your Yes or your request.
A plan finished before this question existed is not asked about. Colleague can
explain the question and, at your request, answer it for you through its chat
action: Yes sends that message with the full test suite marked to run, and
No answers the finished plan's request with the No.

## An older plan that lists the whole run

A plan made before this rule may have an item such as **The whole test suite
passes**. The plan's Review and Deslop never ticks it on focused tests, which would claim a
proof that never ran: it rewrites the item, as a plan change within the agreed
outcome, into what its review proves (the focused tests for the plan's changes
pass), notes in Progress that the whole run is offered once the plan is
finished, and reviews the plan again as it now stands, ticking what the
evidence proves.
