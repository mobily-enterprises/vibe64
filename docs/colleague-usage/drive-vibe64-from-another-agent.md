# Drive Vibe64 from another agent (MCP)

Another AI agent on your computer, such as Claude Code acting as your
orchestrator, can drive this workspace's coding sessions for you through
Vibe64's MCP server. It is a second door onto what Colleague does: the agent
lists projects and sessions, reads chats, sends messages and answers, stops the
AI and watches for replies, with exactly your access, checked again on every
call. For Colleague itself, see [Talk with Colleague](colleague.md) and
[Colleague watches](colleague-watches.md).

## Connect Claude Code

The MCP server is at your editor's address followed by `/mcp`, for example
`http://localhost:5173/mcp` for an editor on this computer; a host gives the
address of its own editor. Opened in a browser, the address shows a short page
saying it is your workspace's address for AI agents, with the command that
connects Claude Code. The **Connected agents** page
(`/app/connected-agents`) shows yours, with the command ready to copy.

1. In a terminal, run
   `claude mcp add --transport http vibe64 <your editor's address>/mcp`.
   Add `--scope user` to use it in every project.
2. Start Claude Code, type `/mcp`, choose **vibe64**, then **Authenticate**.
   Your browser opens.
3. Sign in as you sign in to the editor, if you are not already. The
   **Connected agents** page says "Claude Code wants to act for you in this
   workspace". Choose **Approve** (or **Decline**). The browser returns to
   Claude Code, which keeps and refreshes its own sign-in: there is no token to
   copy.

Any MCP client with OAuth works the same way: it registers itself, opens the
same page, and you approve it.

## What the agent can do

- **list_projects** and **list_sessions**: your projects, and each session with
  its name as its tab shows it (the name you gave it, or **Session** and its
  id until you name it), its chat's state (working; background, waiting on background commands such as
  the plan's full test suite; waiting for you, with its question or with its
  plan waiting for you; paused, its plan paused until you press **Resume**;
  finished or failed), whether it waits for you (`needsUser`) and, for a
  waiting plan, its line (`waitsFor`, such as **Waiting for you: the final
  check still fails after one fix**, or **Waiting for: …** when its AI waits
  for something outside the chat; a final check's wait is explained by the
  session's AI in its chat, which read_chat returns), whether its work is
  saved, and whether it is behind main. A paused plan doesn't wait for you.
  Only your own message in the chat carries a waiting plan on: the agent's
  messages never do.
- **read_chat**: a chat's recent messages, whether the AI is working, whether
  the session is waiting on background commands, the questions it waits on
  with their options, whether its plan waits for you, with its line, and
  whether you paused it.
  Its cursor returns only newer messages next time.
- **send_message**: a message to a chat, exactly as if you typed it. An idle
  chat starts a turn with it; while the AI works, it joins the running turn, as
  **Steer** does, and the AI reads it at its next step. The chat shows it with an
  **Orchestrator, for <you>** chip.
- **answer_question**: answers the chat's numbered questions by number and
  option, or in its own words, with optional context, as the question panel
  does.
- **stop_turn**: stops the running AI turn, as **Stop** does.
- The agent has no tool that carries a plan on, pauses or resumes it: a
  message it sends is answered as a request of its own, and never carries a
  waiting plan on. Your own message, **Pause** and **Resume** stay yours.
- **watch**: tells the agent when a chat replies, asks a question or its plan
  waits for you (with why, `waitsFor`), finishes
  (including any background commands it waits on, such as the plan's full test
  suite), fails or is saved, or when a watch source changes (such as a project's release
  on its **Packages** page). A watch names its project, except on a studio
  watch source (one `list_watch_sources` gives `scope: "studio"`). Events
  arrive as MCP notifications on the agent's open connection, as they happen;
  a source that announces no changes is read again every 30 seconds, as
  Colleague reads it. A watch only reports.
- **request_secret**: asks you for a secret value (an API key, a password) for
  the session's AI, the project's Development or Staging Env, or Production.
  The agent's client shows a one-time Vibe64 link (MCP's URL elicitation); you
  open it, sign in and answer, as [Secrets an assistant asks you for](secure-requests.md)
  describes. The agent learns only the outcome (set, declined, refused or
  expired), never the value. A client without URL
  elicitation gets the same link in its error, and one that doesn't show the
  link within a minute gets it in its answer (state `pending`): either gives
  you the link. When you finish on the page, Vibe64 tells the agent's client
  the request is done, so a client still showing the link closes it by
  itself. When you answer later, the agent is told if it watches the
  request (the `secure-request` watch source), and **read_request** reads its
  state by its id at any time. A tool that fails says why after "Vibe64
  could not complete this:".
