# Production as a signed release

Some apps can't be deployed by the Production they run: a provider's own
control plane, for example, runs on a machine the provider manages, so its
Production is a new release of an app that machine already runs. One line in
the `## Deployment` section of the project's `genesis/stack.md` says so.
Production is then one **signed release**: built from the saved commit, signed
by whoever holds the release key, on their own computer or device, and handed
to that app. Vibe64 never holds the key.

## The line

The line names the release and the command that builds it:

```markdown
## Deployment

- Signed release `Control plane release`: `sh` `release/signed-release.sh`
```

It can stand alone, as above, or sit beside the steps that publish the app to
staging.

- The name is what people know the release by: 1 to 60 letters, digits, single
  spaces and `. & ' + ( ) _ -`, starting with a letter or digit.
- The command is written as a step's is, each word in backticks. It runs in a
  fresh checkout of the saved commit, and is given `V64_COMMIT` (that commit),
  `V64_RELEASE_DIR` (an empty folder), `V64_RELEASE_KEY` (the fingerprint of
  the release key chosen) and `V64_RELEASE_SETTINGS` (the plain settings the
  release sends: one JSON object of names and text, `{}` for none; see
  [Settings](#settings)). It must leave in that folder the provider's
  `output.tar` and `manifest.json`, the manifest naming that key, as the
  provider's own release tooling writes them (for mobilynet, a prebuilt
  release, whose `release/signed-release.sh` writes the settings into the
  release), each a plain file, not a link to one elsewhere. It never sets those
  four names and serves nothing. On a managed host the checkout, that folder
  and the command's `TMPDIR` are in a folder no session reaches, so nothing a
  session does changes what the owner signs: the command builds from its own
  checkout, not from a session's folders.
- The line belongs to the whole Deployment, above any `### Service` heading,
  and never beside `- Production: managed by`: Production is released one way.

## Who writes it

The line and the release script are part of the project's source. In a
session, ask the coding agent, for example "Production of this app is a signed
release of the app its machine runs: add the Signed release line and its
script". The agent reads the exact rules with `vibe64-helper spec deployment`.
Review the change and **Save** the session as usual.

## Settings

A signed release sends the app's **plain settings** with it, signed with the
same key as the rest of the release. They are the project's **Production
Env**, which the host's Deploy page shows on the signed release's card: the
release's command writes each into the release's own declaration as its value,
so the provider takes it as the release's alone (for mobilynet, no settings
call may change it), and a later release sends them again.

**Secrets are never set in Vibe64.** Each one is set at the provider. For
mobilynet:

- an ordinary secret in the app's settings: `mn app set <machine> <app>
  --secret NAME=…`, or the app's **Settings** in mobilynet's customer area;
- a setting the installation's operator alone sets (mobilynet marks it
  `operatorOnly`, such as a root key): only through `mng control restore
  --env`.

The provider's own marks on each setting decide which is which; Vibe64 keeps
no list of them. Building a release refuses a name the provider marks secret
or keeps for its operator, before anything is built, naming where it is set;
the release built must also declare each name it sends and fix it at exactly
the value given, or it ends failed before anyone is asked to sign it.

## A release, step by step

| Step | What happens |
| --- | --- |
| Build | The person picks the machine's app and one of the project's release keys, and builds. The Production Env's plain settings are checked against the provider's marks on the app's settings, then the command runs at the saved commit; its `manifest.json` and `output.tar` are checked against each other and the key, and its declaration against the settings it sends. |
| Sign | The release waits for its signature. Where the host's provider key may file sign requests, the host asks the key's holder: it shows a match code, the holder picks that code on their own device, the device signs, and the release goes on with no paste. Otherwise, or instead, the person downloads the manifest (named after the app and the commit), signs it with the release key on the computer that holds the key, and pastes the signature: one line of 88 characters ending in `==`. The release keeps waiting through a restart of the editor. |
| Hand over | The manifest, the signature and the output go to the provider as one prebuilt release of that app, and nothing else: no App Service, hosted service or link is made or changed, and no setting but those the release itself fixes. |
| Follow | The app is read until it runs the release. If the release's check fails on the machine, its host switches the app back to the version it ran, and the release ends failed, saying why. |

Building again while a release waits for its signature replaces it. While a
release is being handed over or followed, a new one waits until it ends.

## Approving on your own device

With mobilynet, a host whose key for the project also holds the
`signatures:request` scope files a **sign request** for each release's
manifest, for the release key chosen. The holder of that key runs mobilynet's
signer on the computer that holds it (registered once with `mn signer add`,
then `mn signer run`). The request offers six 2-digit codes there; picking
the one the host shows approves it, and the signer signs the manifest it
downloaded.

- Away from that computer, `mn signer approve` in a terminal on it, over SSH
  too, answers the same prompts: run it as the key's account, or as the one
  `mn signer desktop --pair` paired.
- A request lasts 10 minutes. One refused on the device, approved with the
  wrong code, or not approved in time ends with nothing signed and says why;
  ask again for a new one.
- With no signer of the key registered, or none connected, the request waits
  and the host says so; sign by hand meanwhile.
- Only the signers of the project's own mobilynet organisation see its
  request, never one registered in another organisation, even by the same
  person; with none registered there, the host names that organisation.
- A pasted signature always works, and cancels a request still open.
- A key without `signatures:request` files none: the paste is the way to sign.

## What changes

| Where | What happens |
| --- | --- |
| Deploy to production | Refused, naming the line: such a Production makes no App Services. A host offers the signed release instead. |
| Publish to staging | Unchanged. With steps, the app publishes to staging as before; with the line alone, there is nothing to publish, as with `- Nothing.`. |
| Development and Preview | Unchanged. |

## When something is refused

- "Deployment Signed release names the release and the command that builds it
  …": write the line as `- Signed release \`name\`: \`command\` \`argument\``.
