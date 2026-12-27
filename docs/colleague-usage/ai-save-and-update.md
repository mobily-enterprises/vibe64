# Save and Update with the session's AI

Save and Update can run while the session's AI works. The session's AI also runs
Update itself before building on old code and, while **Automatically save
changes** is on, Main chat's AI saves each finished and checked stage itself.
This guide also says what the AI's Git does with your GitHub sign-in. The Save
and Update controls themselves are in [Review, Save and work with
GitHub](github-work.md).

From a host's notice of a planned restart until the restart, Save and Update are
paused for you and for the AI alike, and so are the AI's own Git commit, push
and rebase; the AI is told to wait. See [A planned restart of the
workspace](planned-restarts.md).

## Save or Update while the AI works

Update and Save can run while the AI works; Save asks first because it includes
unfinished changes. Choosing **Save** while the main chat's AI is working opens
**Save changes** with **The AI is still working. Save now, including its
unfinished changes?**; its button reads **Save now**, and **Cancel** saves
nothing. Update runs straight away. While either runs, **Stop** still stops the
AI at once, and a message sent to the working AI joins its turn straight away.
A new request waits for Save or Update to finish, and after a minute asks you to
send it again.

Nothing written, deleted or renamed while either runs is lost. A file the AI
writes after Save has captured the work stays as unsaved work, and Save's notice
says how many files changed while it ran. That includes a file Save itself
changes, such as a project file Save regenerates: the session still moves onto
the saved version and the AI's copy stays as an unsaved change. When a Git commit
is made in the session while Save runs, the work is still saved, every change is
kept, and the notice says Update brings the session onto the saved version. When a file
Update changes is written, deleted or renamed while Update runs, Update stops,
puts the session back as it was with every change kept, and says **A file
changed while Update ran**, so try Update again. If files keep changing each time
Update tries to put the session back, the session stays updated instead, keeps
every file as last written, and says **Files kept changing while Update ran**:
check those files before saving. When Update would replace a
local file Git ignores in this session, it stops before changing anything and
names that file: move or rename it, then try Update again. When a Git commit is
made in the session while Update runs, Update stops, leaves every file as it is
and says so; try Update again. Update leaves the session's work as unsaved
changes on the newer saved version, except a finished pass's **Pass finished**
commit, which it keeps as a commit of its own, with that pass's work, so Save
keeps the pass's work as its own commit on main (see [When a pass is
finished](passes.md#when-a-pass-is-finished)).

Afterwards Vibe64 tells the main chat's AI what happened: after Update, which
files changed, so it re-reads them before editing and re-runs checks that touch
them (a turn that is working is told at once, otherwise the note leads your next
message, and several waiting notes go together); after Save, a working turn is
told its work was saved as it was when Save started and which files Save
regenerated. A note sent to a working turn appears in the chat as Vibe64's, not
as yours, and Claude is told it is a note from Vibe64, not from you. An Update the session's AI ran itself (see below) does not interrupt
its turn with that note, because its own command already told it; the note still
leads your next message. A Save the AI ran itself sends no note at all: its
command's answer already said what was saved and which files Save regenerated. Colleague can explain these notices; Update still
needs your instruction to Colleague, and Colleague never saves: it tells you to
answer the session's Save question in its chat, or to press **Save** (see
[Acts only you do, by your answer in the chat](#acts-only-you-do-by-your-answer-in-the-chat)). These steps apply on
desktop and mobile.

## The session's AI updates the session itself

When the project's main has newer saved versions than the session, the session's AI runs Update
itself before building on the old code, at a point where it can deal with a
conflict, so you don't need to choose **Update this session (rebase)** for it.
Nothing updates on its own: the AI decides when. It is the same Update, for this
session and its [connected repositories](connected-repositories.md): it runs inside the AI's own
turn without waiting for it to end, keeps the AI's unsaved work like any Update,
and its notice in chat shows it as it shows yours. The AI runs it with
`vibe64-helper session update`, which tells it what changed, so it re-reads
those files and restarts Preview itself when Preview still runs the code from
before Update.

When a repository conflicts, the command names that repository and its files,
and leaves that repository unchanged. The AI stops its other work and repairs
the files first, keeping both versions' intended changes, then applies the
repair with `vibe64-helper session update --resolved <review-id>`, as **Review
resolved conflicts** does; if it can't repair them then, it leaves them and
tells you. When
Update stops for any other reason, the AI gets Update's own message: it tries
again in a moment when something else was running, fixes a cause in the
session's files and tries again, or otherwise tells you what Update said. An
Update can take several minutes; if the AI's own tool stops waiting sooner,
Update carries on and the AI checks the session's status until it ends.

Update never saves. The same applies on desktop and mobile.

## The session's AI saves its finished stages

**Save** publishes the session's work to the project's main, where the
project's other sessions update onto it. With **Automatically save changes** on,
Main chat's AI does not wait for a long plan to end: at each finished and checked
stage of a plan, or once a piece of work is finished, it runs this session's
Save itself, never in the middle of an edit, and runs Update first when the
session is behind. It is the same Save as the Save button, with the same checks,
backups and [connected repositories](connected-repositories.md): it runs inside
the AI's own turn, saves the files as they are when the AI runs it, keeps any
file written meanwhile as unsaved work, and runs no pass. While it runs the
session shows **Saving work**, as for any Save. The AI runs it with
`vibe64-helper session save`, which tells it each saved commit and the files
saved. Then it tells the other sessions it is working with, through [project
messages](project-messages.md), so they run Update before building on the old
code.

Before it saves, and whenever it finishes a piece of work, the AI records the
commit's message with `vibe64-helper session save-message`, after its last
edit: what changed and, for a fix, the symptom word for word, the cause and what
else could fail the same way. The next Save uses it, yours included, in this
session's repository and each connected one, but only for the work it was
recorded on: if files changed after it was recorded, by the AI or by you, Save
names the commit itself. [The commit message](github-work.md#the-commit-message)
says what it holds and when Save names the commit without it.

When Save cannot save, the command refuses with Save's own reason and changes
nothing: when an Update is needed first, the AI runs Update and saves again;
with nothing new to save, it says so plainly; for anything else, such as a
conflict, a required pull request or an unavailable repository, it fixes a cause
in the session's files and tries again, or tells you what Save said. A Save can
take several minutes; if the AI's own tool stops waiting sooner, Save carries on.

Only Main chat saves this way, and only while its **Automatically save changes**
is on. With it off, and in a temporary chat, an AI task, Fix it with AI or a
lesson, the command refuses and says why, and **Save** stays your choice. Vibe64
decides this from the session's own record of which chats are working, never
from what the command says: while a temporary chat or AI task works beside Main
chat, it refuses because it can't tell which chat ran it, and Main chat's AI
saves once the other has finished. While a plan in the session (Main chat's,
or an open temporary chat's) is Checking, Waiting for you or Paused it refuses
as well, as
automatic save waits then: a plan's work is saved only once its final check has
passed, so the AI tells you the work waits for that check to pass, or for you
to choose **Save**. While a Master pass runs in the session, Save and Update
are held for everyone, your buttons included, also while it waits for your
reply: `session save` answers **Not saved: A Master pass is running in this
session. …**, `session update` answers that it waits for the Master pass's end,
and both tell the AI not to run them again. The refusal says what happens at
its end: when the Master pass's chat has **Automatically save changes** on,
Vibe64 saves its work once, when it ends; when it is off, nothing saves it, and
you choose **Save** once it ends (see [A Master pass](passes.md#a-master-pass)).
Every Save, your **Save** button included, is also refused while a pass's open
run has findings that are added but neither proven nor dismissed, naming them:
Save would merge their fix commits before their fix checks prove them (see
[When a pass is finished](passes.md#when-a-pass-is-finished)).
The same applies on desktop and mobile.

## Acts only you do, by your answer in the chat

Some acts are yours alone: **Save** (unless **Automatically save changes** is
on, which is your standing yes), **Publish to Staging**, publishing the
packages and **Deploy to Production**. (A file you want out of a pass is no
such act: the AI leaves it out at your word, with no question; see
[Leave a file out](passes.md#leave-a-file-out).)
No tool of the AI's or Colleague's does any of them. When one is due, the AI
ends its reply with the act's numbered question, such as
`[1] Save this session's work? The form's 3 files.`, and your own reply
starting **Yes** does it, as you, with every check its button makes. The AI's
next turn is told how it went and says so. Only the message you type counts:
a message Colleague or another agent sends for you, another session's, or the
AI's own never does any of these acts, whatever it says. The **Save**,
**Publish to staging** and **Deploy** buttons stay, as your own act too. Where
an act needs a choice its page asks for (Production's sizes, a Staging publish
that migrates the live database, a package release that needs your
acknowledgement), the answer says so and the page is where you choose.
Publishing the packages by your answer is in [Packages](packages.md).

## What the AI's Git does with your GitHub sign-in

In a GitHub project's session, the AI's `git fetch`, `pull`, `push`,
`ls-remote`, `clone` and `remote`, and its `gh` commands, reach GitHub with the
session's GitHub sign-in: the sign-in of the person who last sent the session a
message, including one that joins the AI's running turn, or pressed Enter in
its AI terminal (the session's header shows their name beside the GitHub mark).
When someone else sends the next message or types into the terminal and presses
Enter, the AI's next GitHub command uses theirs. Only the terminal's opener and
the workspace owner can type into it
([Who can type into an AI terminal](session-terminal.md#who-can-type-into-an-ai-terminal)).
The AI's own Save, Update and other session commands act for the person whose
request it is working on, and for no one once that request has ended.
Vibe64 keeps who that is where the AI cannot change it, so the AI cannot make
its commands use another person's sign-in, nor make a request, a goal, a Save
or an approval act as someone else. The token travels with the command, so such a command
never runs a program the AI picked: it runs none of the repository's hooks,
reaches GitHub only over HTTPS, uses only Vibe64's own credential, and does not
enter submodules. It refuses, saying what to do instead, when the command or
the AI's shell names a program or Git setting it would hand the token to (such
as `-c credential.helper=...`, `--upload-pack`, `--exec-path`, `--config-env` or
`GIT_SSH_COMMAND`), when the repository's own Git config sets one it would
run (a filter, merge or diff program for a `pull` or a `gh` command, which
check out and compare files, or a setting that turns off checking GitHub's
certificate for any of them), and for `gh auth`, `gh alias`, `gh extension`,
`gh config`, `gh codespace` or a gh command that is not one of gh's own. The AI
then leaves the option out or tries again once the setting is gone; it asks you
before removing a setting it did not add.

**Save**, **Update this session (rebase)** and the checks that show whether
the session is behind reach GitHub the same way: their Git runs none of the
repository's hooks, reaches GitHub only over HTTPS, uses only Vibe64's own
credential and signs no commits. When the repository's own Git config sets a
filter, merge or diff program or turns off checking GitHub's certificate,
Save and Update stop before reaching GitHub and name the setting, its file and
the `git config ... --unset-all` command that removes it; remove it, or ask
Colleague or the session's AI to, then try again.

**Git LFS.** Vibe64's own Git never runs Git LFS, so Save, Update and Genesis
(passes, the changes since a pass's last run, and the other Genesis operations)
refuse a repository whose own Git config runs it: the `filter.lfs.*` settings
that `git lfs install --local` writes, or a program Git LFS runs. They refuse
rather than commit or read the project's LFS files without it. The refusal
names the setting and says what to do: when the project does not use Git LFS,
`git lfs uninstall --local` in the session removes it. When it needs Git LFS,
move its files out of LFS first (`git lfs migrate export --everything
--include="<patterns>"` on a computer of your own, which rewrites the
project's history, then push), or work on it outside Vibe64.

Every other Git command of the AI, such as `commit`, `log`, `merge` or
`rebase`, runs as ordinary Git inside the session, without your sign-in, and
keeps the repository's hooks and settings, as does a `fetch` or `push` that
names a folder on this computer. Your own and the computer's Git settings are
left alone. Its commits in the source and connected repositories carry the
name and email of the person who last spoke in the session, whatever the
repository's settings say, and a `push` with your sign-in refuses commits whose
author or committer is someone who never spoke in the session, naming them and
the command that rewrites them under the right name. Colleague can explain
such a refusal; the AI itself chooses what to run. The same applies on desktop
and mobile.

Every other commit in the session's source names the same person: Save's and
Update's commits, a pass's record, the guidance Vibe64 refreshes and a turn's
checkpoint. A new project's first commit names the person who creates it. The
name and email are the ones saved under **Account settings → GitHub → Save Git
identity** (or given when signing in to GitHub), never the computer's Git
settings; someone who has saved none is named “<name> via Vibe64” until they
do. Vibe64 run on your own computer takes them from your Git settings once,
the first time it starts; after that only Account changes them. Saving a new identity there takes effect at
your next message or turn in each session, not on work already running. When
no person's name is recorded for a session yet (nobody has spoken in it, or
nobody has spoken since Vibe64 began recording names with sessions), its
commits name “Vibe64” itself, and none is refused; the next message in the
session records who sent it, and the commits after it name that person.
