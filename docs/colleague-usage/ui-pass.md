# Run a UI pass

A UI pass brings the screens of your app in line with the project's UI
guidance: layout, spacing, typography, colours, controls and how screens
behave at narrow and wide widths. For a Material 3 project it follows that
guide's method and checks the screens against it. It keeps what each screen
does; a real defect it finds is fixed separately, proven by a test that failed
first. What is outside its scope it fixes too when the session can; only what
needs you or what the session can't reach is left for you, each with its reason.
Senior checks the screens it changed in the managed browser and reports what
changed and what it verified. It never commits, pushes or publishes.

The UI pass sits beside Deslop. Deslop cleans up code; the UI pass cleans up
screens. It runs only when you ask for it, from [Passes](passes.md) or in the
chat, as a request of its own: it never joins a plan and never runs by itself
after one.

## Ask for a UI pass in the chat

Type one of these as the whole message in main chat and send it:

| Message | What the UI pass covers |
| --- | --- |
| `UI pass` | The changes the current task made (the same as `UI pass: this task's changes`). |
| `UI pass: the bookings pages` | That named part of the app. Name it in your own words. |
| `UI pass: the whole app` | Every screen of the app. |

`UI pass on …` and `UI pass for …` work as well as the colon. A message that
only mentions the UI pass, such as “What does the UI pass change?”, is ordinary
chat and starts nothing.

In the chat's **Passes** list, select **UI pass** and **Run**: **Since it last
ran** sends Genesis's request for the changes since the UI pass last
completed, judged against the whole app, and **The full codebase** its
whole-app request; a UI pass done before reads only what changed since its done
commit either way. Only those runs finish the UI pass, once their plan is
archived completed. See [Run a pass on your app](passes.md) and [When a pass is
finished](passes.md#when-a-pass-is-finished).

The UI pass runs in its own turn on your **Senior** model, whatever the chat
mode, the way “Deslop” does; in **Custom** it uses the Custom model. It ends
**Done** or **Needs you**, with numbered questions.

It cannot start while:

- the AI is still working: the chat says **UI pass uses the Senior model in its
  own turn. Finish or stop the current turn, then send UI pass again.**
- a goal is unfinished: the chat says **UI pass can't start during the current
  goal. Choose Continue above the message box to finish it, or Cancel goal to
  end it, then send UI pass again.**

In both cases the message is marked as not sent, with **Edit** and **Cancel**,
so you can send it again once the chat is free. If your Senior model is
unavailable, or cannot use coding tools, the UI pass is refused with that
reason instead of running on Junior; choose a Senior model in **Models**.

## After a plan

The UI pass never runs by itself: not after a plan, when a turn ends or when
you **Save**. A finished plan runs only its own Review and Deslop (see [A
plan's steps](plan-steps.md#a-plans-steps)); type **UI pass**, or use
**Passes**, when you want the plan's screens checked. Team members don't see
Passes. Temporary chats and AI tasks have no plans; ask for a UI pass there and
it runs as its own turn.

## Ask Colleague

Colleague can explain the UI pass and its scopes. It can also:

- start one: ask, for example, “Run a UI pass on the bookings pages in this
  session”; Colleague sends the matching `UI pass` message to main chat, which
  you then see there. A team member's message waits for the owner's approval as
  any other main chat message does.
- tell you when the UI pass last completed in the project.

A question or an offer starts nothing; Colleague acts only on your direct
request or an offer you accept.

See [Run a pass on your app](passes.md) for the passes, [Choose
what happens once work is finished](chat-settings.md) for automatic save,
[Choose Auto roles and follow the workflow](auto-workflow.md) for Auto, and
[Goals and model changes](coding-agent-goals.md) for goals.