- "Deployment Signed release names the release in 1 to 60 letters…": shorten
  the name, or remove characters such as `<`, `/` or a double space.
- "Deployment Signed release never sets V64_RELEASE_DIR…" (or `V64_COMMIT`,
  `V64_RELEASE_KEY`, `V64_RELEASE_SETTINGS`): remove the setting; the host
  gives it.
- "NAME is a secret of app: set it at mobilynet, in the app's settings (mn app
  set …)": remove it from the Production Env and set it there.
- "NAME is the installation operator's alone at mobilynet: it is set only
  through mng control restore --env": remove it from the Production Env; the
  installation's operator sets it in the restore's env file.
- "NAME isn't a setting app's release declares: remove it from the Production
  Env.": the release built doesn't declare it; remove it, or add the setting
  to the app's declaration first.
- "The release doesn't fix NAME at the value the Production Env gives": the
  release's command must write `V64_RELEASE_SETTINGS` into its declaration (a
  release script from before settings were sent ignores it).
- "A signed release sends at most 100 settings…": a setting's name is a
  letter, then up to 63 letters, digits and `_`.
- "Deployment says both who manages Production elsewhere and that Production is
  a signed release from here…": keep one of the two lines.
- "The manifest names the key …, not the release key you chose": the script
  must write `V64_RELEASE_KEY` into the manifest, or choose that key.
- "output.tar is … bytes with the SHA-256 …; its manifest names …": the script
  wrote the manifest for another output; write it last, from the output it
  leaves.
- "The signature is one line of 88 base64 characters…": paste the whole line
  the signing printed, and nothing else.
- "You refused it on your device", "The code picked on your device wasn't the
  one shown here", "Nobody approved it on your device within its 10 minutes":
  the sign request ended with nothing signed. Ask again, or sign by hand.
- "mobilynet didn't take the sign request: This needs the
  signatures:request scope.": the host's key can't file sign requests. Give it
  a key with that scope too, or sign by hand.
- "The release key's signer is being asked already": a request is still open.
  Approve it on your device, or wait until it ends.
- "mobilynet refused the release: The release isn't signed by any of the
  project's release keys …": sign this release's manifest with the key it
  names, one of the project's release keys.
- "mobilynet refused the release: Its server runs an older host agent, which
  does this once MobilyNet updates it.": the machine's server can't take a
  prebuilt release yet. Nothing changed on the machine. Build again once the
  provider has updated it.
- "Switched back to …: …": the release's check failed on the machine; the app
  runs the version before. Fix the cause, then build again.
- "The release's files are gone from the machine that built it": build again.

## To deploy from Vibe64 again

Remove the line in a session, **Save**, then use **Deploy to production** on
the Deploy page.
