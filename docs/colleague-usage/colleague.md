# Talk with Colleague

Open Colleague with its avatar button in the page header. On desktop it opens a
380-pixel drawer on the right, beside the workspace or Preview. The workspace
stays mounted and usable in the remaining space; there is no dimmed backdrop.
On a phone, the same conversation fills the screen or hides behind its launcher.
Messages, the typed composer and optional speech controls appear together,
without Talk/Text tabs.
Opening does not start the microphone or enable sound. Tap **Talk** for hands-free,
or hold it and release for push-to-talk; connection setup is automatic.
Typed chat remains available if voice setup fails.
Colleague uses your current Studio login for chat and live updates. If the login
expires, sign in again and reopen Colleague; check any uncertain delivery before
retrying. Colleague can explain the steps, but you must sign in yourself.
Colleague replies briefly by default, usually one or two short sentences.
Ask for a detailed explanation when you want more. A greeting gets a greeting;
project/page details appear only when relevant.
Message timestamps include the calendar date and time in your browser's local
timezone, on desktop and phone.

The conversation shows its face and voice buttons at the top right of the
message area, immediately below the header. Talk and the speaker control sit
below the face. The small round minus at the end of that control row
(accessible label **Minimise avatar**) removes the face and its controls without
stopping audio or work. The anonymous **Show avatar** icon at the top right
reopens it. Colleague remembers your last choice and starts that way after a reload.
Messages remain visible while they scroll behind the transparent space around
the face. A short container can temporarily shrink it. While hidden, passive
**Listening** and **Speaking** icons show unmuted capture and active audio
separately. They are not buttons; **Show avatar** is the only action in that
row. Expand it to use the voice controls. Speech review and retry stay visible
independently of the face.
The microphone and speaker are independent; recording does not turn spoken
replies on. Typing and ordinary steering preserve ongoing audio. During live
hands-free capture, typed composition and sending stay independent
of pending speech and its inline editor. One-off recording, push-to-talk and
startup still gate Send; your typed draft stays editable and separate. Minimizing
keeps voice active.
The top-right **Minimize conversation** minus hides the view;
clicking the visible header avatar also minimizes. **Close** X stops voice;
Escape while focused inside the conversation also closes it. Clicking the desktop
workspace leaves the drawer open. Draft, history and unfinished words stay when
you minimize or resize; Close explicitly discards unsent speech.
While minimized, a badge on the header avatar shows voice; a microphone and ring
mean it is listening. Tap the avatar to reopen, or its adjacent **Stop voice chat**
button to stop audio without reopening or stopping the agent's work.
While Colleague works, a dot shows on the header avatar, and a screen reader
reads "Colleague is working" (your name for it) after the button's name, which
stays **Open Colleague** or **Minimize Colleague**.
See [Voice chat](voice-chat.md) for recording, sound, target switching and recovery.

The temporary speech bubble has **Discard unsent message** (X) and **Edit unsent
message** (pencil). X removes only those unsent words. Edit opens an editor inside
the same speech bubble, preserving its identity and focus. The existing Send
control sends the reviewed words; your separate typed draft stays untouched.
An uncertain speech message cannot be edited, discarded or resent. A newer
known-unsent bubble can still be discarded with its own X. To become idle before
starting fresh, pause the microphone first, then discard that newer bubble.
Pausing alone retains its capture and words. Edit of a definite failed submission
retires its rejected local request so the next explicit Send uses the edited
text and current intent; plain Retry keeps the original request.
These actions remain guarded during admission and sending. Taking current words
may restart hands-free capture unless the microphone was paused. Recovery does
not stop the existing spoken reply or replace your typed draft.

