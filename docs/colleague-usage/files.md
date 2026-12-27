# Upload, create, preview, star, move and copy files

Open a session's **Dashboard → Files** to work with that session's files, or
**Dashboard → Project files** for files every session of the project shares.
Both pages use the same controls: choose an area, open folders from the list or
the breadcrumb, and open a file to read or edit it.

## The file areas

| Area | Where | What it holds | How long files stay |
| --- | --- | --- | --- |
| **Repo** | Files | The session's source | Until changed; publish with **Save work** |
| **Session Dropzone** | Files | Files exchanged with this session's coding agent, outside Git | Deleted when the session is archived |
| **Session** | Files (workspace owner only) | The session's runtime files, read only | With the session |
| **Project Dropzone** | Project files | Files shared by every session of the project, outside Git | Until someone deletes them |
| **Project Backups** | Project files | Temporary backups shared by every session | Each file is deleted 2 weeks after its last change |

Each area shows a one-line description under its toolbar. Access follows the
signed-in account; changing a link cannot select another role. **Project files**
is in the Dashboard's **Project** group, so it works with no session selected.

## Upload files

In Session Dropzone, Project Dropzone or Project Backups, open the folder you
want and choose **Upload**, or drag files from your computer onto the area.
Files go straight into the folder that was open when you added them; there is
no separate holding step. You can add up to 200 files at a time, each up to
500 MiB. To send a folder, upload a zip of it: dropping a folder is refused.

While files upload, an **Uploads** card stays at the bottom of the area:

- the header shows how many files are left, the bytes sent of the total and the
  overall percentage, with a progress bar;
- each file shows **Waiting**, its bytes and percentage while it uploads,
  **Finishing**, **Uploaded**, **Cancelled** or the reason it failed;
- the cross beside an unfinished file cancels it, and **Cancel all** cancels
  everything still waiting or uploading. A cancelled file leaves nothing behind;
- a failed file offers **Try again** and **Remove from the list**;
- the arrow hides or shows the list, and the close button clears the finished
  card.

Files upload one at a time, in the order you added them. Keep the browser tab
open until the card says they are uploaded; closing or reloading it stops the
files not yet finished. Each file appears in the folder as soon as it is
complete; nobody sees a half-uploaded file.

In Repo, files go into the current folder: the folder of the file you have
open, or the source root when none is open. Choose **Upload files to …** (the
upload icon above the file list; its label names the folder), choose **Upload
here** in a folder's **⋮** menu, or drag files onto the file list. Repo uses the
same **Uploads** card and name question, and uploaded files appear as ordinary
session changes; publish them with **Save work**. Repo refuses `.git` and the
root `.vibe64` folder, in any letter case. If **Save work**, **Update** or
another change to the session's source is running when a Repo upload finishes,
the upload waits for it for up to 30 seconds; its row says **Finishing — waiting
for Save or another change to Repo**. If it still cannot finish, it fails with a
message; choose **Try again** to send it again.

## When a name already exists

Before uploading, moving or copying, Files checks the destination folder. If
something with the same name is there, it asks once for the whole batch:

- **Replace** overwrites the item that is there (it never replaces the item
  itself or a folder that holds it, and in Repo never a folder holding `.git`);
- **Keep both** gives the new item the next free name, such as `report (1).pdf`;
- **Skip** leaves the existing item and does the rest;
- **Cancel** does nothing.

Nothing is ever overwritten without that choice.

## Create and edit text files

Choose **New file** (on a phone: the **More folder actions** menu), type a name
without slashes and, if you like, its first contents, then choose **Create**. The
file is created in the open folder and opens straight away. Opening a text file
lets you edit it: **Save** (or Ctrl+S, ⌘S on a Mac) keeps the change and
**Discard** drops it. The folder's name, at the left of the file's bar, shows the
folder again once you have saved or discarded. **New
folder** creates an empty folder in the open folder. Use an item's **⋮** menu for
**Rename** or **Delete**; confirm **Delete** to remove a file or a whole folder.

