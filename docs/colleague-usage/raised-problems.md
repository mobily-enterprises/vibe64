# Problems the AI raises

When a session's AI needs something it can't fix itself (the platform, a
managed service such as the project's database server, or access the session
doesn't have), it raises a problem instead of waiting or guessing, tells you in
its reply, and carries on with whatever it can.

## What the AI does

The AI runs `vibe64-helper raise-problem "<title>" "<details>"`: a short title
(up to 300 characters) and what's wrong, what it tried and what it needs (up to
3,600 characters). A report of the session goes with it, gathered and masked the
way [Report a problem](report-a-problem.md) gathers one, but never the chat's
words. It is raised for you, the person whose request the AI is working on.

The AI is told the problem's reference, and a link when there is one, and tells
you both in its reply. It is never told of replies, so it doesn't wait for one,
and each raise is a new problem.

So that an AI can't flood the host in your name, a session's AI raises at most
5 problems in an hour, and all the AIs working for one person 10 between them;
past that, nothing is sent and the AI tells you what is wrong and what it needs
instead. The same title and details raised again within the hour are refused as
already raised, with the first one's reference. A shared server's restart or
stop (below) is a raise too, and counts the same.

## Where it goes

On your own computer nothing hosts the editor, so nothing is sent: the AI says
so and tells you what is wrong and what it needs, for you to act on. An editor
run by a hosting service sends the problem to that host, which may turn it into
a ticket you follow at the link the AI gives you. The host's own guide says
where its problems go and who reads them.

## A question from the host

A host may ask you something about a problem raised in a session, by its AI or
by you with **Report a problem** on the session's page: for example, whether its
support staff may read the project for a while to diagnose it. The question is a
card in the session's chat, above the message box, and it stays there, through
reloads, until you answer it. It names the problem's reference; where the host
gave a page for the problem, the reference opens it in a new tab.

- **Allow** tells the host. Its answer shows in the chat until you select
  **Close**. If the host refuses, the card stays and says why below the question.
- **Not now** puts the card away. The host is not told.

Only you, signed in, answer it: the AI and Colleague can't. A session shows its
newest five questions; an older one goes when a sixth comes.

## A server every project shares

A database server every project on the workspace shares is restarted or stopped
only for a reason: the AI runs the command with `--reason "<what is wrong and
why this helps>"`, and the restart or stop is raised as a problem first, with
that reason. Where it can't be raised, the AI doesn't restart or stop the server:
it asks you to, and says why. See
[The AI and the project's servers](project-services.md).

## Raise one yourself

Use **Report a problem** in the **Account** menu. It gathers the same kind of
report, you read the whole of it, and an editor run by a host that takes
problems shows its **Send** button. See [Report a problem](report-a-problem.md).

## What Colleague can do

Colleague can explain this guide and point at the question's card in the chat
and at **Report a problem**. You answer a host's question yourself, on desktop
and mobile alike.