- **wait_for_events**: the same events for a client that does not show MCP
  notifications. Claude Code today does not show a server's notifications to its
  model, so ask it to call `wait_for_events` after setting a watch.

Every message, answer and stop is recorded in the editor's log as done via MCP
by you.

## What stays with you

Granting access (such as a ticket's **Allow**), reading secrets and Env values,
publishing, Staging and Production, releases, and account, billing and
permission changes stay in the editor. The agent is told so if it tries.

Save is yours too: the agent has no tool that saves, and a message or answer it
sends never saves, even an answer to the session's Save question. When the
session's work should be saved, the agent tells you to answer that question
(`[1] Save this session's work? …`) in the session's chat, or to press **Save**
([Acts only you do, by your answer in the chat](ai-save-and-update.md#acts-only-you-do-by-your-answer-in-the-chat)).
An agent that still calls `save_session` is told the same.

A secret is set only when you type it on its page: a secret is never a tool
argument, so no AI model sees it, and an agent that sends one as an argument is
refused and nothing is done with it.

## Revoke an agent

Open **Connected agents** (`/app/connected-agents`). Each approved agent shows
when you approved it and when it was last used. **Revoke** ends its access at
once: its open connection closes and its tokens stop working. To connect it
again, authenticate again from the agent.

## Orchestrator access (agents without OAuth)

For an agent that cannot sign in with OAuth, create a personal access token on
the same page under **Orchestrator access**: name it after the agent and choose
**Create token**. It is shown once: copy it into the agent's configuration as
the `Authorization: Bearer <token>` header for the MCP address. Never put it in
an address. It acts with your access, and **Revoke** stops it at once.

A token expires after 90 days without being used: each use moves that date, so
a token an agent keeps using never expires. Tick **Never expires** before
**Create token** for one that must keep working however long it sits unused.
Each token's line shows when it was created, when it was last used, and
"expires <date> unless used", "expired <date>" or "never expires". An expired
token stays listed until you revoke it; create a new one for the agent. Tokens
made before expiry began count their 90 days from the day your editor first
ran with it, so none stops working on the day it arrives.

On a host where people are members of a workspace, a person who stops being a
member loses every agent they approved and every token they made, at once.
Adding the same login back later restores none of them: connect the agents and
create the tokens again.

## When something goes wrong

- **The agent says it is not signed in**: run `/mcp` → **Authenticate** again;
  a revoked or expired sign-in starts over.
- **An agent using a personal access token is refused ("The token is invalid,
  expired or revoked")**: on **Connected agents**, its token says "expired"
  when it went 90 days unused. Revoke it, create a new one (tick **Never
  expires** if the agent uses it rarely) and give it to the agent.
- **"This sign-in request has ended"**: the request waited more than ten
  minutes or was already answered. Start the agent's sign-in again.
- **"Too many requests from this address. Try again in N seconds."** (HTTP
  429): the agent, or something else at its address, started too many
  sign-ins, registrations or token refreshes in a short time. Wait the seconds
  it names (its `Retry-After`), then run `/mcp` → **Authenticate** once; repeated
  retries only keep the wait going.
- **"Too many agent sign-ins are waiting here. Try again in a few minutes."**:
  this editor holds as many unanswered sign-ins as it keeps, and it never drops
  one a person may be answering. Wait a few minutes, until the waiting ones are
  answered or end, then authenticate again. **"This editor has too many agents
  signing in or connected to register another"** is the same for new agents.
- **The agent was signed out and its refreshes fail** after it or something
  else used the same refresh token twice: a refresh token works once, so a
  second use looks stolen, and Vibe64 ends that sign-in and closes its
  connection. Its tokens stop working, as a **Revoke** does. Run `/mcp` →
  **Authenticate** again and approve it; if it happens again without a reason
  you know (two copies of the agent sharing one sign-in), revoke it on
  **Connected agents** and check where its tokens are kept.
- **A tool says you do not have access**: the agent has your access only; open
  the project yourself to check.
- **"This browser would not copy"** under the command or a new token: the
  browser refused the clipboard. Select the text and copy it yourself; a token
  stays shown until you leave the page.
- **A watch ended with a reason**: it could no longer read what it watched,
  usually because access changed. Set it again once access is back.
