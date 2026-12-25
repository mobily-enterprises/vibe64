# Lend your browser to a session's AI

You can lend your own Chrome to one session's AI for a while, so it can check the app it is building, read a page or
follow a sign-in in a real browser, signed in as you, while you watch. The AI works only in a purple **Vibe64** tab
group in your browser, through the Vibe64 browser extension, and asks you before each new site unless you switch that
off.

In the editor on your own computer, you lend it from the editor's own page. Colleague can explain it,
but it cannot lend it, stop it, read whether or where it is lent, or see or change your site lists. A host that runs
the editor for several people may decide who can lend and for how long; its own guide says so.

## Install the extension

Open the account button at the right of the app header → **Account settings** → **Your browser**. It shows where the
extension comes from:

- **Add to Chrome** opens its Chrome Web Store page, once it is listed there.
- Until then, **Download the extension**, then:
  1. Unzip the download into a folder you keep (Chrome loads it from there each time it starts).
  2. Open `chrome://extensions` in Chrome.
  3. Turn on **Developer mode**, at the top right.
  4. Press **Load unpacked** and pick the folder.

The same extension works with every Vibe64 editor; the download made by your editor lists your editor's address, and
the one from the store lists the local editor too.

## Lend it

1. Open the session. In the top bar, choose the **browser window** button, **Lend my browser**.
2. Under **For how long**, choose **15**, **30** or **60 min**, or **Until I stop it**, then **Lend for … minutes** (or
   **Lend until I stop it**). The page hands the loan to your extension.
3. The extension opens its own small window: **Lend this browser to <the editor's address>?** Choose **Allow** (closing
   it, or **Decline**, declines). The dialog says "Check your browser" meanwhile, and closes once the extension is
   connected. It also offers **Pair by pasting**, which shows the address and code to paste into the extension in
   another browser, and **Stop**, which ends the loan.

The editor's page hands the loan to the extension only when you opened the editor at `localhost` or `127.0.0.1`, on
whatever port it printed. Opened by another address (such as this computer's address on your network), the extension
cannot be reached, and the paste below needs a secure (`wss://`) address, so lend from the editor at `localhost`.

Your browser can be lent to one session at a time: if it is lent elsewhere, the dialog says which project; stop it
there first. **Your browser** in Account settings also shows where it is lent, with **Stop**: it reads that when it
opens, after its own **Stop** and when the editor's connection comes back, and follows other changes by itself only
while the session the browser is lent to is open behind it. Open it again to see a loan that has ended since.

A banner then shows **Using <you>'s browser until 14:30** (or **until you stop it**; to others, **until <you> stops
it**) to everyone who opens the session, with whether the extension is connected and the AI's newest command, and
**Stop** for you. Until the
extension connects, the banner in the browser you lent from also offers you **Pair by pasting**, which opens the
address and code again. Chrome also shows its own bar saying the extension is debugging the browser, while the AI
uses a tab.

## Stop it

The loan ends:

- when its time is up, if you chose a time (the extension also ends it itself at that time); a loan **until I stop
  it** has no end time, so stop it when you are done;
- when you press **Stop** in the session's banner, in **Your browser** or in the extension's toolbar popup;
- when you close the tab group's last tab (that is a Stop);
- when the browser disconnects, for example when you close it, or stops answering for 45 seconds;
- when the session it is lent to is archived;
- on a host that signs you in, when you sign out of the editor where you lent it (or that sign-in ends any other way);
- when the editor restarts.

The tab group stays, renamed **Vibe64 (ended)**, with its tabs yours again.

## What the AI may do

The AI uses `vibe64-helper browser`: it lists the group's tabs, opens and navigates http and https addresses in them,
closes them, runs a script in a page, takes a screenshot and sends Chrome DevTools commands to a page. It can use your
browser only while the session's latest request was sent by you: when another person's request is the latest, it is
refused.

- It reaches only the tabs in the **Vibe64** group. Drag a tab into the group to share it; drag it out to take it
  back at once.
- Its DevTools commands are a fixed list that reads and drives the page itself. It cannot read the browser's cookie
  store or other sites' stored data, press copy, cut or paste (by keys, menu commands or the middle button), drop files
  onto a page or upload a file, change where Chrome saves files, or reach your other tabs, windows or the browser
  itself. Its scripts never run as your own gesture, nor with DevTools' console helpers, so they cannot read your
  clipboard; a page's own script can still write to it, as that site could while you use it. `vibe64-helper browser`
  refuses any other DevTools command before it reaches your browser.
