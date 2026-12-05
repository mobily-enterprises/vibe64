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
this list. Every pass you start is an ordinary request of its own: it never
joins a plan, and a plan has no list of passes.

## Open the Passes list

Select the checklist button (**Passes**) in the row under the main chat's
message box. On a phone the list opens as a sheet from the bottom of the
screen; on a wider screen it opens above the button.

The list is compact: one line per pass, with its name and when it was last
completed in this project, with the number of commits since then (**Last: 10
Nov · 12 commits since**), or **Never completed**, then its info button and its
run buttons. The info button (**About Deslop**, say) opens the pass's
description, and why it can't run when it can't. Genesis keeps the date: it
records it when the pass completes, in the project's own files, so it travels
with the project and counts passes completed in any session.

## Run a pass

Each line has a small button for each run Genesis offers for the pass; its
tooltip gives Genesis's whole label:

- **Whole** runs the pass over the whole app: the project's own code and
  screens in every part of it, never generated, vendored or dependency files.
- **Since last** (**Since last completed (abc1234, 42 commits)**) appears once
  the pass has completed and the commit that recorded it is still in the
  project's history. It starts from the changes since that commit and judges
  them against the whole app.
- **Deep** (**Deep (212 files, 18,450 lines)**) runs the pass over the whole
  app item by item: the AI writes a checklist of every file of the project's
  own code and everything the pass adds, reads each one in full and ticks it
  only with evidence you can check. One note under the list says **Deep reads
  every file: much slower, and it uses far more of your AI's allowance.**

When the project has connected repositories (**Project settings → Connected
repositories**), every run covers this session's own copies of them too, at
`../connected/<name>`: a whole-app or section run reads and fixes the code
there that the app is built from, a run over changes reads the changes made
there as well, and the pass's final reply says which repositories it covered.
A Deep run's file and line count, and its checklist, take in those copies'
files too, once the project's Genesis is one that counts them.

Select a run. The list closes and main chat sends that run's own request,
which Genesis writes, as your message, such as **Deslop the whole app.** It
runs as a request of its own on your **Senior** model (a **Custom** chat's on
its Custom model); it doesn't change your chat mode, and it never touches an
open plan. A **Whole** or **Since last** run never commits, pushes or
publishes; a **Deep** run commits its own work in small commits and never
pushes or publishes. Save its work as usual, or let **Automatically save
changes** save it once the work is finished.

You can also type a pass in main chat: **Deslop**, or **UI pass: the bookings
pages**, runs as that pass's own request on Senior, and a message such as
**Run the Security and Data passes** is an ordinary request the AI carries out
with Genesis's passes. **Visual identity** and the **UI masterclass pass** run
only when you name them, such as **Run the Visual identity**. A message steered
into a running turn is a steer, never a pass.

In a lesson or **Fix it with AI**, typing **Deslop** or **UI pass** works on
your own changes for the current task, in its own turn.

Genesis records a pass as completed only after a **Whole**, **Since last** or
**Deep** run of it finishes; a pass over a section of the app is not recorded
as the pass.

The run buttons are unavailable while:

- the AI is working: the list says **A pass starts when the AI is idle.
  Wait for the current turn to finish, or stop it.**
- a goal is unfinished: the list says **A pass can't start during a goal.
  Continue it above the message box, or cancel it in Goal, first.**

If a pass is refused anyway, for example because a turn started at the same
moment, the list shows the reason. Nothing starts; select the run again once
the chat is free.

## Run several passes

**Run several…**, under the list, is closed until you open it. It holds a tick
for each pass, in Genesis's order: **Review**, **Test pass**, **Security
pass**, **Data pass**, **Quality pass**, **Speed pass**, **User experience
pass**, **UI pass** and **Deslop**, none ticked when the list opens. **Visual
identity** and the **UI masterclass pass** are not among them: they run only
when you name them, from their own lines or in a message (their info says
**Runs only when you ask for it by name: never in Run several.**). Its buttons
are **Whole app**, **Since last** (only when every ticked pass offers it) and
**Deep**, and it says **Tick passes, then choose one run for all of them. They
run one after another in one request.**

Select a run. Main chat sends a message such as **Run Security pass, Data pass
and Deslop deeply.**, and the passes run one after another, each to the end
before the next, in one request of their own. A pass that never completed
takes the whole app for **Since last**.

## Mark Review and Deslop done after a plan

A finished plan's **Review and Deslop** reviews and deslops the plan's changes.
When that is provably exactly what Genesis's own **Review** and **Deslop**
**Since last** runs would have covered, Vibe64 records them as completed in
Genesis by itself, once the full test suite your **Yes** started passes (see
[Run the full test suite after a plan](full-test-suite.md)). The proof is
Git's: the plan's changes started at each pass's last recorded commit, and the
session's source is saved (by **Automatically save changes** or your own Save)
exactly as the review left it, clean and unchanged since, only Genesis's own
record files (`genesis/passes.json` and `genesis/passes-added.json`)
differing. Otherwise they stay unrecorded, and the chat says why; work
committed without a plan breaks the proof.

While that proof holds and they aren't recorded yet (after **No**, say), the
**Review** and **Deslop** lines show **Mark done**, which records them through
Genesis; Save commits the record. **Mark done** appears only when the server
proves the coverage, and a refusal says why before anything is written. Each
line marks its own pass: marking Review done leaves Deslop's **Mark done**
offered until you mark it too. **Mark done** waits while the AI is working.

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
again? 42 commits in 25 days.**, or **Data pass has never been completed on
this app. Run it? 64 commits so far.** It appears only while the chat is
idle: no turn running, no goal, and nothing typed in the message box. One
pass is suggested at a time, and the same pass heads the Passes list in a
suggestion row, **Quality pass is due**, with **Run** (its **Since last** run
when it has one, otherwise **Whole**), **Later** and **Dismiss**.

Each pass has an interval, from Genesis's advice on when to run it:

| Genesis suggests running it | Passes | Suggested again after |
| --- | --- | --- |
| after each change | Deslop, UI pass, Review | 7 days and 20 commits |
| every few weeks of active work | Quality pass, Data pass, Security pass, User experience pass, Speed pass, Test pass | 21 days and 30 commits |

A pass is suggested once both parts of its interval have passed since it
last completed: the days, and that many commits. A pass that was never
completed is suggested once the app has that many commits in all, and comes
first; otherwise the one most overdue for its interval is suggested.
**Visual identity** and the **UI masterclass pass**, which Genesis runs only
when you ask for them by name, are never suggested.

- Each run button, such as **Whole app**, starts the pass exactly as that
  run does in the list. A suggestion never offers the **Deep** run: open the
  Passes list for it, where its cost is shown.
- **Later** hides the suggestion for a week.
- **Dismiss** hides it until that pass runs and completes again.

A suggestion only offers: it never starts a pass by itself.

## Who can run passes

Passes run on the workspace owner's main chat, so the **Passes** button and
suggestions appear for the owner only. A team member asks the owner, or types a
pass, such as **Deslop**, in the chat, which waits for the owner's approval like
any other message.

## Ask Colleague

Colleague can explain the passes, their runs (Deep included), Run several, a
plan's steps and its Review and Deslop, Mark done and how suggestions work. It
can start passes for you by sending them to main chat, one or several with a
run, each as a request of its own, and it can press the plan's **Continue** at
your word.

