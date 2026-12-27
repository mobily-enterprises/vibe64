// The GitHub Releases destination attaches the exact Stage 1 files to the release
// of the tag Vibe64 put on the saved commit, and proves them through the Releases
// API's own sha256 digest of every asset. A published asset is never replaced:
// a different file under the same name is a conflict, never an overwrite.
//
// One credential, a GitHub token with contents access to the repository, is
// delivered as a private file; `gh` receives it only in its environment.
// Target: { tag (default `v<version>`), notes, settings: { repository: "owner/name",
// api, gh: argv prefix } }; channel draft | prerelease | latest (default latest).
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { publishError } from "../../errors.js";
import { artifactFilesChecksum } from "../../artifactFilesChecksum.js";
import { assertPublishedContents } from "../../stages.js";
import {
  artifactFiles,
  commandPrefix,
  httpBytes,
  httpJson,
  httpUrl,
  namedFilesChecksum,
  readCredentialText,
  registryStatusMessage,
  runTool,
  settingsOf,
  toolEnvironment,
  withToolHome
} from "../registryCommon.js";

const CREDENTIAL = Object.freeze({
  id: "github-token",
  label: "GitHub sign-in",
  delivery: "file"
});
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u;
const TAG = /^[0-9A-Za-z][0-9A-Za-z._@/+-]{0,199}$/u;
const CHANNELS = Object.freeze(["draft", "prerelease", "latest"]);