In Repo, use **New file here** in a folder's **⋮** menu, or **New file at source
root**. A file's **⋮** menu in Repo also has **Ask the AI assistant about this
file**: it adds a request about that file below anything already typed in the
chat box and brings the chat forward (on a phone, the chat shows in place of
Files); review it and send it as usual.
Repo opens a Markdown file formatted (switch to **Markdown** for its source).
The formatted view shows no pictures, since a file can name any web address: a
picture of one of the project's files shows as a link that opens it (named by
its description, or by the file's path when it has none), and any other picture
as its description.
Repo changes are session changes like any edit; publish them with **Save work**.
Repo's editor saves as you type. **Undo** (Ctrl+Z, ⌘Z on a Mac, or **Undo** in
the editor's bar) undoes only your own edits to the open file: opening another
file, or the open file reloading after the AI or another window saved it,
starts its Undo there, so Undo never brings back another file's text or the
text before that save.
If the open file is deleted or can no longer be read while you have it open, a
note above the file says so.
Edits not yet saved when you switch to another session are saved to the
session you made them in. If that session refuses them (it was archived, or the
file changed on disk meanwhile), a message says **Your edits to** the file **in
session** its id **were not saved**, with the reason: those edits are not kept,
so open that session's file again and redo them there.
Folders you opened in Repo's file tree are open again, with their contents,
when you come back to the session in this browser.
This browser remembers them for the 50 sessions you used most recently.
Searching Repo for text finds it in every file up to 8 MiB; a larger file (a
database dump or a built bundle) is not searched, and the results say how many
files were left out. Open such a file, or ask the AI to search it, instead.
The session's search index is removed when the session is archived.
The Session area is read only: you can open, download and copy from it, but not
create, edit, rename, move or delete.

## Preview images

