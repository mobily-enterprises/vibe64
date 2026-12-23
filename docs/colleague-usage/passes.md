# Run a pass on your app

A pass is one kind of improvement the AI makes to your app in one go, such
as **Deslop** (simpler code that does the same thing), the **UI pass**
(screens in line with the project's UI guidance), **Review** (a test for each
behavior the app should have, and each defect it finds fixed after its failing
test) and the other passes Genesis offers: **Quality pass**, **Data pass**,
**Security pass**, **User experience pass**, **Speed pass** and **Test pass**
(a test suite that proves what the app does, quickly), and two that run only
when you name them: **Visual identity** (the app's own look: one seed colour,
artwork, a logo, empty states, a loading screen and a sign-in page; it decides
the look once, so you ask for it once a first working version exists, and
again only for a rebrand or a big new area) and the **UI masterclass pass**
(the whole app's screens rebuilt to the design system's own standard: rare,
long and costly). Genesis writes what each pass does and the runs it offers;
Vibe64 lists them and suggests one now and then.

A pass runs only when you start it: from the Passes list, from a suggestion,
or by asking in the chat. No pass ever runs by itself, after a plan, at the end
of a turn or on Save. A finished plan has one step of its own that Vibe64
starts, its **Review and Deslop** (see [A plan's
steps](plan-steps.md#a-plans-steps)); that is part of the plan, not a run from
this list, and it never counts as a **Review** or **Deslop** pass (see [A
plan's Review and Deslop is not a pass](#a-plans-review-and-deslop-is-not-a-pass)).
Every pass you start is an ordinary request of its own: it never joins a plan,
and a plan has no list of passes.

## Open the Passes list

Select the checklist button (**Passes**) in the row under the main chat's
message box. On a phone the list opens as a sheet from the bottom of the
screen; on a wider screen it opens above the button.

The list is compact: one line per pass, in the order passes run (Genesis's
Master pass order: **Review**, **Test pass**, **Security pass**, **Data pass**,
**Quality pass**, **Speed pass**, **User experience pass**, **UI pass**,
**Deslop**), with a tick, its name and when it was last completed in this
project, date and time in your own clock, with the number of files changed
since then (**Last: Dec 12, 10:55 AM · 1,897 files changed since**), or
**Never completed**, then its info button. The count is of files, not commits:
a Save folds a session's work into as few commits as it can, so one Save can
change thousands of files. It counts the files that differ between the saved
commit that carries the pass's last record (see [When a pass is
finished](#when-a-pass-is-finished)) and the app as it is now. A pass whose
record has no such commit (one completed with an older Genesis, whose record
keeps only the time, or one whose commit has left the app's history) shows only
**Last:** and its date and time, with no count. The info button (**About
Deslop**, say) opens the pass's description, and why it can't run when it
can't. Genesis keeps the date: it records it when the pass is finished, in the
project's own files, so it travels with the project and counts passes finished
in any session. After them, under **One-off passes**,
come the passes Genesis runs only when you name them, **Visual identity** and
the **UI masterclass pass**: each line has its own **Run** instead of a tick.
Above the passes, a **Full test suite** row says when the project's full test
suite last passed on this app, with the number of commits since (**Last
passed: Dec 12, 9:05 AM · 4 commits since**, or **No passing run recorded**
when Vibe64 has no record of it), with its own **Run** (see [The full test
suite reminder](#the-full-test-suite-reminder)).

## Run passes

Select passes as you select emails: tick a pass, or click anywhere on its line.
The selected lines are tinted, and the bar above the list says how many are
selected (**3 selected**) with **Run**. The bar's own tick works as a mail
list's: with nothing selected it selects every pass that can run with others
(**Review**, **Test pass**, **Security pass**, **Data pass**, **Quality pass**,
**Speed pass**, **User experience pass**, **UI pass** and **Deslop**); with
any selected it clears the selection.

Select **Run**. A small dialog asks what the run covers:

- **Since it last ran**, chosen already: each pass covers the changes since
  the saved commit that carries its last record in this project, judged
  against the whole app. A pass that has
  never completed here covers the full codebase, and the dialog says so: **It
  has never run here, so this covers the full codebase.** for one pass, or names
  the ones that never ran when you selected several (**None of them has run
  here yet, so they cover the full codebase.** when none has).
- **The full codebase**: every file of the app, as it is now: the project's own
  code and screens in every part of it, never generated, vendored or dependency
  files.

Select **Run** in the dialog, or **Cancel**. The dialog and the list close and
main chat sends the request as your message. One selected pass sends the
request Genesis writes for it, such as **Deslop the whole app.** Several
selected send a message such as **Run Security pass, Data pass and Deslop since
their last completed run.**, and the passes run one after another, in Genesis's
order, each to the end before the next, in one request of their own.

**Visual identity** and the **UI masterclass pass** run only on their own, from
their line under **One-off passes**: its **Run** opens the same dialog for that
pass alone, and leaves your selection as it is. They are never selected, and
the bar's tick leaves them out (their info says **Runs only when you ask for it
by name, on its own: never with other passes.**).

When the project has connected repositories (**Project settings → Connected
repositories**), every run covers this session's own copies of them too, at
`../connected/<name>`: a full-codebase or section run reads and fixes the code
there that the app is built from, a run since the last one reads the changes
made there as well, and the pass's final reply says which repositories it
covered.

A pass runs as a request of its own on your **Senior** model (a **Custom**
chat's on its Custom model); it doesn't change your chat mode, and it never
touches an open plan. Save its work as usual, or let **Automatically save
changes** save it once the work is finished.

You can also type a pass in main chat: **Deslop**, or **UI pass: the bookings
pages**, runs as that pass's own request on Senior, and a message such as
**Run the Security and Data passes** is an ordinary request the AI carries out
with Genesis's passes. **Visual identity** and the **UI masterclass pass** run
only when you name them, such as **Run the Visual identity**. A message steered
into a running turn is a steer, never a pass.

In a lesson or **Fix it with AI**, typing **Deslop** or **UI pass** works on
your own changes for the current task, in its own turn.

Only a run of a pass over the full codebase or since its last run counts as
the pass, once its plan is finished (see [When a pass is
finished](#when-a-pass-is-finished)); a pass over a section of the app is not
recorded as the pass.

**Run** is unavailable while:

- the AI is working: the list says **A pass starts when the AI is idle.
  Wait for the current turn to finish, or stop it.**
- a goal is unfinished: the list says **A pass can't start during a goal.
  Continue it above the message box, or cancel it in Goal, first.**

If a pass is refused anyway, for example because a turn started at the same
moment, the dialog shows the reason. Nothing starts; select **Run** again once
the chat is free.

## A deep run reads every file in full

A deep run, which you ask for in the chat (for example **Run every pass
deeply**, or **Review the whole app deeply**), works through the whole app, or
the changes since a commit you name, part by part. The AI saves it as a plan:
its first line names the run (`Deep run: …`), and each part lists its files.
When the plan is made, Vibe64 records the run's **inventory**: every file the
run covers, from Git, connected repositories included, without lockfiles,
Genesis's own files, binary files and the files the project marks generated
(`linguist-generated` in its `.gitattributes`, as GitHub reads it: for example
`src/catalogue/settled.js linguist-generated`). A generated file is never read
line by line, so no part ever asks you to accept one as it is. The parts must
cover the inventory exactly: Vibe64 refuses a plan that leaves a file out,
names a file that is not there, or puts one file in two parts, and names the
files.

A part is ticked only when Vibe64 has proven every one of its files was **read
in full**. Vibe64 works this out from the tool calls the AI and its helper
agents actually made, never from what they report: a file counts when what the
AI was shown is every line of the file as it is now, whether it read it with
Read or printed it with commands such as `cat`, `nl -ba` or `sed -n`. Searches
(`grep`, `rg`), `head`, `tail` and output cut short never count, and a file
changed after it was read must be read again, unless the change is the
session's own fixes, committed or not, as they were when the plan's **Review
and Deslop** started: those stay read, because Review and Deslop judges the
pass's own fixes through their changes. So a pass that fixes what it finds no
longer asks you to accept the parts it fixed. A change from outside (main's
changes an **Update** or **Save** brought in, or a branch brought in) or an
edit made after the Review and Deslop started still needs a new read. A helper agent's reads count
when its brief names the run. A part too big to read is split into smaller
parts, never searched. Vibe64 measures Claude Code and Codex; with OpenCode it
can't measure reads, so it refuses the ticks and says so.

The same check is available to any AI in the session, outside a deep run:
`vibe64-helper coverage read <files>` says which files its agents read in
full, partly or not at all, as they are in the working tree or at a commit
(`--at HEAD`, say), and `--since-turn` or `--since-time` counts only recent
reads. It sees only this session's recorded conversations: reads in another
session, or in a conversation an AI tool no longer keeps, are not counted.

A run since the last one (or since a commit you name) reads only what changed:
Genesis lists each changed piece of a file with ten lines around it, and each
part names those pieces as `path:start-end`. A piece counts once every line of
it was read. When the changes reach half of the app's code, the run covers the
whole app instead, file by file, and says so.

A Master pass has a live page from the start, without asking: as soon as its
first pass writes its plan, Vibe64 publishes **Passes: Master pass**, a page
everyone on the project can open, and the chat shows **Master pass started**
with its link. The page leads with what is happening now: **Right now:** and
the step in words, as the Master pass's own notes say it, then the pass
running, or **Re-checking what <pass> changed** during a catch-up round, with
each catch-up's own checklist. How far the work is comes from the session's
plan, the same count the plan bar shows: **Plan: 52 of 157 built · 33%**, say.
When the notes list the running pass's steps, the page also shows which step it
is on (**Step 1 of 5: Read every part · 10 of 149 parts**, say), with each step
ticked or not; a step with nothing to do (0 of 0) counts as done. While the
session has a plan, the bar follows the plan's count, never the steps, so it
can't disagree with the plan bar; during a catch-up round the plan is the
catch-up's, and the pass the round follows keeps its steps' own bar. The pass's
checklist follows in one line (**Checklist: 1 of 157 items
ticked**: an item is ticked once its fixes are measured and its tests pass).
Then **N of M passes done**, a step for each pass, or **Every pass is done** at
the end.

Under the page's title, after when the page was last updated, it says when each
of its sources was last written: **plan: 23 Dec, 08:31 · ledger: written 22 Dec,
18:34**, say. The plan's time is when the AI last updated the plan; the
ledger's is when it last wrote the Master pass's notes, where **Right now:** and
the steps come from. A ledger time that stays put while the plan's moves on
means the AI stopped keeping its notes: those words and steps are that old,
and the plan's count is the current one.

Below that it shows:
- **Needs you**, when the run needs you: an open question, something the run
  lists for you, or the whole test suite waiting for your OK.
- Each pass with its state, its own checklist, items ticked or not, and its
  catch-up runs folded inside it. The pass running now is highlighted, with a
  **now** pill, its step in words and, when the notes list its steps, a small
  bar with the step it is on and the plan's count. A pass's commits read
  **N fixes in all** when they count its catch-ups' fixes too.
- Passes undoing each other's changes.
- The newest 15 changes, with a count of the rest.
- The whole test suite's answer.

Vibe64 updates it as the run's plans change, at
most every 30 seconds (a change made sooner shows once the 30 seconds pass);
no AI turn is spent keeping it current. A later Master pass in the same session
uses the same page, and the chat shows its link again. It is in **Pages** like
any other page.

If someone changes the page's layout by hand (an AI asked to improve it, say),
Vibe64 keeps that layout for good and only keeps its data current, even when a
newer Vibe64 brings a newer layout; the chat's **Master pass started** note
says so. A page nobody changed gets Vibe64's newer layout by itself. To go back
to Vibe64's layout, delete the page in **Pages**; the next update publishes it
again.

If you ask the AI for an overview of the run, it gives you this page's link
rather than building a page of its own. To watch a single pass this way, ask
the AI to run `vibe64-helper passes page --run <pass>`, which gives that pass a
page of its own; `vibe64-helper passes page` prints the Master pass page's link
again.

To see where a deep run stands, open the plan (the document button beside the
usage percentage). Above **Plan** and **Progress**, **Deep run** shows the
inventory's size and, for each part, **Files**, **Read in full** and
**Missing**; open **Files not read in full** to see which.

### Accept a part as it is

Only you can let a part through without its files read in full. When a part
can't be read in full, the AI asks you in the chat, as a numbered question such
as **[1] Accept “Part 7: catalogue” as it is? Its settled.js is 291,375
lines.** Answer **Yes** (or **Accept**), with your reason after it if you like,
and Vibe64 records your answer as the acceptance, with your name and your
reason (the AI's why when you give none); **No** accepts nothing. You can
answer while the AI is working: your answer is never held up. The part's tick
then goes through, the plan shows **Accepted as is** and **Accepted by** you
with the reason, and Progress records it under **Accepted as is**, so it stays
on the plan in History. The plan itself has no Accept button. The AI can't
accept a part, and neither can Colleague: only your own message counts. If the
part's files change (the AI splits it, say), the new part is judged again. A
file the project marks generated never needs accepting: it is not in the
inventory.

## When a pass is finished

A pass run works through its scope as a plan (see [A deep run reads every file
in full](#a-deep-run-reads-every-file-in-full)), and the pass is finished when
that plan is archived completed: Vibe64 archives it once its final check
passes (or as soon as its Review and Deslop completes it, with **Run full test
suite after plan** off), or you archive it yourself once it is completed, for
example after its final check failed and you decide the work is done
(Colleague can do that archive for you, at your word). The AI in the chat never finishes
a pass: no step of a pass asks it to record one, and its own archive of a plan
records nothing.

In the same step that archives the plan, Vibe64 hands the plan's own request
(its `Deep run:` line) to Genesis, which decides whether it ran a pass, and
which. If it did, Genesis records the pass in the project's own files and
commits that change alone, in the session, with the line **Pass finished:
Security pass at 1a2b3c4** (the pass, and the commit it was finished at). When
the AI recorded a commit message for the work as it stands (see [The commit
message](github-work.md#the-commit-message)), that message becomes the record
commit's message, with Genesis's line as its last paragraph, and is used up;
otherwise the line alone is the message. The
chat's **Completed plan archived** note, or the notice of your own archive,
adds **Pass finished: Genesis recorded it in a commit of its own, and Save
keeps the pass's work, ending with that record, as a commit of its own on
main.** If Genesis can't record it, the note says why instead. A plan that is
not a pass run makes no commit, and no plan is ever recorded twice.

A plan that ends before it completes (you archive it while it is being built,
or while it waits for you or is paused there) records nothing, and saving
partway through a pass records nothing either: a Save while the pass's plan is
still being built, checking, waiting for you or paused saves the work so far, as any Save does, and the pass stays unfinished.

A Master pass is different: however it ends (it finishes, you stop it, it
fails, its plan is archived unfinished, or a new request replaces it), Vibe64
has Genesis record what it did in each pass that had settled, at the commit
that pass had seen through, in a record commit of its own that Save keeps; the
passes that had not settled keep their earlier records. The chat says which
passes were recorded. If the Master pass logged no run, or its log is another
run's, nothing is recorded and the chat says why. If Genesis can't record it,
the note says why and offers **Retry**.

### Save keeps the pass's work as a commit of its own

Save folds the session's work into one commit on main, unless the session holds
a **Pass finished** commit. Then Save splits there: everything up to and
including the record becomes one commit on main, with the record's message
(what the work was, then **Pass finished: …**), and the work after it becomes
the next commit, named as Save names any commit. Each further record splits again. Genesis marks the pass
at the commit on main that carries its record, so the pass's work, and only it,
comes before the mark, whenever you save; **Last:** and the files changed since,
in this list, count from that commit. A session saving to a pull request's
branch gets the same commits there.

Work the pass left uncommitted when its plan was archived comes after the
record, so the pass's next run since its last one reads it again.

**Update this session** keeps the boundary too, so automatic save, which runs
Update first when main has newer saved work, keeps it as well. Update brings
main's newer work in and rebuilds each **Pass finished** commit on it as a
commit of its own, with its message, holding that pass's work and its record;
the work after the last record stays as your uncommitted changes, as Update
leaves all your work otherwise. The Save after it splits at each record as
above. When a pass's work conflicts with main's newer work, the passes before
it keep their commits, and that pass's record, with everything after it, joins
your uncommitted changes, so the next Save makes it part of one commit with the
work after it. Update still stops for the conflict review as usual whenever
your work as a whole conflicts with main's.

## A plan's Review and Deslop is not a pass

A finished plan's **Review and Deslop** is a light review and deslop of the
plan's own changes, since the commit the plan started from, the plan's last
step. It never runs either pass over the whole app: a plan with no recorded
starting commit (every plan records one since 8 Dec 2026) still gets its
Review and Deslop, the AI reviews and deslops the plan's changes from Plan and
Progress, and its reply says the plan had no starting commit. It never counts as a run of the
**Review** or **Deslop** pass, whatever it covered and whether or not the plan's
final check passed: Vibe64 records neither in Genesis, the chat says nothing
about recording them, and nothing in Passes marks a pass done. A pass's mark
(**Last:** on its line, and the files changed since) moves only when a run of the
pass itself is finished (see [When a pass is finished](#when-a-pass-is-finished)):
run from this list, from a suggestion, or when you ask for it in the chat.
To have Review or Deslop count after a plan, run that pass.

## Which Genesis runs the passes

Every project runs its passes with the Genesis this Vibe64 runs, whatever its
language and whatever `genesis-compiler` version its `package.json` lists, so
every pass this Vibe64 offers runs in every project. A project never needs to
list Genesis, install it or update it for passes.

The one exception is Genesis's own source repository (its `package.json` is
named `genesis-compiler`), which runs passes with its own source. There the
list can say that this source cannot run passes, such as **This Genesis source
(genesis-compiler 1.10.15) cannot run passes.**, that it lacks one pass, or
that it runs passes differently from this Vibe64's Genesis (**… runs passes
differently from genesis-compiler 1.10.25. Update the older of the two.**).
Such a pass is listed without run buttons and never suggested.

## Suggestions

Now and then a short suggestion appears above the message box, such as
**Your app has changed a lot since Quality pass was last completed. Run it
again? 1,897 files changed in 25 days.**, or **Data pass has never been
completed on this app. Run it? 212 files so far.** (a pass that never
completed counts every file in the app). It appears only while the chat is
idle: no turn running, no goal, and nothing typed in the message box. One
pass is suggested at a time, and the same pass heads the Passes list in a
suggestion row, **Quality pass is due**, with **Run** (since its last run when
it has one, otherwise the full codebase), **Later** and **Dismiss**.

Each pass has an interval, from Genesis's advice on when to run it:

| Genesis suggests running it | Passes | Suggested again after |
| --- | --- | --- |
| after each change | Deslop, UI pass, Review | 7 days and 20 files changed |
| every few weeks of active work | Quality pass, Data pass, Security pass, User experience pass, Speed pass, Test pass | 21 days and 30 files changed |

A pass is suggested once both parts of its interval have passed since it
last completed: the days, and that many files changed since the saved commit
that carries its last record. A pass that was never completed is suggested once
the app has that many files in all, and comes first; otherwise the one most
overdue for its interval is suggested. A pass whose line shows no count (see
[Open the Passes list](#open-the-passes-list)) is not suggested until it
completes again.
**Visual identity** and the **UI masterclass pass**, which Genesis runs only
when you ask for them by name, are never suggested.

- **Run** starts the pass since its last completed run, or over the full
  codebase when it has never completed, as the Passes list's **Since it last
  ran** does.
- **Later** hides the suggestion for a week.
- **Dismiss** hides it until that pass runs and completes again.

A suggestion only offers: it never starts a pass by itself.

### The full test suite reminder

The project's full test suite (every part of its Verification) is suggested
the same way, competing with the passes for the one suggestion: **Full test
suite is due** heads the Passes list, and above the message box it reads **The
full test suite hasn't passed on this app for 9 days and 31 commits. Run it?**,
or **Vibe64 has no record of the full test suite passing on this app. Run it?
24 commits so far.** It is due once 7 days and 20 commits have passed since it
last passed, like a pass Genesis suggests after each change; with no pass
recorded, once the app has 20 commits in all, and then it comes first. It
counts commits, not files: Vibe64 records only when it passed, not a commit to
count files from. It is not a Genesis pass.

Vibe64 records a pass when a plan's final check passes, and, where the host
runs checks, when you have had every part of the Verification run and pass on
the same code. One part passing is not the suite passing, a plan finished with
**Run full test suite after plan** off records nothing, and a project whose
suite passed before this reminder existed starts with no record.

- **Run** asks the AI, in a request of its own on Senior, to run the project's
  whole Verification once on the current code (every part even after one
  fails), check the environment before blaming the code, fix nothing, and
  report each part with its counts. Your **Run** is your OK for that whole
  run. It is refused, saying why, while a plan's own full test suite runs or
  while the session's plan still has items to build or is being built. See
  [The plan's final check](full-test-suite.md).
- **Later** hides the reminder for a week.
- **Dismiss** hides it until the full test suite passes again.

## Who can run passes

Passes run on the workspace owner's main chat, so the **Passes** button and
suggestions appear for the owner only. A team member asks the owner, or types a
pass, such as **Deslop**, in the chat, which waits for the owner's approval like
any other message.

## Ask Colleague

Colleague can explain the passes, selecting and running them, a
plan's steps and its Review and Deslop (which never counts as a pass), how a
deep run's parts are counted and how suggestions work, the Full test suite reminder included. Accepting a part as it is stays yours. At your word it can archive a completed plan, as the plan viewer's
**Archive** does, which finishes the pass that plan ran. It
can start passes for you by sending them to main chat, one or several with a
run, each as a request of its own. It never carries on, pauses or resumes a
plan: a plan waiting for you goes on with your own next message, and a paused
one with your **Resume**.