// The release page the API names is shown to the person as a link, so only an http or https address without a user
// name is kept: anything else (a javascript: address a hostile or compromised API answers) becomes null.
function webPage(value) {
  try {
    const url = new URL(String(value ?? ""));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function releaseSettings(target, version) {
  const settings = settingsOf(target);
  if (!REPOSITORY.test(settings.repository || "")) {
    throw publishError("VIBE64_PUBLISH_GITHUB_REPOSITORY_INVALID", "GitHub Releases needs the repository as owner/name.");
  }
  const channel = target?.channel || "latest";
  if (!CHANNELS.includes(channel)) {
    throw publishError("VIBE64_PUBLISH_GITHUB_CHANNEL_UNKNOWN", `GitHub Releases has no channel ${channel}.`);
  }
  const tag = target?.tag || `v${version}`;
  if (!TAG.test(tag) || tag.includes("..")) throw publishError("VIBE64_PUBLISH_GITHUB_TAG_INVALID", `${tag} is not a release tag.`);
  const notes = target?.notes ?? `Release ${tag}.`;
  if (typeof notes !== "string") throw publishError("VIBE64_PUBLISH_GITHUB_NOTES_INVALID", "Release notes must be text.");
  return {
    repository: settings.repository,
    api: httpUrl(settings.api || "https://api.github.com/", "The GitHub API address"),
    gh: commandPrefix(settings.gh, ["gh"], "The gh command"),
    channel,
    tag,
    notes
  };
}

async function credentialToken(credentials) {
  const file = credentials?.files?.[CREDENTIAL.id];
  if (!file) throw publishError("VIBE64_PUBLISH_GITHUB_SIGN_IN_ABSENT", "GitHub Releases needs a GitHub sign-in.");
  return readCredentialText(file, CREDENTIAL.label);
}

function apiHeaders(token) {
  return { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" };
}

/**
 * A published release is read by its tag, one request however many releases came after it. A draft has no public tag
 * yet, so only when none is published are the newest releases listed for the tag: a draft is a release this
 * destination made and has not finished, and the list's newest thousand hold it.
 */
async function findRelease({ api, repository, tag, token, addressPolicy }) {
  const published = await httpJson(new URL(`repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, api).href, {
    accept: "application/vnd.github+json",
    headers: apiHeaders(token),
    addressPolicy
  });
  if (published.ok && published.json?.tag_name === tag) return published.json;
  if (published.status !== 404) {
    throw publishError(
      "VIBE64_PUBLISH_GITHUB_RELEASES_FAILED",
      registryStatusMessage("GitHub", published.status, `listing releases of ${repository}`)
    );
  }
  for (let page = 1; page <= 10; page += 1) {
    const response = await httpJson(new URL(`repos/${repository}/releases?per_page=100&page=${page}`, api).href, {
      accept: "application/vnd.github+json",
      headers: apiHeaders(token),
      addressPolicy
    });
    if (response.status === 404) {
      throw publishError("VIBE64_PUBLISH_GITHUB_REPOSITORY_NOT_VISIBLE", `GitHub has no repository ${repository} this sign-in can see.`);
    }
    if (!response.ok || !Array.isArray(response.json)) {
      throw publishError(
        "VIBE64_PUBLISH_GITHUB_RELEASES_FAILED",
        registryStatusMessage("GitHub", response.status, `listing releases of ${repository}`)
      );
    }
    const found = response.json.find((release) => release.tag_name === tag);
    if (found || response.json.length < 100) return found || null;
  }
  return null;
}

/**
 * GitHub reports `digest: "sha256:..."` for assets; older assets without one are hashed. The answer names the asset's
 * address; the sign-in goes only to the API's own origin.
 */
async function assetDigest(asset, { api, token, addressPolicy }) {
  if (/^sha256:[0-9a-f]{64}$/u.test(asset.digest || "")) return asset.digest;
  const address = new URL(asset.url, api);
  const response = await httpBytes(address.href, {
    accept: "application/octet-stream",
    headers: address.origin === new URL(api).origin ? apiHeaders(token) : {},
    addressPolicy
  });
  if (!response.ok) {
    throw publishError("VIBE64_PUBLISH_GITHUB_ASSET_FAILED", registryStatusMessage("GitHub", response.status, `reading asset ${asset.name}`));
  }
  return `sha256:${createHash("sha256").update(response.bytes).digest("hex")}`;
}

function channelOf(release, latestId) {
  if (release.draft) return "draft";
  if (release.prerelease) return "prerelease";
  return release.id === latestId ? "latest" : "release";
}

async function latestReleaseId({ api, repository, token, addressPolicy }) {
  const response = await httpJson(new URL(`repos/${repository}/releases/latest`, api).href, {
    accept: "application/vnd.github+json",
    headers: apiHeaders(token),
    addressPolicy
  });
  return response.ok ? response.json?.id ?? null : null;
}

async function readBack({ target, version, artifacts, credentials, addressPolicy }) {
  const settings = { ...releaseSettings(target, version), addressPolicy };
  const token = await credentialToken(credentials);
  return publishedState({ settings, token, release: await findRelease({ ...settings, token }), files: artifactFiles(artifacts) });
}

/**
 * What the tag's release says of these files, through GitHub's digests: the read-back's answer.
 */
async function publishedState({ settings, token, release, files }) {
  if (!release) return { published: false };
  const ours = new Map(files.map((file) => [file.name, file.sha256]));
  const assets = [];
  for (const asset of release.assets || []) {
    if (ours.has(asset.name)) assets.push({ name: asset.name, sha256: await assetDigest(asset, { ...settings, token }), size: asset.size });
  }
  const differing = assets.some((asset) => ours.get(asset.name) !== asset.sha256);
  if (!differing && assets.length < files.length) {
    return {
      published: false,
      release: release.id,
      partial: assets.map(({ name }) => name).sort()
    };
  }
  return {
    published: true,
    checksum: namedFilesChecksum(assets),
    proof: {
      repository: settings.repository,
      tag: settings.tag,
      release: release.id,
      url: webPage(release.html_url),
      channel: channelOf(release, release.draft ? null : await latestReleaseId({ ...settings, token })),
      immutable: typeof release.immutable === "boolean" ? release.immutable : null,
      assets: assets.sort((left, right) => left.name.localeCompare(right.name))
    }
  };
}

async function runGh(settings, args, { token, home, baseEnvironment, failureCode, failureMessage }) {
  return runTool({
    argv: [...settings.gh, ...args],
    cwd: home,
    env: toolEnvironment({
      home,
      baseEnvironment,
      extra: {
        GH_TOKEN: token,
        GH_CONFIG_DIR: path.join(home, "gh"),
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_SPINNER_DISABLED: "1"
      }
    }),
    secrets: [token],
    failureCode,
    failureMessage
  });
}

function channelFlags(channel) {
  if (channel === "draft") return ["--draft"];
  if (channel === "prerelease") return ["--prerelease", "--latest=false"];
  return ["--latest"];
}

/**
 * Creates the release on the existing tag with every file, or, resuming, attaches
 * only the files it still lacks (never `--clobber`).
 */
async function upload({ target, version, artifacts, credentials, baseEnvironment, tempRoot, addressPolicy }) {
  const settings = { ...releaseSettings(target, version), addressPolicy };
  const token = await credentialToken(credentials);
  const files = artifactFiles(artifacts);
  const existing = await findRelease({ ...settings, token });
  return withToolHome(async (home) => {
    if (existing) {
      const present = new Set((existing.assets || []).map((asset) => asset.name));
      const pending = files.filter((file) => !present.has(file.name));
      if (pending.length) {
        await runGh(settings, ["release", "upload", settings.tag, ...pending.map((file) => file.path), "--repo", settings.repository], {
          token,
          home,
          baseEnvironment,
          failureCode: "VIBE64_PUBLISH_GITHUB_ATTACH_FAILED",
          failureMessage: `gh did not attach the files to ${settings.tag}.`
        });
      }
      return { release: existing.id, files: pending.map((file) => file.name) };
    }
    const notes = path.join(home, "notes.md");
    await writeFile(notes, `${settings.notes.trim()}\n`, { mode: 0o600 });
    await runGh(settings, [
      "release", "create", settings.tag, ...files.map((file) => file.path),
      "--repo", settings.repository, "--verify-tag", "--title", settings.tag, "--notes-file", notes, ...channelFlags(settings.channel)
    ], {
      token,
      home,
      baseEnvironment,
      failureCode: "VIBE64_PUBLISH_GITHUB_RELEASE_CREATE_FAILED",
      failureMessage: `gh did not create the ${settings.tag} release.`
    });
    return { files: files.map((file) => file.name) };
  }, { tempRoot });
}

/**
 * What would be attached, and whether the tag and release exist already.
 */
async function dryRun({ target, version, artifacts, credentials, addressPolicy }) {
  const settings = { ...releaseSettings(target, version), addressPolicy };
  const token = await credentialToken(credentials);
  const files = artifactFiles(artifacts);
  const [release, tag] = await Promise.all([
    findRelease({ ...settings, token }),
    httpJson(new URL(`repos/${settings.repository}/git/ref/tags/${encodeURIComponent(settings.tag)}`, settings.api).href, {
      accept: "application/vnd.github+json",
      headers: apiHeaders(token),
      addressPolicy
    })
  ]);
  const present = new Map((release?.assets || []).map((asset) => [asset.name, asset]));
  // Assets with these names and other bytes are the conflict the publish would refuse, told now.
  const before = await publishedState({ settings, token, release, files });
  assertPublishedContents({ destination: githubReleasesDestination, target, version, artifacts, result: before });
  return {
    ok: true,
    destination: "github-releases",
    repository: settings.repository,
    tag: settings.tag,
    tagPushed: tag.ok,
    channel: settings.channel,
    releaseExists: Boolean(release),
    files: files.map(({ name, size, sha256 }) => ({ name, size, sha256, alreadyAttached: present.has(name) })),
    alreadyPublished: before.published
  };
}

/**
 * A read-only proof that the sign-in can see the repository and write to it.
 */
async function verifyCredential({ target, credentials, addressPolicy }) {
  const settings = releaseSettings(target, "0.0.0");
  let token;
  try {
    token = await credentialToken(credentials);
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const response = await httpJson(new URL(`repos/${settings.repository}`, settings.api).href, {
    accept: "application/vnd.github+json",
    headers: apiHeaders(token),
    addressPolicy
  });
  if (!response.ok) return { ok: false, message: `GitHub did not show ${settings.repository} to this sign-in (${response.status}).` };
  if (response.json?.permissions && !response.json.permissions.push) {
    return { ok: false, message: `This GitHub sign-in cannot publish releases to ${settings.repository}.` };
  }
  return { ok: true, account: settings.repository, message: `Can publish releases to ${settings.repository}.` };
}

/**
 * GitHub Releases reads a release back with the same sign-in it publishes with.
 */
function readBackCredentials() {
  return [CREDENTIAL];
}

const githubReleasesDestination = Object.freeze({
  id: "github-releases",
  label: "GitHub Releases",
  packers: Object.freeze(["npm", "python-dist", "capacitor"]),
  channels: CHANNELS,
  credentials: Object.freeze([CREDENTIAL]),
  readBackCredentials,
  expectedChecksum: artifactFilesChecksum,
  dryRun,
  upload,
  readBack,
  verifyCredential
});

export { githubReleasesDestination };