Opening a `png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `bmp`, `ico` or `svg` file
shows the image right in the Files pane, in every area including Repo:

- it fits the pane at first; choose **Actual size** (or click the image) to see it
  at full size and scroll around, and **Fit to window** to fit it again;
- the file bar shows its name, and the caption its width × height in pixels and
  its size;
- if an image cannot load, **Try again** retries it.

Outside Repo, **Download**, **Move or copy…** and **Delete** (where the area is
writable) are in the file bar, which wraps below the name on a phone.
**Previous image** and **Next image** (or the ← and → keys) step through the
images in the same folder, and **Esc** goes back to the folder. In Repo, the
editor's own toolbar keeps **Download**, and the file tree's **⋮** menu has
**Move or copy…** and **Copy path**, which says **Copied <path>.**, or that the
browser would not copy it (allow this page to use the clipboard, then try again).

SVG files are shown as pictures only; their markup never runs in the page. In
Repo an SVG also has a toggle to switch between the picture and its source text.

## Move or copy files

Open an item's **⋮** menu (outside Repo, also the file bar when the file is
open) and choose **Move or copy…**. In the dialog:

1. choose **Copy** or **Move** at the top (a read-only Session item opens
   **Copy to**, which only copies);
2. choose the destination area chip;
3. open the destination folder in the list, using the breadcrumb to go back up
   (the list shows only folders; **Show more folders** loads the next ones);
4. choose **Copy here** or **Move here**.

The dialog shows **Into** and the destination it will use. It moves or copies a
file or a whole folder on the server, so nothing is downloaded to your computer
first. From Files, the destinations are Repo, Session Dropzone, Project Dropzone
and Project Backups. From Project files, they are Project Dropzone and Project
Backups, plus the Repo and Session Dropzone of the session open beside the
Dashboard, labelled with that session's name; with no session open, only the
project areas are offered.

Some moves are not allowed:

- the Session area offers **Copy to…** only; it is never a destination;
- an archived session can only copy from its Session area to the project areas;
- a folder cannot go inside itself, and an item cannot move into the folder it
  is already in;
- Repo refuses `.git` and the project's root `.vibe64` folder, in any letter
  case, and every area refuses links and special files;
- one copy carries at most 2 GiB, and so does a move between areas stored on
  different disks; move or copy a larger folder in parts.

After a move or copy a message says what happened, for example "Moved
“report.pdf” to Project Backups › 2026." or, if you chose **Keep both**, the new
name. A copy into Repo is a session change; review it in **Current changes** and
publish it with **Save work**. If an area is busy, for example while another
source change is starting in Repo, another change is being made in Project
Dropzone, or Project Backups maintenance is running, Files says so and changes
nothing; wait a moment and try again. If an item changes while it is being
moved or copied, Files stops and asks you to try again. A copy that fails part
way leaves nothing at the destination, and a move only removes the original
after its copy is complete. In the rare case that a failed move cannot put the
item back, the message says where it is kept for 7 days, in a hidden folder
Files does not show; ask the coding agent to move it back.

## Project Dropzone and Project Backups

**Project Dropzone** is the place to keep files every session should be able to
use, such as briefs, data samples or design exports. Files stay until someone
deletes them. Switching, renewing or archiving a session does not touch it, and
deleting the project keeps it in the project's archive.

**Project Backups** holds temporary safety copies. Every file shows **Deleted
after** and a date. Daily maintenance deletes each file 2 weeks after it was
last written or changed; a newly copied or moved file starts a fresh 2 weeks even
if it keeps an older modification date. Download, or copy to Project Dropzone,
anything you want to keep. This folder does not snapshot your project
automatically. Archiving or renewing a session puts that session's turn
checkpoints here, as `session-checkpoints-<session name>-<session id>.bundle`
(see [Archive a session](session-archive.md)); they expire the same way. Where
the host saves them, the AI conversation that **Zap context** or **Renew** left
behind is here too, compressed into one file,
`ai-history-<session id>-<date>-<time>.tar.zst` (see
[Renew a session](session-renewal.md#when-the-ai-conversation-gets-too-large)),
and expires the same way. Workspace upgrade recovery copies are kept separately and do not
appear here. Symbolic links are not shown or cleaned automatically.

**Session Dropzone** belongs to one session and disappears when that session is
successfully archived. Copy anything you need into Project Dropzone first.

## Star files you come back to

Open a Repo file and choose **Star file** in its header (on a phone, under
**File actions**); choose **Unstar file** to remove the star. Your stars are
yours alone and show in every session of the project, up to 100. The file
list's **Starred** section lists them; a file this session does not have shows
**Not found in this session** until you unstar it. The star button beside the
chat's message box (**Starred**) lists your starred pages and files with one
**Search**; choose a file to open it in Files, or press Enter to open the first
match. While you have anything starred, that star is filled and a small number
on its corner says how many pages and files you've starred. Starring pages is
described in the Pages guide.

## Use files with the coding agent

The coding agent finds the same folders through `VIBE64_DROP_ZONE` (Session
Dropzone), `VIBE64_PROJECT_DROP_ZONE` (Project Dropzone) and
`VIBE64_PROJECT_BACKUPS` (Project Backups). **Copy AI path** copies the open
folder's path (the folder you are in, not only the area) so you can paste it
into a message, for example "Read the CSV in <path> and import it". Files refreshes the open folder when the agent finishes
a turn: an open file is read again at once and its folder listed again when you
close it, and a file with unsaved changes waits until you save or discard them.
**Refresh** reloads it at any time. Session Dropzone, Project Dropzone and Project
Backups each keep unfinished uploads, copies and moves in a hidden
`.vibe64-incoming` folder, which Files never shows and which nothing should
change; Files clears what is left there after 7 days.

## Open a file from a link

A link to a file or folder in a chat opens it in Files, in the area it is in:
Session Dropzone, Repo and Session in **Files**, Project Dropzone and Project
Backups in **Project files**. This works in every chat: the main chat, AI tasks,
temporary chats and Colleague. In an archived session's chat, links to the
project's areas open; that session's own areas went with its archive. A link
can be written as:

- an absolute path, such as the path **Copy AI path** gives;
- a path relative to the session's source, such as `src/app.js:12` (a line
  number opens the file at that line);
- a path starting with `$VIBE64_DROP_ZONE`, `$VIBE64_PROJECT_DROP_ZONE` or
  `$VIBE64_PROJECT_BACKUPS` (or `${VIBE64_DROP_ZONE}` and so on), the names the
  coding agent uses.

A folder opens the folder; in Repo it opens in the file list, with the folders
above it open. A path that passes through a link into another area, such as a
folder in Repo that links to the Session Dropzone, opens in the area it leads
to. A file that is no longer there shows its folder and says so. If the open
file has unsaved changes, Files asks you to save or discard them first. The
Session area opens for the workspace owner only. A link to anywhere else opens
nothing and says why, for example **“passwd” is not in this session's or this
project's Files, so Vibe64 cannot open it.** A link to a page of Vibe64 or to a
website opens that page as before. A link in Colleague, an AI task or a
temporary chat opens in the session on screen. On a phone, Colleague minimises
when you follow a link in it, so the file shows; tap Colleague to go back. A
link in Colleague's **Previous conversations** puts them away at any width;
**Previous conversations** then opens again on the same conversation.

Only links open files: a path the agent writes as plain text or as code is not a
link, so ask it to write file paths as Markdown links, such as
`[the report]($VIBE64_DROP_ZONE/report.csv)`.

A Files address also opens a file or folder: add `area` (`repo`, `drop-zone`
or `session` on **Files**, `project-drop-zone` or `backups` on **Project
files**) and `path` (relative to the area) to the page's address, for example
`…/dashboard/files?area=drop-zone&path=reports/q3.csv`. Files opens it once,
then the address keeps only the page, so a reload stays where you are.

## On a phone

The areas fill the width as tabs. **Upload** stays in the toolbar and the other
folder actions are in **More folder actions**. Each item's **⋮** menu has
**Download**, **Move or copy…**, **Rename** and **Delete**. Opening a file fills
the pane; the folder's name at the left of its bar returns. The move or copy and new file dialogs open
full screen, with **Close** and their action (**Copy here**, **Move here** or
**Create**) at the top so the keyboard never hides them.

## What Colleague can do

Colleague can explain all of this and open **Files** for a session or **Project
files** for the project in your browser; ask "Open Project files". It cannot
choose files from your computer, upload, move, copy or read file contents itself.
Ask the coding agent to create, inspect or tidy files, or do it with the controls
above.
