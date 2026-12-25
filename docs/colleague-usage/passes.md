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
then makes and builds its own plan (see below), and a Master pass one plan per
pass (see [A Master pass](#a-master-pass)).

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
  here yet, so they cover the full codebase.** when none has). A pass whose last
  record names no saved commit in the app's history covers the full codebase
  too, and the dialog says **Vibe64 can't tell what changed since it last ran,
  so this covers the full codebase.**, or names it when you selected several.
- **Read every file again**: sends the pass's whole-app request and has the AI
  start its file list with every file of the app, as it is now, even for a pass
  done before: the project's own code and screens in every part of it, never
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
makes and builds its own plan, its files kept in a ledger beside it (see [A
pass reads every file in full](#a-pass-reads-every-file-in-full)), working on the chat's plan
as Senior does: when the chat already has an open plan, the AI asks you
whether to replace it, or queues its plan after it, as for any new plan. Its
first built tick needs no **Implement plan**; if Vibe64 can't start its plan,
the AI hears why at once. It
commits its own work as Genesis says, in small commits of one item or concern
each, and leaves none of it uncommitted; it never pushes or deploys.
**Deslop** and the **UI pass** you type in main chat (below) make no plan; run
from **Passes**, they make and build their run's plan, as any pass does.
Either way they commit nothing. Save their work as usual, or let **Automatically save
changes** save it once the work is finished.

You can also type a pass in main chat: **Deslop**, or **UI pass: the bookings
pages**, runs as that pass's own request on Senior, and a message such as
**Run the Security and Data passes** is an ordinary request the AI carries out
with Genesis's passes, making and changing a plan for them in any chat mode,
**Custom** included (a mode only chooses the model). Typing **Master pass**
starts Genesis's Master pass (see [A Master pass](#a-master-pass)). **Visual identity**
and the **UI masterclass pass** run only when you name them, such as **Run the
Visual identity**. A message steered into a running turn is a steer, never a
pass.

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

## A pass reads every file in full

A pass, which you ask for in the chat (for example **Run every pass**, or
**Review the whole app**), works through the whole app, or the changes since a
commit you name, file by file. Vibe64 keeps the pass's files in a **ledger**
beside its plan, one line a file, so the plan holds only the work: the
readers' batches, what they found and the fixes, with no list of files, no
parts and no `Deep run:` line.

The AI starts the ledger first (`vibe64-helper pass start`). It lists every
file of the session's source, from Git, and leaves out, each with its reason,
what no one reads line by line: links, files deleted in the session, lockfiles,
Genesis's own files, binary and empty files, the files the project marks
generated or vendored (`linguist-generated` or `linguist-vendored` in its
`.gitattributes`, as GitHub reads them: for example
`src/catalogue/settled.js linguist-generated` or `third_party/** linguist-vendored`),
and, for a Review, the project's declared test files, which the Test pass
judges. The AI tells you at once how many files it reads and what it left out
and why, and starts without waiting for you: what it leaves out by these
rules needs nobody, so a pass never stalls waiting for you over them. To add
a file, just say so at any time: the AI puts it on the ledger, a file it left
out too (`vibe64-helper pass add`). A file you don't want read you leave out
yourself, in **Passes** ([Leave a file out](#leave-a-file-out)); a file the AI
leaves out on its own waits there for you.

The AI gives the files to helper agents in batches by directory order, about
6,500 lines a batch; a file longer than that, or one a reader couldn't finish,
is a batch of its own, read in line ranges that join up. A helper's brief says
only what to read and what to report. After each batch the AI runs
`vibe64-helper pass tick`, and a file is ticked only when Vibe64 saw an agent
of this session (the AI or any of its helpers) receive it **whole** since the
pass started, never from what they report: Read to the last line, or commands
such as `cat`, `nl -ba` or `sed -n` whose output is every line of it, ranges
joining up across agents. Searches (`grep`, `rg`), `head`, `tail` and output
cut short never count. A read counts against the file as it was then, and a
tick is never undone: the pass's own fixes never send a file back to be read.
Vibe64 measures Claude Code and Codex; with OpenCode it can't measure reads,
so it ticks nothing and says so.

A batch's item on the plan has no test of its own: once its files are
ticked, the AI marks it proven by hand, its **Checked** line saying its files
are ticked on the pass's ledger. Each finding becomes a fix item on the plan
with its test, and the plan's **Review and Deslop** checks the fixes' changes
once. The pass is done when
`vibe64-helper pass status` shows nothing unread, no file the AI left out is
waiting for you, and every fix is proven.

The same check is available to any AI in the session, outside a pass:
`vibe64-helper coverage read <files>` says which files its agents read in
full, partly or not at all, as they are in the working tree or at a commit
(`--at HEAD`, say), and `--since-turn` or `--since-time` counts only recent
reads. It sees only this session's recorded conversations: reads in another
session, or in a conversation an AI tool no longer keeps, are not counted.

A pass done before reads only what changed since its done commit, the commit
Genesis recorded its last completed run at, whatever the request says: run
alone or as one pass of a Master pass, and also when you chose **The full
codebase**. Only a pass never done here reads every file. Genesis lists each
changed piece of a file with ten lines around it, and its ledger line names
those pieces, which count once every line of them was read. A file new since
that commit is read whole, and a file deleted since is dropped. When the
changes reach half of the app's code, the run covers the whole app instead,
file by file, and says so. When the app's history no longer holds the done
commit (it was rewritten), or the pass's record names none, the run reads every
file, and its start says why.

A Master pass has a live page from the start, without asking: as soon as its
first pass writes its plan, Vibe64 publishes **Passes: Master pass**, a page
everyone on the project can open, and the chat shows **Master pass started**
with its link. The page shows only where the run stands:

- Which pass runs, by name: **Pass 2 of 5: Security pass**. With no pass
  running it says **2 of 5 passes done**, or **All 5 passes done** at the end.
- Summary tiles: passes done and, when the run records them, the running
  pass's **Findings found** and **Fixed**.
- **Running now**: one bar of the running pass's files read of those to read,
  **1,234 of 2,000 files read** (files left out don't count).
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

Vibe64 updates it as the run's plans change and as files are ticked read,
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

To see where a pass stands, ask the AI: `vibe64-helper pass status` gives the
ledger's counts (read, unread, left out, and left out by the AI and waiting for
you) and the first unread and waiting files, and each plan read the AI makes
carries the same counts. The pass's page shows how many
files are read of those to read (above). The plan itself shows no file counts: since 24 Dec 2026 a plan has no
parts, so its view has no **Deep run** panel, and Vibe64 never recounts a
pass's reads when the plan is opened, read or changed. The pass's plan can't
complete while its ledger has an unread file: the AI is told which (up to 20,
with the count) and has them read. Nor can it complete while a file the AI left
out waits for you: the AI is told which, and tells you to decide them in
**Passes**. A file the session's own change deleted after the ledger listed it
can't be read, so it is never unread and waits for no one: `vibe64-helper pass
tick`, `pass status` and the plan's complete leave it out as deleted, and say
so.

### Leave a file out

A pass has no parts, so nothing is accepted "as it is": its files are on its
ledger. Only you settle a file left out of a pass, with **Leave out** in the
chat's **Passes**; the files a pass leaves out by its rules when it starts
(links, deleted files, lockfiles, Genesis's own files, binary and empty files,
files the project marks generated or vendored, and a Review's declared test
files) need nobody.

To leave a file out (a huge data file, say), tell the AI, with your reason. It
runs `vibe64-helper pass leave-out --reason <why> <file>`, recorded as **the
AI, at the person's word** with `--person` when it says you asked, or as **the
AI** when it leaves one out on its own.
Either way the file then **waits for you**: Vibe64 has no way to tell that you
asked for it, so the pass's plan can't complete until you decide it, and the
AI is told to tell you. While files wait, the **Passes** button in the chat
shows a red dot. Open **Passes**: above the passes, a block names the pass and
how many files the AI left out wait for you (**Security pass: 2 files the AI
left out wait for you**), each file with the AI's reason and two buttons:

- **Leave out** keeps the file out of the pass, recorded as yours (**left out
  (the person, on the pass's page)**). Once no file is unread or waiting, the
  pass's plan completes.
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

A pass run works through its scope as a plan (see [A pass reads every file
in full](#a-pass-reads-every-file-in-full)), and the pass is finished when
that plan is archived completed: Vibe64 archives it once its final check
passes (with **Run full test suite after plan** off, once the project's quick
check passes where the host has one, or as soon as its Review and Deslop
completes it where it has none), or you archive it yourself once it is completed, for
example after its final check failed and you decide the work is done
(Colleague can do that archive for you, at your word). The AI in the chat never finishes
a pass: no step of a pass asks it to record one, and its own archive of a plan
records nothing. Inside a Master pass a pass plan's archive records nothing
either: the Master pass's end records its passes (see [A Master
pass](#a-master-pass)).

In the same step that archives the plan, Vibe64 has Genesis record the pass of
the plan's ledger; a plan without one ran no pass (its words never name one).
Genesis records the pass in the project's own files and
commits that change alone, in the session, with the line **Pass finished:
Security pass at 1a2b3c4** (the pass, and the commit it was finished at). When
the AI recorded a commit message for the work as it stands (see [The commit
message](github-work.md#the-commit-message)), that message becomes the record
commit's message, with Genesis's line as its last paragraph, and is used up;
otherwise the line alone is the message. The
chat's **Completed plan archived** note, or the notice of your own archive,
adds **Pass finished: Genesis recorded it in a commit of its own, and Save
keeps the pass's work, ending with that record, as a commit of its own on
main.** If Genesis can't record it, the note says why instead. A plan with no
pass ledger makes no commit, and no plan is ever recorded twice.

A plan that ends before it completes (you archive it while it is being built,
or while it waits for you or is paused there) records nothing, and saving
partway through a pass records nothing either: a Save while the pass's plan is
still being built, checking, waiting for you or paused saves the work so far, as any Save does, and the pass stays unfinished.

A Master pass is different: however it ends (it finishes, you stop it, it
fails, its plan is archived unfinished, or a new request replaces it), Vibe64
has Genesis record what it did in each pass that had settled, at the commit
that pass had seen through, in a record commit of its own that Save keeps; the
passes that had not settled keep their earlier records. The chat says which
passes were recorded. Stopping a Master pass, or cancelling it, records it and,
when its chat's **Automatically save changes** is on, saves its work once, as
its finishing does; with it off, nothing saves it: choose **Save** once it has
ended. If the Master pass logged no run, or its log is another run's, nothing
is recorded and the chat says why, and its work is still saved (with the switch
on). If Genesis can't record it, the note says why and offers **Retry**:
nothing is saved until **Retry** records it, then saves.

### A Master pass

A Master pass runs Genesis's passes one after another in one request, each as
its own plan. There are three ways to start one:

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
- **One review per pass.** A pass plan's last step is one review of that
  plan's changes, diff by diff, since the commit it started from, in Genesis's
  own words: no Deslop, and nothing about saving; it commits its own fixes, as
  the pass does. Its final check follows the chat's **Run full test suite
  after plan**, as for any plan. A completed pass plan records no pass and
  saves nothing: Genesis records the Master pass's passes at its end.
- **The next pass starts by itself.** A completed pass plan doesn't end the
  request: Vibe64 archives it and the Master pass goes on with its next pass,
  whose plan replaces the completed one, without your OK. The request ends
  when Genesis's Master pass says it has ended. When a pass of a Master pass
  that is still running ran in another request (you typed **start the next
  pass**, say, after the Master pass's request had ended), its completed plan
  is saved and its pass recorded as any pass's is; then, once Genesis's
  Master pass run shows that pass settled and another still to do, the chat
  shows **Starting the Master pass's next pass: <pass>.** and the Master
  pass's own request starts that pass, with no message of yours. If a request
  of yours is under way then, the next pass starts once it ends. Nothing starts
  when the Master pass was stopped, waits for you, the save didn't run, or no
  pass is left.
- **A question keeps it running.** When the AI asks you something, waits or
  stalls, a pass plan waits for you (a failed final check, say), or the AI's
  turn is stopped and not resumed (a usage limit, the AI account changing, a
  crash), the Master pass waits for you: nothing is recorded or saved, and Save and Update stay
  held. When a pass plan's final check fails or can't run, the AI's turn that
  explains it is told to wait, its question going to you; if it says the work
  is complete or hands it on anyway, that still counts as a wait, so the
  Master pass never ends there. Your reply carries the Master pass on, your
  words first. Until you
  reply, a pass, **Implement plan**, a message with attachments, and a message
  from Colleague or another session are refused, saying so. The waiting card
  says why it waits. A pass plan that waits for anything but your answer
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
  then saves. That save looks past only the Master pass's own pass plan (a
  Stop mid pass can leave one waiting); a plan of yours made before the Master
  pass started and still waiting or paused holds it, and the save waits,
  saying so.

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
To have Review or Deslop count after a plan, run that pass. Inside a Master
pass, a pass plan's last step is one review of its changes and no Deslop (see
[A Master pass](#a-master-pass)).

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
**Archive** does, which finishes the pass that plan ran. It
can start passes for you by sending them to main chat, one or several with a
run, each as a request of its own. It never carries on, pauses or resumes a
plan: a plan waiting for you goes on with your own next message, and a paused
one with your **Resume**.

