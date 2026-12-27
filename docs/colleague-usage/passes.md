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
Every pass you start is an ordinary request of its own, and a plan has no list
of passes. A pass never joins a plan that is being built: started between that
plan's turns it is refused until the plan is paused or ends. A Genesis pass
makes no plan: Genesis keeps its state and its six steps (see [A pass reads
every file in full](#a-pass-reads-every-file-in-full)), and a Master pass runs
its passes one after another (see [A Master pass](#a-master-pass)).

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

While a pass runs in the session, a row at the top of the list names it and
the step it is at, as Genesis counts its six steps: **Security pass**, **Step
2 of 6: Read**. The steps are **Started**, **Read** (every file read or left
out), **Fixed** (every finding proven fixed or dismissed), **Reviewed** (its
Review and Deslop), **Verified** (the project's Verification passed) and
**Finished** (Genesis recorded it). The row has no buttons: it only says where
the pass is.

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
  against the whole app: Vibe64 starts it since that record (Genesis's
  since-last), never since another commit, whose run would finish without a
  record. A pass that has
  never completed here covers the full codebase, and the dialog says so: **It
  has never run here, so this covers the full codebase.** for one pass, or names
  the ones that never ran when you selected several (**None of them has run
  here yet, so they cover the full codebase.** when none has). A pass whose last
  record names no saved commit in the app's history covers the full codebase
  too, and the dialog says **Vibe64 can't tell what changed since it last ran,
  so this covers the full codebase.**, or names it when you selected several.
- **Read every file again**: sends the pass's whole-app request, and Vibe64
  starts the pass over the whole app, so its file list holds every file of the
  app, as it is now, even for a pass done before: the project's own code and screens in every part of it, never
  generated, vendored or dependency files (see [A pass reads every file in
  full](#a-pass-reads-every-file-in-full)).

Select **Run** in the dialog, or **Cancel**. The dialog and the list close and
main chat sends the request as your message. One selected pass sends the
request Genesis writes for it, such as **Deslop the whole app.** Several
selected send a message such as **Run Security pass, Data pass and Deslop since
their last completed run.**, and the passes run one after another, in Genesis's
order, each to the end before the next, in one request of their own. With
every pass selected, Run starts Genesis's **Master pass** instead, when it can
run here (see [A Master pass](#a-master-pass)).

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
chat's on its Custom model); it doesn't change your chat mode. A Genesis pass
makes no plan and leaves the chat's plan as it is: Vibe64 starts the pass in
Genesis, which keeps its files, findings and steps (see [A pass reads every
file in full](#a-pass-reads-every-file-in-full)), and the pass's first turn
tells the AI so. The AI commits its own work as it goes, in small commits of
one finding or concern each, and leaves none of it uncommitted; it never pushes
or deploys. **Deslop** and the **UI pass** you type in main chat (below) work
on your own changes and commit nothing: save their work as usual, or let
**Automatically save changes** save it once the work is finished.

You can also type a pass in main chat: **Deslop**, or **UI pass: the bookings
pages**, runs as that pass's own request on Senior, and a message such as
**Run the Security and Data passes** is an ordinary request the AI carries out
with Genesis's passes, in any chat mode, **Custom** included (a mode only
chooses the model); they make no plan. Typing **Master pass**
starts Genesis's Master pass (see [A Master pass](#a-master-pass)). **Visual identity**
and the **UI masterclass pass** run only when you name them, such as **Run the
Visual identity**. A message steered into a running turn is a steer, never a
pass.

In a lesson or **Fix it with AI**, typing **Deslop** or **UI pass** works on
your own changes for the current task, in its own turn.

Only a run of a pass over the full codebase or since its last run counts as
the pass, once it is finished (see [When a pass is
finished](#when-a-pass-is-finished)); a pass over a section of the app, or
since a commit you name, finishes without being recorded as the pass.

**Run** is unavailable while:

- the AI is working: the list says **A pass starts when the AI is idle.
  Wait for the current turn to finish, or stop it.**
- a goal is unfinished: the list says **A pass can't start during a goal.
  Continue it above the message box, or cancel it in Goal, first.**

If a pass is refused anyway, for example because a turn started at the same
moment, the dialog shows the reason. Nothing starts; select **Run** again once
the chat is free.

## A pass reads every file in full

A pass, which you ask for in the chat (for example **Run every pass**, or
**Review the whole app**), works through the whole app, or the changes since
it last ran, file by file. It runs in no plan: Genesis keeps its state (its
list of files, a **ledger** of one line a file, its findings and its steps) in
a folder of the editor's own that no AI can write, and the AI reaches it only
through `vibe64-helper pass`.

A pass runs in six steps, and `vibe64-helper pass status` names the one it is
at (**Step 2 of 6: Read**, say):

1. **Started**: Vibe64 starts the pass, and Genesis lists its files.
2. **Read**: every file on the ledger is read whole and ticked, or left out,
   with none waiting for you. The AI does this.
3. **Fixed**: every finding is proven, or dismissed with its reason. The AI
   does this.
4. **Reviewed**: Vibe64 sends the Review and Deslop of the pass's changes,
   since the commit it started from; what it finds goes back to step 3.
5. **Verified**: Vibe64 runs the project's Verification on test machines.
6. **Finished**: Vibe64 has Genesis record the pass (see [When a pass is
   finished](#when-a-pass-is-finished)), then saves.

Each step needs the one before it, and a commit after the review or the final
check takes the pass back to that step.

When the pass starts, Genesis lists every file of the session's source and
leaves out, each with its reason, what no one reads line by line, as its own
scope rules say: links, generated files and build output, vendored and
dependency folders, lockfiles, binary files and Genesis's own files. What it
leaves out by these rules needs nobody, so a pass never stalls waiting for you
over them. To add a file, just say so at any time: the AI puts it on the
ledger, a file left out too (`vibe64-helper pass add`). A file you don't want
read you leave out yourself, in **Passes** ([Leave a file out](#leave-a-file-out));
a file the AI leaves out waits there for you.

The AI gives the files to helper agents in batches by directory order, about
6,500 lines a batch; a file longer than that, or one a reader couldn't finish,
is a batch of its own, read in line ranges that join up. A helper's brief says
only what to read and what to report. After each batch the AI runs
`vibe64-helper pass tick`, and a file is ticked only when Vibe64 saw an agent
of this session (the AI or any of its helpers) receive it **whole** since the
pass started, never from what they report: Read to the last line, or commands
such as `cat`, `nl -ba` or `sed -n` whose output is every line of it (one
by one, or in a `for` loop over the files' names), ranges
joining up across agents. Searches (`grep`, `rg`), `head`, `tail` and output
cut short never count. A read counts against the file as it was then, and a
tick is never undone: the pass's own fixes never send a file back to be read.
Vibe64 measures Claude Code and Codex; with OpenCode it can't measure reads,
so it ticks nothing and says so.

Each finding is a fix the AI commits with the test that proves it, then names
to Vibe64 (`vibe64-helper pass fix add`, then `vibe64-helper pass fix check`
with the fix's commit). Vibe64 runs that test on a test machine, on the
session's current commit (HEAD), so the pass's later fixes count on both sides
(a fix committed before the fix that lets the app start is still proven): it
must pass on HEAD, and fail on HEAD with the fix commit's changes to every
other file reverted, the tests and the Stack staying as HEAD has them. The
tests are every test file the fix commit changed: the finding's, and their
helpers under the project's test folders (a Playwright spec's `chunks.js`
beside it), never a source file. When those changes don't revert cleanly on
HEAD (a later commit changed the same lines), the test must still pass on
HEAD, and fail on the commit before the fix with HEAD's versions of those
test files and Stack laid on it. The result says which way it ran and why:
each run's reference ends with `current-tree on HEAD <commit>` (and `with
<fix> reverted` for the failing run) or `fallback-parent-with-todays-tests`
(`on HEAD <commit>`, and `on <parent> with HEAD <commit>'s tests` for the
failing run), naming the commits and what Git said. Vibe64 reads each run's result from the tests
it ran, never from its exit alone: a run whose runner ran none of the
finding's tests, or whose results it can't read, is refused with "runner
<runner> ran none of <files>" (or why its results can't be read), and nothing
goes to the finding. Only then is the finding proven, and the AI
never reports those results itself. Only commits count: the check is refused
while a tracked file has uncommitted changes, when the commit or HEAD doesn't
hold the finding's tests, and when the commit isn't one of the pass's own
commits (made after the pass started) in HEAD's history. When Vibe64 can't
read the session's source to tell which of the tests the commit or its parent
holds, or to revert the fix's changes (its Git timed out or was refused), the
check is refused with "Vibe64 couldn't read <what>: <why>"; nothing ran, and
running the same fix check again checks it. A finding that needs no change is dismissed with its reason.

A finding names its kind of fix with `--kind` on `vibe64-helper pass fix add`:
**behaviour** (the default: the code was wrong, and its test fails without
the fix), **coverage** (the code was right but no test covered it: the AI
also gives `--break <patch>`, a file of the source holding `git diff` output,
named from the source's root, that breaks the code the new tests protect
without touching one of them; a helper or script under a test folder that
they check is code they protect, which a break may change) or **harness** (the tests themselves were wrong or
slow: the same tests must run, with nothing more skipped). Vibe64 reads the
break from the source itself and refuses one outside the source, reached
through a link out of it, or missing; a coverage fix without a break, or a
break with another kind, is refused before anything is recorded, and
Genesis's own refusals of a break (one that touches a test, or changes
nothing) reach the AI as they are. `vibe64-helper pass status` shows a
coverage or harness finding's kind beside its state. Vibe64 keeps its own
copy of each break Genesis records. A coverage fix's check runs the finding's
tests on the session's HEAD twice: with the recorded break laid on, where at
least one must fail, and without it, where all must pass; Genesis gets both
runs' per-test results and the break's digest, and judges them. A break that
changes one of the finding's tests, or no longer applies to HEAD (a later commit changed the
same lines), is refused before anything runs, saying which files or what Git
said: record a new break. A finding added before Vibe64 kept breaks has no
copy, and its check says so. A harness fix's check runs the finding's tests
on the fix's parent as it stands and on the session's HEAD: both must pass,
every test the parent ran must still run, and no more may be skipped; Genesis
gets both runs' tests, counts and times, and judges them. A finding recorded
before kinds existed is a behaviour fix.

The AI's
part is done when `vibe64-helper pass status` shows nothing unread, no file
waiting for you, and every finding proven or dismissed; Vibe64 does steps 4 to
6.

A fix check can take a while (it may wait for a free test machine), and the
AI's turn may end waiting for it ("Waiting for: a free test-machine slot for
the fix checks of findings 30 and 31"). You don't need to send anything: once
every fix check that turn waited for has finished, passed or failed, Vibe64
carries the pass on by itself, once. The chat shows **The fix checks Security
pass waited for have finished: Vibe64 carries it on.**, and the AI's next turn
is told each finding's result (proven, or why not) with the checks' ids. It
carries on the same pass run, acting for you as your own message would. Nothing
is carried on when you sent a message first (yours carried it on), when the
pass was abandoned or finished, or while another turn runs (it then carries on
when that turn ends). The wait is kept with the session, so an editor restart
loses nothing: a fix check the editor was running when it stopped counts as
finished without a result, and the carry-on tells the AI to run that check
again. This applies to Main chat's passes.

The same check is available to any AI in the session, outside a pass:
`vibe64-helper coverage read <files>` says which files its agents read in
full, partly or not at all, as they are in the working tree or at a commit
(`--at HEAD`, say), and `--since-turn` or `--since-time` counts only recent
reads. It sees only this session's recorded conversations: reads in another
session, or in a conversation an AI tool no longer keeps, are not counted.

A pass run since it last ran reads only what changed since its done commit,
the commit Genesis recorded its last completed run at, run alone or as one
pass of a Master pass. Only a pass never done here, or one run with **Read
every file again**, reads every file. Genesis lists each
changed piece of a file with ten lines around it, and its ledger line names
those pieces, which count once every line of them was read. A file new since
that commit is read whole, and a file deleted since is dropped. When the
changes reach half of the app's code, the run covers the whole app instead,
file by file, and says so. When the app's history no longer holds the done
commit (it was rewritten), or the pass's record names none, the run reads every
file, and its start says why.

A Master pass has a live page from the start, without asking: as soon as its
first pass starts, Vibe64 publishes **Passes: Master pass**, a page
everyone on the project can open, and the chat shows **Master pass started**
with its link. The page shows only where the run stands:

- Which pass runs, by name: **Pass 2 of 5: Security pass**. With no pass
  running it says **2 of 5 passes done**, or **All 5 passes done** at the end.
- Summary tiles: passes done and, when the run records them, the running
  pass's **Findings found** and **Fixed**.
- **Running now**: the running pass's step under its name, **Step 2 of 6:
  Read** (the same as in **Passes**), and one bar of its files read of those
  to read, **1,234 of 2,000 files read** (files left out don't count).
  When files the AI left out wait for you, a red pill says how many and where
  to decide them: **2 files the AI left out wait for you: Leave out or Add each
  in the session's chat, under Passes**. The page itself has no buttons: it
  lists no files, and anyone (an AI too) can change a page. A pass run again
  since its last completed run reads only the pieces of files that changed, so
  its bar counts those pieces instead: **12 of 30 changed ranges read** (a file
  new since then counts as one). Under the bar, when its last file was read:
  **Last file read 12 min ago**. When 3 hours pass with no file read while
  files are still unread, a red pill says so in words: **No file read for 3 h
  12 min**: the pass may be stuck, so ask the AI what it is doing. The time
  moves on while the page is open.
- **Passes**: each pass with a pill, **Done**, **Running** or **Not started**;
  a done pass shows the commit it was recorded at and when (**abc1234 · 24 Dec,
  09:40**). In a Master pass run again, a pass shows **Not started** until it
  runs again in this run.

Vibe64 updates it as the run's passes move from step to step and as files are ticked read,
added or left out, at most every 30 seconds (a change made sooner shows once the 30 seconds pass);
no AI turn is spent keeping it current. A later Master pass in the same session
uses the same page, and the chat shows its link again. It is in **Pages** like
any other page.

If someone changes the page's layout by hand (an AI asked to improve it, say),
Vibe64 keeps that layout for good and only keeps its data current, even when a
newer Vibe64 brings a newer layout; the chat's **Master pass started** note
says so. A page nobody changed gets Vibe64's newer layout by itself. Since 24
Dec 2026 the page's data holds only what the page above shows, so a layout made
before then may show nothing. To go back to Vibe64's layout, open the page in
**Pages** and choose **Archive**; the next update publishes it again.

If you ask the AI for an overview of the run, it gives you this page's link
rather than building a page of its own. To watch a single pass this way, ask
the AI to run `vibe64-helper passes page --run <pass>`, which gives that pass a
page of its own; `vibe64-helper passes page` prints the Master pass page's link
again. A pass's own page shows the same for that pass alone: its name, its bar
and when its last file was read, or **Security pass is done** with its commit
and date. A pass run on its own, outside a Master pass, records no findings,
so its page shows no findings tiles.

To see where a pass stands, ask the AI: `vibe64-helper pass status` gives its
step (**Step 2 of 6: Read**, say), the ledger's counts (read, unread, left out,
and left out by the AI and waiting for you), the first unread and waiting
files, and its findings. The pass's page shows how many files are read of
those to read (above). A pass can't get past its Read step while its ledger
has an unread file, nor while a file the AI left out waits for you: the AI is
told which, and tells you to decide them in **Passes**. A file the session's
own change deleted after the ledger listed it can't be read, so it is never
unread and waits for no one: `vibe64-helper pass tick` and `pass status` leave
it out as deleted, and say so.

### When the AI engine stops during a pass

When a pass's turn is cut on Vibe64's side rather than by the AI (Vibe64 loses
the AI engine's events, as when it can't keep up with a turn running many
helpers, or the AI engine's process stops unexpectedly), Vibe64 resumes the
turn by itself, once for the step the pass is at, without your message. The
chat shows what happened in red, such as **The connection to the AI was lost at
10:42 UTC: Claude event processing exceeded its queue limit.**, then **Resumed
after the connection to the AI was lost at 10:42 UTC.** The resumed turn hears
to check what it was doing first, the helpers it had running, and the pass's
step. If the turn stops the same way again at the same step, it is not resumed
again: the entry reads **Not resumed.**, and your next message carries the pass
on. At the pass's next step a new stop is resumed once more. The AI's own
error, an overloaded AI service, a sign-out, a usage limit, the AI account
changing and your **Stop** are never resumed by themselves. An ordinary
request, which runs no pass, is not resumed either: send a message to go on.

### When the AI conversation gets too large during a pass

A pass never waits for you at the AI conversation's size limit (see
[Renew a session](session-renewal.md#when-the-ai-conversation-gets-too-large)).
Where the host measures the conversation, Vibe64 zaps it by itself while a
pass's run is open, always between turns and never during one: once it passes
75% of the limit (1.5 GB), the pass's next step goes to a fresh
conversation instead of the full one, its Review and Deslop and its final check
included, and a turn stopped at 2 GB is zapped as it ends. The chat shows the zap's notice, then **This AI conversation reached
<size>, so Vibe64 zapped it and carries <pass> on in a fresh conversation.**,
with the size it renews a pass from and the 2 GB limit,
and the pass goes on with one message from Vibe64 (**Carry on <pass> in a fresh
conversation**). That message tells the fresh conversation which pass and step
it is at, the pass's status as `vibe64-helper pass status` gives it (unread
files, findings proven, open or dismissed) and what the last turn was doing;
the pass's own procedure comes with it, as at the pass's start. When the step
held back was the Review and Deslop or the final check, the message names it:
the fresh conversation's AI checks the status and reports the pass finished,
and Vibe64 then runs that step there. It carries the same run on, as the person
whose request it follows. If the editor restarts between the zap and that
message (an update, say), it finishes the zap and sends the message as it
starts again, once.

Each time the conversation crosses the limit it is zapped once and carried on
once, whichever editor serves the session and after a restart too. A message of
yours that waits at the limit, or that you sent as the turn ended, carries the
pass on itself, so Vibe64 sends no second one. With no pass run open nothing is
zapped for you: press **Zap context** as usual. If the zap itself fails, the
chat keeps its **Zap context** message and adds **Vibe64 couldn't zap this AI
conversation by itself to carry the pass on: <reason>. Press Zap context to
continue in a fresh conversation.** Resolve the reason if it names one (a goal
still running, say), then press **Zap context** and send a message to carry
the pass on.

### Leave a file out

A pass has no parts, so nothing is accepted "as it is": its files are on its
ledger. Only you settle a file left out of a pass, with **Leave out** in the
chat's **Passes**; the files a pass leaves out by Genesis's rules when it
starts need nobody.

To leave a file out (a huge data file, say), tell the AI, with your reason. It
runs `vibe64-helper pass leave-out <file> --reason <why>`, recorded as the
AI's, whether you asked or it left the file out on its own. Either way the
file then **waits for you**: Vibe64 has no way to tell that you asked for it,
so the pass can't get past its Read step until you decide it, and the AI is
told to tell you. While files wait, the **Passes** button in the chat
shows a red dot. Open **Passes**: above the passes, a block names the pass and
how many files the AI left out wait for you (**Security pass: 2 files the AI
left out wait for you**), each file with the AI's reason and two buttons:

- **Leave out** keeps the file out of the pass, recorded as yours (**left out
  (the person, on the pass's page)**). Once no file is unread or waiting, the
  pass goes on past its Read step.
- **Add** puts the file back on the ledger, unread, recorded as **added by the
  person, on the pass's page**, and the AI has it read.

With more than one file waiting, **Leave out all** and **Add all** decide them
at once (with over 200 waiting, **Passes** lists the first 200, and the buttons
say **Leave out these 200**). Only your own click does this: no AI, Colleague,
automation or other session can, and a click on a pass that has since ended is
refused with **That pass is not running in this session any more**; open
**Passes** again. A file you would like read that the AI left out, or one not
on the ledger at all, you can also just name to the AI, which adds it. A
ledger kept before 24 Dec 2026 keeps working: a file the AI left out then,
even one recorded as **(the person)**, now waits for you with its reason, and
is never dropped.

## When a pass is finished

A pass is finished at its sixth step, which only Vibe64 takes: once the
pass's Review and Deslop (step 4) and its final check, the project's
Verification on test machines (step 5), have passed on the pass's last commit,
Vibe64 has Genesis finish it (see [A pass reads every file in
full](#a-pass-reads-every-file-in-full)). The AI in the chat never finishes a
pass. Genesis refuses to finish while a step is missing, a file is unread or
waits for you, a finding is open or the work is uncommitted, whatever the
pass's size.

The final check counts only for the code it ran on. When the code changes
while it runs (a helper still writing, a commit), you don't need to send
anything: once the session's code is quiet (no turn running, no request under
way, and nothing changing its files for half a minute), Vibe64 runs the final
check again by itself on the new code, once, and the chat shows **The code
changed while the final check ran; Vibe64 runs it again on the new code.**
Where it can't (Genesis needs the pass's Review and Deslop at the new commit
first, the files keep changing for 15 minutes, or the code changed again
during that second run), Vibe64 carries the pass on once instead, as your own
message would, and the chat and the AI's next turn say why. Nothing runs again
and nothing is carried on when you sent a message first: yours carries the pass
on. This is kept with the session, so a restart, or a second editor serving
it, never runs the check twice. This applies to Main chat's passes; a plan's
final check still waits for your next message.

Genesis records the pass in the project's own files and commits that change
alone, in the session, with the line **Pass finished: Security pass at
1a2b3c4** (the pass, and the commit it was finished at). Then Vibe64 saves it
(see [Save keeps the pass's work as a commit of its own](#save-keeps-the-passs-work-as-a-commit-of-its-own)).
If Genesis can't record it, the chat says why. Only a run over the full
codebase or since it last ran is recorded: a run over a section, or since a
commit you name, finishes without a record. No pass is ever recorded twice.

A pass that stops before its sixth step records nothing, and saving partway
through records nothing either: a Save mid pass saves the work so far, as any
Save does, and the pass stays where it was, at its step.

Save waits, though, while the pass's open run has a finding added but neither
proven nor dismissed. Save folds the session's commits since the last Save
into one commit, and a finding's fix check needs each fix commit as it is,
with its own parent, and the commit the run started from. Every Save is
refused then: the **Save** button, the AI's `vibe64-helper session save`,
automatic save and creating a pull request. The refusal names the pass and
each finding, such as **Save would merge the commits of findings 3 (Login
button unlabeled), 7 (Empty list says nothing) of the UX pass run before they
are proven: their fix checks need each fix commit as it is. Prove each
(vibe64-helper pass fix check <n> --commit <sha>) or dismiss it
(vibe64-helper pass fix dismiss <n> --reason "<why>"), then Save.** Once every
finding is proven or dismissed, Save works again. If Vibe64 can't read the
pass's state, Save is refused too, saying so; a session that never ran a pass
saves as before. Vibe64's own save after a pass finishes is not held: by then
the run is closed, with every finding proven or dismissed.

Inside a Master pass each pass is recorded at its own finish too, its final
check runs once, at the end (the passes before the last finish without one),
and its last pass's finish also records the Master pass; Save waits for the
Master pass's end (see [A Master pass](#a-master-pass)).

### A Master pass

A Master pass runs Genesis's passes one after another in one request, each as
its own pass run, from Genesis's queue. There are three ways to start one:

- In **Passes**, select every pass (the bar's tick) and choose **Run**. When
  Genesis's Master pass can run here and so can every pass in its order, the
  dialog is **Run Master pass**, lists the passes it runs in order, and Run
  sends Genesis's Master pass request, such as **Master pass the whole app.**
  Whichever you choose, each pass reads what changed since its own done
  commit, and only a pass never done here reads the full codebase. Otherwise
  Run runs the selected passes one after another, as above.
- In main chat, type **Master pass** (or **Run a Master pass**, or
  **/master-pass**): its request since it last completed, or the whole app's
  when it never has; add **on the whole app** for the whole app's request. Each
  pass still reads only what changed since its own done commit, and a pass
  never done reads every file. Only those words on their own start it: a
  message that asks about the Master pass, or mentions it among other words, is
  an ordinary request.
- Colleague can send it too.

Vibe64 follows it while it runs:

- **Each pass commits its work**, so the Master pass can tell each pass's
  changes apart. It runs no catch-ups: a pass that finished never runs again
  inside the same Master pass. Running the Master pass again runs each pass
  since its own done commit, which is how earlier passes see what later ones
  changed; whether to run it again is your choice.
- **Save and Update wait.** The **Save** and **Update this session** buttons,
  and the AI's `vibe64-helper session save` and `update`, are refused with
  **A Master pass is running in this session. Its passes keep commit ids that
  a Save or Update would rewrite, so Save and Update wait until it ends;
  Vibe64 saves its work then.**, whether it runs in main chat or in a
  temporary chat; the AI is told not to run them again. When that chat's
  **Automatically save changes** is off, the refusal ends instead with **Its
  chat's Automatically save changes is off, so nothing saves its work then:
  choose Save once it ends.** Automatic save waits too, saying so.
- **One review per pass, one final check.** Each pass's Review and Deslop
  (its step 4) reviews that pass's changes, diff by diff, since the commit it
  started from; it commits its own fixes, as the pass does. The final check
  runs once, at the Master pass's end. Each pass is recorded at its own
  finish, and nothing is saved before the end.
- **The next pass starts by itself.** A finished pass doesn't end the
  request: Genesis's queue starts the next pass, and Vibe64 sends its first
  turn, without your OK. The request ends when the queue has no pass left. If
  a request of yours is under way then, the next pass starts once it ends.
  Nothing starts when the Master pass was stopped, waits for you, or no pass is
  left.
- **A question keeps it running.** When the AI asks you something, waits or
  stalls, a pass waits for you (a failed final check, say), or the AI's
  turn is stopped and not resumed (a usage limit, the AI account changing, a
  crash, the AI engine stopping a second time at one step; see [When the AI
  engine stops during a pass](#when-the-ai-engine-stops-during-a-pass)), the
  Master pass waits for you: nothing is recorded or saved, and Save and Update stay
  held. When the final check fails or can't run, the AI's turn that
  explains it is told to wait, its question going to you; if it says the work
  is complete or hands it on anyway, that still counts as a wait, so the
  Master pass never ends there. Your reply carries the Master pass on, your
  words first. Until you
  reply, a pass, **Implement plan**, a message with attachments, and a message
  from Colleague or another session are refused, saying so. The waiting card
  says why it waits. A pass that waits for anything but your answer
  shows its own line (for example **Waiting for you: the final check was
  stopped**) with **Retry**, which goes on as a reply would. A wait that
  went wrong (two turns made no progress, or its next pass or step couldn't
  start) reads **Waiting for you: the Master pass** and **Your next message
  carries the Master pass on.**, with what went wrong in **More**'s
  **Details** and **Report a problem**. Every other wait reads "It asked you
  something" (or "It asked 2 questions" for numbered questions the chat
  offers answers for): a question in any form, and also the AI's own wait
  for something, which the card can't tell from a question (the chat's
  notice says what it waits for). Each offers **Stop** (where a
  waiting plan offers **Pause**): it ends the Master
  pass without a reply, recording it and, when its chat's **Automatically
  save changes** is on, saving it once.
- **One save at its end.** However the Master pass ends, once Genesis has
  recorded its passes (see [When a pass is
  finished](#when-a-pass-is-finished)), Vibe64 saves its work once (Update
  first when main has newer saved work), when **Automatically save changes** is
  on, also when nothing could be recorded because it logged no run of its own.
  If Genesis couldn't record them, nothing is saved: **Retry** records them and
  then saves. A plan of yours made before the Master pass started and still
  waiting or paused holds it, and the save waits, saying so.

### Save keeps the pass's work as a commit of its own

While a Master pass runs, Save and Update wait for its end (see [A Master
pass](#a-master-pass)). Otherwise, Save folds the session's work into one
commit on main, unless the session holds a **Pass finished** commit. Then Save splits there: everything up to and
including the record becomes one commit on main, with the record's message
(what the work was, then **Pass finished: …**), and the work after it becomes
the next commit, named as Save names any commit. Each further record splits again. Genesis marks the pass
at the commit on main that carries its record, so the pass's work, and only it,
comes before the mark, whenever you save; **Last:** and the files changed since,
in this list, count from that commit. A session saving to a pull request's
branch gets the same commits there.

A pass leaves nothing uncommitted: Genesis refuses to finish it while any of
its work is.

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
To have Review or Deslop count after a plan, run that pass. A pass's own
Review and Deslop (its step 4) is part of that pass and never counts as a
**Review** or **Deslop** pass either.

A resumed or retried Review and Deslop (after a restart, **Continue**,
**Retry**, or its own report that it goes on) hears only to continue from
where it stopped, and keeps its snapshot of the working tree, rather than
starting over.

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
a pass's ledger is ticked, how a Master pass holds Save and Update, and how suggestions work, the Full test suite reminder included. Leaving a file out of a pass stays yours: ask the AI in the chat. At your word it can archive a completed plan, as the plan viewer's
**Archive** does; that never finishes a pass. It
can start passes for you by sending them to main chat, one or several with a
run, each as a request of its own. It never carries on, pauses or resumes a
plan: a plan waiting for you goes on with your own next message, and a paused
one with your **Resume**.

