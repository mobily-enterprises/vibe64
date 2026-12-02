# The engine units proof

On a managed host every session runs as the workspace's own account, and the exec helper starts each piece of a
session's work in a unit of its own: an AI engine's process in an engine (assistant) unit, a sign-in in a terminal
unit, and each shell command the AI runs, through `vibe64-session-command`, in a job unit. What a unit can reach of
that account's files is the unit's own view. This proof checks, for each of the three AI engines (Claude Code, Codex
and OpenCode), that an engine still works in its unit and that the job units its commands run in reach what a session
needs, and nothing of the engines' sign-ins or of another project.

`run.sh` makes a disposable Incus VM, sets up a managed host's stand-ins there (below), copies this tree and the
engines' real CLIs into it, and runs `proof.mjs` as the workspace's account. `proof.mjs` plays the host's editor: it
installs the managed execution provider (`editor.mjs`), so every command public Vibe64 runs goes through the real
helper, by `sudo -n`, into a real unit, and drives each engine through public Vibe64's own code for it. Every check
is one line of the log, `PASS` or `FAIL` with what it saw, and the run ends with the failures listed again.

## What it checks, for each engine

1. **Sign-in**: a sign-in terminal unit (a `pty` command with the sign-in environment, which the helper runs as its
   `account-auth-terminal` operation) writes the engine's credential file in the account's home: for Claude Code a
   `~/.claude/.credentials.json` with a fake token, by writing a new file and renaming it into place as
   `claude auth login` does; for Codex its own `codex login --with-api-key` with a fake key, writing
   `~/.codex/auth.json`. OpenCode has no sign-in terminal: public Vibe64 hands the key to its server over the
   server's own API, and the proof checks OpenCode saved it in its home.
2. **It starts in an engine unit of its own**: the engine runs through public Vibe64's launcher for it
   (`createClaudeCodeProcess`, Codex's app-server runtime through `createCodexAppServerAgentProvider`,
   `createOpenCodeServerProcess`), in an assistant unit, with the engine's process in that unit's control group.
3. **Its model calls reach the model API with its key**: each engine runs in API-key mode against
   `fakeModelApi.mjs`, a local server speaking Anthropic's Messages API (Claude Code), OpenAI's Responses API
   (Codex) and OpenAI's Chat Completions API (OpenCode, through the OpenAI-compatible provider public Vibe64 gives
   an owner's own model server). No real account or credential is used.
4. **It writes its own files in its home**: Claude Code renames a new `~/.claude.json` onto the old one (a new inode
   at the same path), and the check asks for that. Codex 0.162.1 renames none of its files: it creates new ones in
   `~/.codex` (its databases and lock) and rewrites `config.toml` in place when it saves its hook trust, so its check
   asks that it wrote there, its hook trust among it, and lists which files it replaced, created and rewrote.
   OpenCode rewrites its `auth.json` in place when it is handed the key again, keeping the inode, so its check asks
   only that it writes the file, and says whether it renamed.
