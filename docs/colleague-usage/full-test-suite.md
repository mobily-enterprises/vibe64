# The plan's final check (the full test suite)

A plan runs the project's full test suite once, by itself, at its end: once
every item is proven, the implementing turn reports the plan finished and the
plan's **Review and Deslop** has completed it, Vibe64 runs the plan's final
check, its **Verification**, so the check proves the reviewed code. Nothing asks
you about it. It runs every part, even after one fails, and reports every
failure. A failed check gets one fix by itself: Vibe64 sends **Fix it** for you,
as if you had pressed it, and the check runs again. If it fails again, or the
check couldn't run, the plan stops, the AI explains why in the chat, and nothing
runs again until you choose **Fix it** or **Retry** above the message box (see
[When it fails](#when-it-fails)). A part that already passed on exactly the
same code, installed dependencies and Development Env isn't run again, also
when the check stopped after it (Stop, a lost test machine), so **Retry** goes
on from the part where it stopped. Once 20 tests have failed, the
check stops early (see [Stopped after 20 failures](#stopped-after-20-failures)).

When the check runs again after a failure, only what failed runs again (see
[What runs again](#what-runs-again)): a failed part reruns only its failing
test files, saying so first, and their pass completes the part.

Before the final check, while the AI works, a check that failed and is asked
again runs only what failed, as its test runner reported it (the failing tests,
or their files), saying so; once that passes, the next ask runs the whole check
once. A report that doesn't name every failure, such as a crash, runs it whole.
A check of several parts (lint and tests, say) reruns only its failed test
files; its other parts run at the final check.
A check that takes over half as long again, and over 30 seconds more, than its
last pass in the same place says so, naming both times, so a test that grew
slow is noticed. Passes belong to a Development Env, so another chat's session
with different Env values runs its checks itself.

A suite that takes hours can be turned off for a chat: with **Run full test
suite after plan** off in [Chat settings](chat-settings.md#run-full-test-suite-after-plan),
a plan its Review and Deslop completes skips the suite. Where the host has a
quick check (`jskit check` for a JSKIT project, a few seconds), it runs in the
workspace first: passed, the plan is **Done**, archived and (with
**Automatically save changes** on) saved; failed, it gets the same one fix and
check again, then stops unsaved, as a failed suite does. Without one, the plan is **Done** at
once and the chat notes **The full test suite is off for this chat: the plan
is Done without it.** Each item's own tests still run while it is built.
**Retry** of a final check stopped earlier, with the switch now off, finishes
the plan the same way.

## Why no other step runs it

The full test suite is every check the project runs as a whole, such as one
whole run of its tests. It can take a long time, so it runs once per plan:
not during the implementation and not in the plan's Review and Deslop (see
[A plan's steps](plan-steps.md#a-plans-steps)). While an item is being built,
the AI runs only that item's own tests: Vibe64 runs the files the item names
(see [Checklist marks and item statuses](plans.md#checklist-marks-and-item-statuses)).
A turn that runs the whole suite in the shell during the implementation has its
report refused, naming the command, and where the host runs checks, its
`vibe64-helper check` refuses the whole run until the plan's end. One whole
run is allowed: of the code before the plan's changes, from a worktree of the
commit they start from with nothing changed, so a pass can measure the suite
before its work (a test pass's "before"; the plan's final check is its
"after"). A run Vibe64 answers from an earlier pass of the same code shows the
end of that run's output, with its times. Outside a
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
  once.**, and the card above the message box reads **Plan: waiting on
  background commands · the full test suite, part 2 of 4 (unit tests)** (or
  **Plan: waiting on background commands · the full test suite** when the host
  doesn't say which part runs), with ▶ and **Stop**. The working line above
  the message box reads **Still working · waiting on background commands (the
  full test suite, part 2 of 4)…**, and the session's tab shows a busy sign
  (still, a ring, when animations are off) whose tooltip says **Waiting on
  background commands**. The session reads as waiting on background commands
  everywhere its state shows (the session list, Colleague and agents driving
  Vibe64), and an idle project isn't closed while it runs.
  - When every part passes, the chat notes **The plan's final check passed:
    …**, and the plan is done: archived and, with **Automatically save
    changes** on, saved.
  - When parts fail, every part still runs, and then the AI fixes it once by
    itself and the check runs again (see [When it fails](#when-it-fails)).
  - When the check can't run (refused, a machine lost, a time limit), nothing
    in the code failed, so nothing is fixed: the plan stops at once with
    **Plan stopped: the final check couldn't run**, and the AI's next message
    in the chat says which check couldn't run, why and what to do. The plan
    view shows the same headline in its banner.
  - When the check is stopped before it ends (say you asked the AI to stop
    it), nothing failed: the plan stops with **Plan stopped: the final check
    was stopped**, no AI message follows, and **Retry** runs it again.
- **Where the host runs no checks**, one AI turn on Senior (**Run the plan's
  final check.**, labelled **The plan's final check**) runs each entry of the
  project's Verification once, in order, every entry even after one fails,
  fixes nothing, and reports: each check, its command, whether it passed and
  its counts, and the failing one's first error lines. It never calls a failure
  pre-existing, and calls one environmental only with evidence from the
  environment it ran in. Its pass finishes the plan; a failure gets the same
  one fix and check again, and a second failure stops the plan, the AI's report
  (what failed, why, what was tried and what to do) its explanation in the chat.

A host that records its checks' output also shows each part
live while it runs: one compact row above the message box with what runs, where
and its newest output line, which opens the output in a terminal. Its own guide
describes it; standalone Vibe64 shows no row.

## When it fails

The first failure doesn't stop the plan. The chat notes **The plan's final
check failed: Vibe64 has the AI fix it once, as Fix it does, then runs the check
again.**, and Vibe64 sends **Fix it** for you, exactly as your own press would:
your chat shows **Fix what stopped the plan.**, the AI is told what failed (the
message, its first error lines and the log), checks the environment first, fixes
what failed and reports the plan finished; its Review and Deslop and then the
final check run again. If it passes, the plan is Done. If the AI can't fix it,
it ends its turn saying in plain words what failed, why, what it tried and what
you should do, and the plan stops.

If the check fails again, the plan stops: the card above the message box reads
**Plan stopped: tests still failing after one fix**, with **Fix it** and
**Retry**, and nothing else: no part names, commands, check ids, file lists or
error lines. The plan keeps those (which parts failed and how, their first
error lines, the parts not run and each part's log, `vibe64-helper check
follow <id>`) for the AI.

Where the host ran the check, the AI then explains it in one turn of its own,
shown as **What failed in the final check?**. It looks at the environment first
(the services and database, the test machine and its log, the browser, ports
and test data), then writes, in plain words: what failed (each failing part and
the test files it named), why it thinks so (the environment or the code, and
the evidence), what was tried (the one automatic fix) and what you should do:
**Retry** once an environmental cause is fixed, a decision only you can make, or
a fix outside the code. A check that couldn't run gets the same kind of turn,
shown as **Why couldn't the final check run?**, saying which check, why and what
to do. Like every message Vibe64 sends the AI by itself (a plan's next step, its
Review and Deslop), these show in the chat as Vibe64's own rows, never as your
messages. The turn fixes nothing and changes nothing about the plan, which stays
stopped. When you talked to the AI while the check ran, neither the automatic
fix nor this turn starts beside its answer: the card reads **Plan stopped: the
final check failed** (or **couldn't run**) until that answer ends (or, if it
asked you something, until your reply's answer ends), and then the fix or the
turn starts, once. Neither starts when the chat takes no automatic turns or
while a goal runs: then the choice is yours. Pressing **Stop** on that answer
drops them too. Ask the AI
anything: a stopped plan never stops you talking.

Then choose:

- **Fix it**: the AI is told what failed (the message, its first error lines,
  the log and which parts failed), how the check runs again (below), that a
  failure the machine caused (load, a time limit, a broken download, a part cut
  off) gets no code change but an explanation, so you press **Retry**, and that
  it never changes how the project's Verification is split into parts, which
  is your decision. It checks the environment first, fixes what failed, and reports
  the plan finished; its Review and Deslop and then the final check run again
  (only the Review and Deslop, with **Run full test suite after plan** off). If
  that check fails, it gets its one automatic fix again before the plan stops.
- **Retry**: the final check runs again as it is (after a fix of your own, or a
  machine that came back, say); parts that already passed on the same code
  aren't run again, and a failed part reruns only what failed (see [What runs
  again](#what-runs-again)). A failure gets its one automatic fix again too.

### What runs again

The final check runs again after a failure (the automatic fix, **Fix it** or
**Retry**) and reruns only what it must:

- **Nothing changed** (a **Retry** after a machine problem, say): each failed
  part reruns only its failing test files, and every part that passed keeps its
  pass. The part's output starts with a line saying so, for example
  **rerunning only the 1 test file that failed in its last run (check …):
  tests/form.test.js. The rest of the part passed already, so a pass of these
  completes it.**
- **Only the failing test files changed** (the fix was in the tests that
  failed): each failed part reruns only its failing test files, and every other
  test part keeps its pass from the code it passed on. Parts that aren't tests
  (a lint, a type check, `jskit check`) read every file, so they run again.
- **Anything else changed** (the app's code, a shared test helper,
  configuration, installed dependencies, Development Env): every part runs
  again, except one that passed on exactly the new code.

A failed part whose report doesn't say exactly what failed (a crash, a setup
that failed, a run stopped after 20 failures) runs whole. When the failing
files pass, the part has passed: the plan is Done once every part has. When
they fail again, the plan stops as before, and the next run reruns only what
failed this time.

Until then nothing saves the plan's work by itself: **Automatically save
changes** saves nothing even when a request of yours finishes meanwhile, and
the chat notes **Automatic save waits: the plan's final check hasn't passed.
Retry the plan to check and save its work.** The AI's own save command refuses
too. Once the check passes, the plan is Done and saved; your own **Save** saves
the work as it is at any time (see [What the chat
shows](chat-settings.md#what-the-chat-shows)).

### Stopped after 20 failures

That many failing tests means something systemic is likely going on, such as a
broken service or test machine, so the check doesn't grind on. Vibe64 gives
every part of a whole run `V64_TEST_MAX_FAILURES=20` in its environment, so a
test runner the project set up to read it stops itself mid-part; and in any
case, once the parts that ran have failed 20 tests between them, no further
part starts. The card then reads **Plan stopped: the final check stopped after
20 failures**, the AI is told the parts not run (and says which failed), and
**Retry** runs them.

A message you send while the check runs is never refused: it goes to the AI at
once, as a request of its own, and the check runs on to its end. A message
never stops a plan; only **Stop** stops a check. When the check ends, it passed (the
plan is done), or the plan stops with every failure; if the AI's answer changed
the code meanwhile, a pass counts only for the code it checked, and the plan
waits for **Resume**, which checks the new code. After the editor's
orderly restart or update the check runs again by itself, beside your message's
answer if the restart cut that short too (the answer resumes first); after a
crash the plan stops and waits for your **Retry**.

While the check runs, the AI is told, in any turn your message starts, that
the check keeps running, that only **Stop** stops it, that if its turn
changes the code the check's result won't count, and that nothing is saved
automatically until the check passes. A request of yours that finishes while
it runs saves nothing: the chat notes **Automatic save waits: the plan's final
check is running. Its work is saved once the check passes.** **Stop** stops the check,
with or without an AI turn, and reports no failure.

## Run it outside a plan

Passes can remind you to run the full test suite: **Full test suite is due**
appears once 7 days and 20 commits have passed since it last passed on this
app (see [The full test suite reminder](passes.md#the-full-test-suite-reminder)).
Its **Run** asks the AI to run the project's whole Verification once on the
current code, every part even after one fails, check the environment first, fix
nothing, and report each part. Pressing **Run** is your OK for that whole run.
It is refused while a plan's own suite runs (**The plan is waiting on
background commands (its full test suite): run the full test suite once it
stops.**), and while the session's plan still has items to build or is being
built (**This chat's plan is still being built: run the full test suite once its
items are built, or after it ends.**).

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