- On a page you let it use, a script it runs sees what that page's own scripts see, including the cookies and stored
  data that page can read. Allow a site only when the work needs it. Frames inside that page, even from other sites,
  are used under that page's permission, by clicking and typing; its scripts run only in the page's own main world.
- On a blank tab it can only take a screenshot, navigate or close it.
- It is told never to type a password or pay for anything, and not to read private data the work doesn't need.

For the AI, `vibe64-helper browser --help` lists the commands. `screenshot <tabId> -` writes the PNG to standard
output; a file name instead saves it in the session's source or its TMPDIR, and `--file` reads a script or DevTools
parameters only from there (a file elsewhere, or missing, is refused with the same sentence). It exits 77 when no
browser is lent to the session, it is not connected, the latest request was not the lender's, or the browser refused
or you declined; 124 when the browser did not answer in time; 2 for a command used wrongly; 1 when the browser's answer
was not what the command expects. While the browser asks you, the AI's command waits up to 2 minutes from then for
your answer, once per command.

## Site permissions

The first time the AI acts on a site, a small window asks you: **Allow this action**, **Always allow this site** or
**Decline**; closing it declines, and so does leaving it unanswered for 110 seconds. A site you always allow is kept
only in this browser, for this editor's address alone: another editor you lend the browser to asks again. Remove it in
the extension's **Always-allowed sites** settings (its **Options**), and it asks again. If the tab moves to another
site while you are being asked, the new site is checked too.

In **Your browser**, under **Sites**, the **Ask me before the AI opens a new site** switch is on to begin with. Switch
it off and the AI uses a new site without asking; your two lists below still decide, and the questions in the next
list still come. A change reaches a lent browser at once.

Some steps ask every time, whatever that switch says and even on a site you always allow, with only **Allow** or
**Decline**:

- typing into a password, one-time code, PIN or payment field, including a payment field the extension cannot see
  into (a frame from another site);
- running any script, reading ones included, while the page has any such field;
- downloading a file from a tab of the group;
- acting on a page that grants another application access to an account, such as a sign-in-with page, an OAuth
  consent page or a device-login page (GitHub's, Microsoft's or Google's).

When you decline, the AI is told it was your answer and should not try another way. A script can always reach a field
in ways the extension doesn't recognise, so these checks back up, not replace, the per-site question.

Under **Sites** you also keep two lists for the AI, one site per line, written as a host such as `example.com` or
`*.example.com` for a domain and all its subdomains (no `https://`, path or port), then **Save**:

- **Only these sites**: when it is not empty, the AI may use only these sites (each still asked first while asking
  is on).
- **Never these sites**: the AI never uses these, whatever else allows them.

The lists and the switch are kept in the editor's private settings on this computer, which no session, AI or Preview
can see. A change reaches a lent browser at once.

## When something goes wrong

- **The dialog shows an editor address and a pairing code** ("The Vibe64 extension didn't answer this page"): the
  extension is not installed in this browser, this isn't Chrome, or the editor is not open at `localhost` or
  `127.0.0.1`. Install it (above), or open the extension's toolbar popup in the browser you want to lend, paste the
  **Editor address** and the **Code**, press **Pair**, and allow the pairing in the window it opens. The code works
  once, until the loan ends. Closed the dialog? Until the extension connects, the banner's **Pair by pasting** (in the
  browser you lent from) shows them again; from another browser, **Stop** and lend again.
- **The extension says only a Vibe64 editor's own page can pair this browser**: the page that asked is not one its list names, or
  the address it was given is not that page's own. Lend from the editor at `localhost`, or paste the address and
  code.
- **The popup says the workspace did not answer within 15 seconds**: the extension connected but the editor never
  confirmed the loan. Lend again from the session.
- **The extension's popup says "Download the Vibe64 browser extension again."**: your copy is older than the editor
  expects, and the editor closed its connection. Download it from **Your browser** and load it again (or update it
  from the Chrome Web Store), then lend again.
- **The banner says "Waiting for the extension"**: the extension has not paired yet; check it is installed and
  enabled, or choose the banner's **Pair by pasting** and paste the code into the extension's popup.
- **The AI says no browser is lent to this session**: lend it from this session's top bar; a loan belongs to one
  session.
- **Your browser says this account can't lend its browser here**: you are not the person this editor lets lend, for
  example on a host's editor that lets only its owner lend.

## What Colleague can do

Colleague can explain lending your browser and point you to these steps. It cannot lend or stop your browser, see
whether or where it is lent, or read or change your site lists: you do each of those yourself.