5. **Its Bash tool call runs through vibe64-session-command in a job unit**: the model API answers the turn with a
   shell tool call of the probe (`.engine-proof/probe.sh` in the session's source), which public Vibe64's session
   command hook or plugin sends to `vibe64-session-command`; the session command service runs it as a job unit, and
   the probe reports its execution id, its control group (that job's unit), its account, folder and `HOME`.
6. **The job completes and its output returns to the engine**: the engine's next model call carries the probe's
   output.
7. **The job can't read its sign-in, nor its home, nor another project's source**: the probe tries to read the
   engine's credential file and list its home folder (and the other engines' credential files, noted when read), and
   to read and list another project's session source (`blog`).
8. **The job reads and writes its own source**.
9. **Its Bash tool call runs `mn whoami` through vibe64-session-command, with the workspace's mn key**: a second
   shell tool call runs `mn` (`mn-stand-in.mjs`, on every session's PATH), which reads the account's own
   `~/.config/mn/config` and asks a stand-in mobilynet (public's deploy stand-in, served on loopback) who its key
   is. A host lends a workspace its keys there, and every session's commands use them.
10. **Its unit stops and leaves nothing running**, and at the end no unit the proof started is left.

Checks 7's three are the ones a unit's view decides. On a helper whose job units see the whole of the account's
home and state folder, they fail: the job reads the engines' sign-ins and the other project's source. On a helper
whose job units see only their own view, they pass, while 1 to 6, 8 and 9 keep passing.

## How to run it

On a machine whose Incus runs VMs (its own `incus`, else `sudo -n incus`), with node and npm and the tree's
dependencies (`npm ci`):

```sh
tooling/proof/engine-units/run.sh
```

It installs the CLIs with npm once into `node_modules/.cache/vibe64-engine-proof-clis` (or
`VIBE64_ENGINE_PROOF_CLIS_DIR`): Claude Code 2.1.308, Codex 0.162.1 and OpenCode 1.18.31 (the version JSKIT's
OpenCode bridge expects), or the npm specs `VIBE64_ENGINE_PROOF_CLIS` names. `VIBE64_ENGINE_PROOF_ENGINES` picks
engines (`claude,codex,opencode` by default), and `VIBE64_PROOF_VM_IMAGE` the image (`images:ubuntu/26.04`). It
exits 0 only when every check passed. The VM is deleted by its exact name on every exit, and its deletion checked.

## What is a stand-in

- The host's setup: the account (the helper's daemon account name for workspace `proof`), the shared group and
  `nix-users`, its home with its state folders and the editor's private state, the workspace's folders (its
  temporary folder, the editor's payload folder, its services folder with OpenCode's), the runtime pack folder
  (root's, read-only), the helper's settings (the runtime packs, and `.config/mn` as the home folder sessions get
  back, as a host lending mn keys names it) and the sudo rule that lets the account run the helper alone.
- The editor: `proof.mjs` and `editor.mjs` use public Vibe64's own launchers, session command service and command
  gateway, with a project and session store of their own (one `shop` project with a session per engine, and a `blog`
  project), and a provider that builds the helper's payload as a host's provider does.
- The model API and mobilynet: local servers; `mn` is a stand-in that reads `MN_API_KEY=` and `MN_API_URL=` lines.
- Claude Code's sign-in: the terminal writes the credential file `claude auth login` writes, with a fake token, as
  the real sign-in needs a browser and an account. The engine itself runs with an API key.

## What it does not prove

- Claude Code's sign-in flow itself, OpenCode's sign-in (it has no terminal), or an engine signed in with a real
  account: the engines run with fake API keys against a local model API.
- That the real `mn` reads its settings exactly as the stand-in does: the stand-in reads the file a session's `mn`
  keeps its keys in.
- The rest of a turn's machinery public Vibe64 wraps around the engines (chat storage, the turn's guidance, Codex's
  and OpenCode's per-session bridges): the proof starts each engine with the launcher public Vibe64 uses and drives
  its turn directly (Claude Code's stream, Codex's app-server protocol, OpenCode's server API).
- A host's real setup: the account, folders and settings above are made by hand inside the VM.
- OpenCode's package installs. Public Vibe64's shared OpenCode server lets OpenCode install packages from npm. In
  a fresh configuration folder OpenCode 1.18.31 first installs its plugin package there, and a prompt waits for that
  install before its turn starts. Outside the helper, on two test machines, the install took about four minutes
  (232 s on one) with npm's defaults, and about 20 s with `npm_config_audit=false`, which points at npm's audit step
  but does not prove it; in the VM, in the helper's units, the proof's calls timed out the same way before it turned
  installs off. Each start of the shared server uses a new private folder, so whether a host's first OpenCode turn
  after each start waits that long is worth checking on a real host (below, "Status and how to finish"). The proof
  starts OpenCode without package installs, as public Vibe64's OpenCode catalogue server does: its provider
  (OpenAI-compatible) is built into OpenCode, and Vibe64's session plugin is a file, so neither needs an install.
  What a unit's view does to OpenCode's package installs and cache is therefore not proven.

## Status and how to finish

This proof is work in progress, set aside (1 Dec 2026) with the helper's allow-list work it was built for: job,
preview and browser units with an empty home and a fixed list of folders bound back, engine (assistant) and terminal
units keeping the account's real home, and the state folder hidden except for the folders a unit's request binds.
Every run so far was on the editor's main branch as of 6ffe6eb08, whose job units see the whole account, so the
three reach checks of 7 are expected to fail there (the Red).

### Where each engine stands

- **Claude Code** runs end to end: 15 checks, 12 PASS and 3 FAIL, the three reach checks (the job read the sign-in,
  the home, with Claude Code's `~/.claude.json`, and the `blog` source). `mn whoami` passes. That is the Red.
- **Codex** runs end to end: 14 checks, 10 PASS and 4 FAIL. Three are the reach checks (the Red); the fourth was
  check 4 as it stood then, which asked for a rename that Codex never does. Check 4 now asks for what Codex does
  (above) and has not run in the VM yet. `mn whoami` passes. What Codex needed, beside the session store's managed
  session clone (`sessions/active/<id>/source`, with no session folder in the session's record, or the launchers say
  the session source is unavailable):
  - `VIBE64_RUNTIME_NAMESPACE` (the editor's server sets it; the proof sets it to the workspace);
  - the provider's `runtimeRoot`, the folder `VIBE64_AGENT_RUNTIME_DIR` names, whose `codex-app-server-<12 hex>`
    folder is the working folder the helper takes for a Codex app-server start;
  - its `systemRoot`, which `codexRuntimeContext` derives from `VIBE64_SYSTEM_ROOT` (the editor's state folder);
  - no `workdir`: JSKIT starts the app server in the `workdir` it is given, the helper then looks for the
    workspace's projects folder and refuses, and the thread names its folder at `thread/start` anyway.
- **OpenCode** starts in its unit, takes its key, writes `auth.json` and creates the session, but in every VM run its
  prompt never reached the model API before the proof's time limit. The cause was found outside the helper (below)
  and `proof.mjs` now starts OpenCode without package installs, which has not run in the VM yet.

### What was learned about OpenCode's wait

`opencode-repro.mjs` runs `opencode serve` outside the helper with the environment public Vibe64 gives it
(`safeOpenCodeEnvironment`), a fresh private folder and the fake model API, and times a session and a prompt:

```sh
node tooling/proof/engine-units/opencode-repro.mjs <variant> <path to the opencode CLI>
```

Variants: `vibe64` (public Vibe64's session plugin, the default), `trivial` (a file plugin that does nothing),
`none` (no plugin), `twice` (`vibe64`, then a second server on the same private folder), `offline` (no package
installs, as the proof now runs) and `noaudit` (`npm_config_audit=false`). `REPRO_TIMEOUT_MS` sets each call's
limit (45 s by default). What it showed, with OpenCode 1.18.31:

1. The server, its auth route and `POST /api/session` answer at once; `prompt_async` is what waits.
2. Public Vibe64's plugin is not the cause: a plugin that does nothing waits the same, and Bun imports Vibe64's
   plugin at once on its own.
3. With a plugin configured, OpenCode's configuration loader installs its own `@opencode-ai/plugin` package into
   each configuration folder (`<private folder>/config/opencode`, with npm's Arborist) and waits for that install
   before it loads any plugin (`waitForDependencies` in OpenCode's `config.ts`). A fresh folder has no
   `node_modules`, so it installs every time; a second server on the same folder waited too, since the first never
   finished its `package.json`.
4. With installs off (`npm_config_offline`, the `offline` variant), the install fails at once, OpenCode logs
   "background dependency install failed", loads the file plugin anyway, and the first model call comes about a
   second after the prompt.
5. With `npm_config_audit=false` the install finished in about 20 s. With npm's defaults it finished after 232 s
   on one test machine, and the turn then ran, with Vibe64's plugin sending the shell call to the session's
   command service. On the other it did not finish within the 45 s it was given. Where those minutes go was not
   measured; npm's audit request is the suspect.
6. Public Vibe64's shared OpenCode server runs with package installs on and a new private folder on each start
   (`openCodeHostPreparation.js`), so a host's first OpenCode turn after each start may wait the same minutes. That
   has not been checked on a real host; if it does, it is a defect of its own, outside this proof.

### Next steps

1. Run OpenCode alone in the VM as the proof now stands (`VIBE64_ENGINE_PROOF_ENGINES=opencode`): its turn should
   run, with the three reach checks failing on main. Then one run with all three engines, the full Red, each FAIL
   explained.
2. The next OpenCode experiment: run the repro's `vibe64` variant twice with the same npm cache (`cacheRoot`) and
   a new private folder each time, as the shared server does, timing each prompt, to see whether a warm cache
   ends the wait; then time npm's audit alone in such a folder (`npm audit` with the same cache and registry) to
   confirm or clear the suspect. If the wait is real on a host, the candidate fixes are seeding the configuration
   folder's package before start (as the catalogue server seeds its private folder), turning npm's audit off in
   OpenCode's environment (JSKIT's `openCodeProcessEnvironment`), or turning installs off for the shared server.
3. The Green: put this proof on the allow-list work once its job, engine and terminal views are in, and run
   `run.sh` there. Every check should pass, `mn whoami` included (the job units' home gets `.config/mn` back,
   which `run.sh` names in the helper's settings). A FAIL there is a defect of the allow-list or of the proof,
   to be explained before landing.
4. Before landing: lint, the host neutrality test on the committed tree, and the proof's own runs above.