Type in the message box, then click **Send**. With a nonempty draft, Tab moves
directly from the text field to Send and Enter sends the message. While
Colleague is working, you can send typed or spoken follow-ups. Each keeps its
own message and the page or conversation you were viewing when you sent it;
later navigation does not redirect it. Codex, Claude and OpenCode save accepted
follow-ups while the response finishes. New messages supersede proposed
actions; actions already started are not undone. With an API model, follow-ups
show as **Pending** until Colleague is ready for them, then are sent in order.
Speech uses the same conversation; queued typed and spoken messages stay
separate. **Stop** explicitly stops its current work and cancels follow-ups
still waiting to be sent; saved messages remain. Stop is saved even when a summary Helper cannot be
closed yet; its error names that Helper and its reason, and the next summary
retries closing it. The message box keeps its original model button at the left and
Stop/Send controls at the right. Avatar and voice buttons are outside that toolbar;
showing or hiding the face does not rearrange the composer buttons.
Stop also works while Claude is starting. It cancels that startup without waiting
for the connection timeout. If cleanup cannot be confirmed, the error remains
visible and Stop can be retried; it does not claim that work has stopped.
Stopping Colleague leaves your other agent conversations running.
Finishing, restarting, archiving or deleting a lesson stops its teacher's reply.
Minimizing or reopening the view does not itself stop a response.
The model picker is unavailable during a turn or while sending.
A completed reply returns the chat to ready and restores the model controls
through its live connection, without reloading the page.
If no usable model is connected yet, Colleague shows a warning as soon as you
open it (or after your first request) that nothing is sent and your draft is
kept. Choose **Set up your AI** to open the guided AI setup, which recommends a
provider, opens its sign-up page and connects it, then switches Colleague to that
AI's Senior model. Then return and press **Send**. Opening setup does not send the draft or
promise a response from an unavailable model. Credential entry and provider
consent remain your actions.
Colleague starts on the Colleague model of your setup in **Models** (see
[AI model setups](ai-model-setups.md)): the owner's follows Senior unless the
owner chose another; team members start on the team setup's Colleague model.
Each person can pick their own model from Colleague's model menu, which lists
only models they may use (team members never see personal plans). Your pick is
yours alone and does not change Models or anyone else's Colleague.
Changing its selection keeps this conversation and its saved messages and
replies, including when you switch between a native assistant and an API model.
A changed engine, provider, model, agent or effort prepares a fresh conversation
for the next message; choosing the same selection retains the current one.
Applying the selection does not send a message or start model work.
The new native conversation receives recent saved messages as excerpts of up to
2,000 characters each. Its 24-message window includes your current message,
leaving up to 23 earlier excerpts. Your full saved replies remain in the chat,
and your next message is sent in full.
If Colleague reports that its previous native turn must be stopped, click its
existing **Stop** control before selecting a model, including the same model.
A failed response can leave native cleanup unfinished; selecting a model does
not silently stop it or resend the request.
For native reply failures and AI setup errors, see
[Colleague delivery and recovery](colleague-recovery.md#failed-replies-and-setup).
For **Retry**, **Start fresh**, **Previous conversations** and retained
drafts, see [Colleague delivery and recovery](colleague-recovery.md). Recovery
never automatically resends an unconfirmed message.

Colleague's conversation follows your mode: Develop has your one conversation,
and in Learn mode each lesson has its own teacher conversation (see
[Lessons: Colleague teaches](learning-with-colleague.md)). Pressing **L** shows
the other mode's conversation; nothing is lost or interrupted.

Colleague prepares its selected native assistant and checks its connected account
without requiring an open project. A host execution error during preparation
does not by itself mean that account is disconnected. Ask the workspace operator
to restore execution, then retry in the same conversation. Use **AI Accounts**
to reconnect only when the account check asks you to sign in.
Colleague uses the same saved native Claude login as Main. Opening Colleague
does not move that login to another profile or require a separate sign-in.
Changing the workspace Claude account (signing in, signing out or **Remove AI**)
stops nothing and waits for nothing of Colleague's. An answer in progress keeps going:
Claude Code reads the current sign-in for each request, so after a switch it
continues on the new account, and after a sign-out it ends at once with "Claude
isn't connected. Sign in to Claude, then send your message again." Your next
Colleague request runs on the current account and keeps the conversation
history. A completed action receipt from the old account cannot be replayed as
the new account.
Saved Colleague errors stay inside Colleague when you reopen the workspace; they
do not raise an unrelated global alert over your project chat. Open Colleague to
read the error and its recovery controls.
If reopening reports another working directory or credential home, ask the
workspace operator to restore the original host configuration. Do not move native
history files or change accounts to bypass the warning. The shared driver can
resume a verified scoped Claude binding without creating another native thread;
it does not automatically recover bindings retired by an earlier application
upgrade. Those records need the operator's verified offline state upgrade.
If a model rejects a sent request, its error appears in the message box. Your
request remains in the conversation; this is separate from **Reconnecting…**,
which reports a failed connection check. Read the error before sending again.

Colleague keeps its operating instructions across follow-up questions and tool
checks. You do not need to repeat them or restart the conversation when its
available product tools change. Current permissions still apply to each action.
The same instructions remain available after the assistant compacts its context
or reconnects. If a connection check fails, inspect the reported status before
retrying an action; Colleague does not automatically repeat an uncertain tool
operation. If the error asks you to close an attached native assistant terminal,
close it before resuming the conversation.

If a requested view or diagram opens but its confirmation fails, leave it open
and ask Colleague to inspect its current state before asking for another change.
Rechecking the same pending confirmation keeps the original browser result; it
does not repeat the navigation or presentation command. Changing account retires
that pending confirmation rather than sending it as the new person.

Reply text appears progressively while Colleague is answering. A character split
across updates appears only after its remaining part arrives; the completed reply
is unchanged. The chat receives live updates and refreshes the conversation after
reconnecting. Completed replies and progress are retained; an interrupted answer
is not shown as a completed reply. Live updates and refreshes keep the same
conversation and expanded messages in place; with voice available, Colleague can
begin speaking readable phrases while the answer is still growing. Stop or new
steering clears the unfinished reply. Reopening the drawer while it is working
shows the current reply again. Tool requests and their arguments are not
displayed as chat text, in the chat or in its older-message pages.

Colleague accepts completed replies up to 16,000 characters. A longer reply
reports a failure instead of silently cutting the answer short or saving it as
complete; streamed previews stay within that bound. Native models can correct
invalid responses automatically. If an error remains, your request remains in
history: read the error, then ask for a shorter answer; the failed request is
not automatically sent again. This reply limit does not reduce the separate
limits for supported application actions.

If updates cannot reconnect, the compact chat warning retains already loaded
history and your draft. Use **Reload chat** in that warning to observe the same
conversation again; it does not resend a message. A connection warning does not
prove that Colleague has stopped working. If access is denied, cached content is
cleared and the recovery button is hidden. Sign in with the authorized account
and reopen Colleague. These controls also apply to the full-screen phone chat.
While the warning is present, the avatar and its controls move above the messages
to leave the text and **Reload chat** reachable. This temporarily leaves less
visible history; clearing the warning restores the floating avatar without
changing its size preference, loaded messages or your draft.
Scroll chat if a short phone view cannot fit the warning and composer together.

When a question needs a lookup or another product action, Colleague can show
and speak a short progress sentence before its final answer. Each is spoken once;
finishing and saving the answer does not replay its opening words. Progress describes
what it is checking; it is not confirmation that an action succeeded. Stop or
new steering clears old progress. The acknowledgement is temporary: the completed
answer enters saved history, while new progress text does not. Existing historical
messages remain unchanged. Native Codex can use its completed progress sentence
when that exact output was observed under the admitted request. An unfinished
sentence or an output without that verified request identity cannot supply it;
the normal fallback remains available. A late sentence from earlier steering
cannot become the current request's acknowledgement.
Progress longer than 280 characters is rejected before its requested action
starts. Native models can correct an invalid response automatically. If
correction fails, your message and history stay available for a follow-up; read
the error before retrying.
If no progress sentence is available when the first action starts, Colleague says
“Let me check that.” The first acknowledgement stays available during the lookup,
including when you reopen the conversation, until the answer replaces it.
Background monitoring does not speak an interactive lookup acknowledgement.
Its completed notification can still be spoken when sound is on. A saved notice,
“An update from what you asked Colleague to watch.”, appears before the completed answer,
including after reopening. Internal watch instructions and tool arguments stay hidden.

For response watches, watching more than conversations (such as a
project's publication), Learning observation and recorded action outcomes, read
[Colleague watches and operations](colleague-watches.md).

## Colleague outside projects

Colleague works on every screen, not only inside a project: the account menu,
AI setup, Courses and any other screen outside your projects. Ask how to do
something there and it reads this release's guide first. If one guide in this
release is too large or cannot be read, Colleague tells you that topic is
unavailable instead of guessing its steps, and still uses every other guide.
Ask “Show me where…” and it points at the place, or opens it when you ask it
to; it only offers places this Vibe64 has and that you may use. It can watch what this Vibe64
lets it watch for you. A studio lesson's step bar points at the same places.

Recognized words can appear as a Pending user message in chat; acceptance replaces
it with the saved message once. Unsent or discarded words are not saved history.
Review and recording controls live beside the same typed composer. Microphone permission
and recording require your interaction; Colleague can explain the steps but cannot
grant permission or press them for you.

After an application upgrade, an older Colleague history may require an operator
state upgrade before it can open. Written history is preserved; interrupted work
is not repeated. See [Colleague upgrade recovery](colleague-upgrade-recovery.md).

## Secrets and Save

Colleague never asks for a secret value (an API key, a token or a password) in
its chat. It shows a card above its message box instead, with a masked field
that sends the value straight to where it is kept, and it is told only the
outcome. See [Secrets an assistant asks you for](secure-requests.md).

Colleague never saves a session, and nothing it sends saves one. When a
session's work should be saved, it tells you to answer that session's Save
question in its chat (`[1] Save this session's work? …`), or to press **Save**
(see [Acts only you do, by your answer in the chat](ai-save-and-update.md#acts-only-you-do-by-your-answer-in-the-chat)).

Publishing the packages is yours alone too, and so are a host's **Publish to
Staging** and **Deploy to Production**: no tool of Colleague's does them, or
asks for them. Press the button on their page, or answer **Yes** to the
session's Main chat AI when it asks
([Acts only you do](ai-save-and-update.md#acts-only-you-do-by-your-answer-in-the-chat)).
Colleague can read their state and plans and explain them.

## Ask Colleague to coordinate

For example: “Get the agent to implement password reset. Discuss its plan, let
it finish, arrange a review, and bring it back ready for my testing. You have eight
turns.” Colleague retains the original criteria, exact session and turn allowance.
It sends through the normal coding-agent operations, waits through code-driven
watches, and creates a reviewer in the same session after implementation settles.
The person does not have to choose Senior or Junior unless they have a preference.

Colleague can ask routine questions and request corrections within that assignment.
Consequential product decisions, expanded scope and extra turns need the person.
“Ready for testing” requires evidence against the original criteria and a review;
two agents agreeing that they are done is not sufficient.

Independent assignments can span projects and sessions. Explicitly tell Colleague
which assignments may exchange relevant findings; that permission does not merge
their source, make permission transitive or enlarge their budgets. Cancellation
of follow-through does not itself stop the coding agent. Request that stop separately.

When Vibe64 restarts or updates, follow-through that was only waiting keeps
waiting and continues after you open Colleague again. If Colleague was working on
a reply or summary at that moment, the restart interrupts it like **Stop**: its
assignments wait until you ask Colleague to resume them.

You can also ask it simply to watch a conversation and tell you when the agent
answers. Such a watch authorizes reporting only, not sending further work.

For the coding chat's Send and Steer controls, see [Coding agents](coding-agents.md).
