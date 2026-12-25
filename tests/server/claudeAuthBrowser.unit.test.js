import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The script the Claude CLI opens as its browser (bin/claude-auth-browser): it writes the sign-in link to a handoff
// file for the owner to open elsewhere, and only for a link that is Claude's own.

const SCRIPT = fileURLToPath(new URL("../../packages/vibe64-accounts/bin/claude-auth-browser", import.meta.url));
const GOOD = "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A46237%2Fcallback&state=fixture";
const run = promisify(execFile);

async function handoffFolder(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vibe64-claude-auth-browser-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** Runs the script as the CLI does, with only the handoff file in its environment. */
function openLink(link, destination) {
  const env = { PATH: process.env.PATH, ...(destination ? { VIBE64_CLAUDE_AUTH_HANDOFF: destination } : {}) };
  return run(process.execPath, [SCRIPT, link], { env });
}

test("claude-auth-browser hands over a Claude sign-in link with the manual-code callback", async (t) => {
  const folder = await handoffFolder(t);
  for (const link of [GOOD, GOOD.replace("claude.com/cai/", "claude.ai/"), GOOD.replace("claude.com/cai/", "claude.com/")]) {
    const destination = path.join(folder, `handoff-${new URL(link).hostname}${new URL(link).pathname.replaceAll("/", "-")}.json`);
    await openLink(link, destination);
    const { authUrl } = JSON.parse(await readFile(destination, "utf8"));
    const handed = new URL(authUrl);
    assert.equal(handed.origin, new URL(link).origin);
    assert.equal(handed.pathname, new URL(link).pathname);
    assert.equal(handed.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
    assert.equal(handed.searchParams.get("state"), "fixture");
  }
  assert.equal((await readdir(folder)).some((name) => name.endsWith(".tmp")), false, "no temporary file stays behind");
});

test("claude-auth-browser refuses every link that is not Claude's own, writing nothing", async (t) => {
  const folder = await handoffFolder(t);
  const destination = path.join(folder, "handoff.json");
  const refused = [
    ["http", GOOD.replace("https:", "http:")],
    ["a host that only ends with claude.com", GOOD.replace("claude.com", "evilclaude.com")],
    ["a host that starts with claude.com", GOOD.replace("claude.com", "claude.com.evil.test")],
    ["a subdomain", GOOD.replace("claude.com", "login.claude.com")],
    ["a user name", GOOD.replace("https://claude.com", "https://person@claude.com")],
    ["a password", GOOD.replace("https://claude.com", "https://person:secret@claude.com")],
    ["another path", GOOD.replace("/cai/oauth/authorize", "/other")],
    ["a path that only starts right", GOOD.replace("/cai/oauth/authorize", "/oauth/authorize/extra")]
  ];
  for (const [name, link] of refused) {
    await assert.rejects(openLink(link, destination), (error) => {
      assert.notEqual(error.code, 0, name);
      assert.match(error.stderr, /Claude returned an unsupported sign-in link\./u, name);
      return true;
    }, name);
  }
  assert.deepEqual(await readdir(folder), [], "a refused link leaves no handoff file");
});

test("claude-auth-browser names a missing handoff location as such, not as a bad link", async () => {
  await assert.rejects(openLink(GOOD, ""), (error) => {
    assert.notEqual(error.code, 0);
    assert.equal(error.stderr, "VIBE64_CLAUDE_AUTH_HANDOFF is not set: this helper only works when Claude's sign-in is started from Vibe64, which names the file to hand the link over in.\n");
    return true;
  });
});

test("claude-auth-browser refuses an argument that is no link with one line, not a stack trace", async (t) => {
  const folder = await handoffFolder(t);
  await assert.rejects(openLink("not a link", path.join(folder, "handoff.json")), (error) => {
    assert.notEqual(error.code, 0);
    assert.equal(error.stderr, "Claude returned an unsupported sign-in link.\n");
    return true;
  });
  assert.deepEqual(await readdir(folder), [], "a refused link leaves no handoff file");
});

test("claude-auth-browser names a missing handoff setting, a missing link and a link that is not a URL, each on stderr without a stack", async (t) => {
  const folder = await handoffFolder(t);
  const destination = path.join(folder, "handoff.json");
  await assert.rejects(openLink(GOOD, ""), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /VIBE64_CLAUDE_AUTH_HANDOFF is not set/u);
    assert.doesNotMatch(error.stderr, /unsupported sign-in link|\n\s+at /u);
    return true;
  }, "no handoff destination");
  await assert.rejects(run(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, VIBE64_CLAUDE_AUTH_HANDOFF: destination } }), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /usage: claude-auth-browser <sign-in link>/u);
    assert.doesNotMatch(error.stderr, /Invalid URL|\n\s+at /u);
    return true;
  }, "no link");
  await assert.rejects(openLink("not a link", destination), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Claude returned an unsupported sign-in link\./u);
    assert.doesNotMatch(error.stderr, /Invalid URL|\n\s+at /u);
    return true;
  }, "not a URL");
  assert.deepEqual(await readdir(folder), [], "nothing is written");
});
