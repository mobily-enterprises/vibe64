// Connects targets to the person's publishing keys. Publishing accounts (npm,
// PyPI and GitHub sign-ins) and per-app signing keys live in the age key store;
// Stage 2 receives a value only for one operation, as a private temporary file
// the shared stage code removes. No value is ever returned to a caller here
// except into that stage.
import { execFileCommand } from "@local/vibe64-execution/server/commandSpawner";
import { ANDROID_SIDELOAD_KEYSTORE, ANDROID_SIDELOAD_KEY_PASSWORD } from "@local/vibe64-packaging/server";

import { publishingError } from "./publishingError.js";

/** @typedef {import("@local/vibe64-packaging/server/types").AgeStore} AgeStore */
/** @typedef {import("./types.js").PublishingPackaging} PublishingPackaging */

const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const ACCOUNT_KINDS = Object.freeze(["npm", "pypi", "github"]);
const PROOF_FIELDS = Object.freeze([
  "integrity", "channelVersion", "registry", "url", "release", "repository", "tag", "channel", "immutable", "assets",
  "project", "files", "fileName", "sha256", "size", "certificateSha256", "applicationId", "versionName", "versionCode", "page", "index"
]);

function accountEntryId(accountId) {
  return `account:${accountId}`;
}

function sideloadKeyEntryId(target) {
  return `android-sideload:${target.package}`;
}

function slug(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40);
}

function plainProof(proof) {
  if (!proof || typeof proof !== "object") return null;
  const result = {};
  for (const field of PROOF_FIELDS) {
    if (proof[field] === undefined) continue;
    result[field] = JSON.parse(JSON.stringify(proof[field]));
  }
  return result;
}

/**
 * @param {object} dependencies
 * @param {AgeStore} dependencies.keys
 * @param {PublishingPackaging} dependencies.packaging
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.baseEnvironment PATH, home and locale for the GitHub CLI and a destination's dry-run and upload tools
 * @param {() => Promise<string>} dependencies.tempFolder the caller's private temporary folder, where each credential
 *   file and each tool's throwaway home (a registry token in its configuration) is made, never the process's TMPDIR
 * @param {() => string} [dependencies.now]
 * @param {string} [dependencies.ghCommand]
 */
function createCredentialBroker({
  keys,
  packaging,
  baseEnvironment,
  tempFolder,
  now = () => new Date().toISOString(),
  ghCommand = "gh"
}) {
  async function accounts() {
    const status = await keys.status();
    return status.entries.filter((entry) => entry.kind === "account").map((entry) => ({
      id: entry.id.slice("account:".length),
      kind: entry.accountKind,
      label: entry.label,
      address: entry.address || "",
      source: entry.source || "token",
      createdAt: entry.createdAt
    }));
  }

  /**
   * Add account adds a new account and never overwrites one: a name its kind already has is refused. Replace token
   * (`replace`, the account's id) gives that one account a new token and keeps its kind, name and address, so targets
   * using it keep working.
   */
  async function addAccount({ kind, label, address = "", token, source = "token", replace = "" } = {}) {
    const existing = await accounts();
    const replaced = replace ? existing.find((account) => account.id === replace) : null;
    if (replace && !replaced) throw publishingError("Your publishing keys no longer hold that account.", "vibe64_publishing_account_invalid");
    if (replaced) ({ kind, label, address } = replaced);
    if (!ACCOUNT_KINDS.includes(kind)) throw publishingError("Choose npm, PyPI or GitHub.", "vibe64_publishing_account_kind_invalid");
    let value = typeof token === "string" ? token.trim() : "";
    if (source === "github-cli") {
      if (kind !== "github") throw publishingError("Only a GitHub account can come from the GitHub CLI.", "vibe64_publishing_account_cli_unsupported");
      value = await githubCliToken();
    }
    if (!/^[\x21-\x7e]{8,4096}$/u.test(value)) throw publishingError("Paste the whole token: it is one word of at least 8 characters.", "vibe64_publishing_account_token_invalid");
    const id = replaced ? replaced.id : slug(`${kind}-${label || address || kind}`) || kind;
    if (!ACCOUNT_ID.test(id)) throw publishingError("Give the account a short name.", "vibe64_publishing_account_name_invalid");
    const taken = () => publishingError(
      "You already have an account of this kind with this name. Give the new one another name, or use Replace token on that one.",
      "vibe64_publishing_account_exists"
    );
    if (!replaced && existing.some((account) => account.id === id)) throw taken();
    // A second Add account under the same name that started before this one stored its token is refused by the keys.
    const entry = await keys.put(accountEntryId(id), {
      value,
      kind: "account",
      label: String(label || `${kind} account`).trim().slice(0, 80),
      meta: {
        accountKind: kind,
        address: String(address || "").trim().slice(0, 300),
        source: source === "github-cli" ? "github-cli" : "token"
      },
      replace: Boolean(replaced)
    }).catch((error) => {
      throw error?.code === "vibe64_publishing_key_exists" ? taken() : error;
    });
    value = "";
    return { id, kind, label: entry.label, address: entry.address || "", source: entry.source, createdAt: entry.createdAt };
  }

  async function removeAccount(id) {
    if (!ACCOUNT_ID.test(id || "")) throw publishingError("That is not an account.", "vibe64_publishing_account_invalid");
    await keys.remove(accountEntryId(id));
    return { removed: id };
  }

  /**
   * The token of the person's own `gh` sign-in, copied once into their keys.
   */
  async function githubCliToken() {
    try {
      const { stdout } = await execFileCommand(ghCommand, ["auth", "token"], { timeout: 15_000, env: { ...baseEnvironment, GH_PROMPT_DISABLED: "1" } });
      return stdout.trim();
    } catch (failure) {
      if (failure?.code === "ENOENT" || /\bENOENT\b/u.test(String(failure?.message || ""))) {
        throw publishingError("The GitHub CLI (gh) is not installed on this computer. Install it and run gh auth login, or paste a token.", "vibe64_publishing_github_cli_missing");
      }
      throw publishingError("The GitHub CLI is not signed in on this computer. Run gh auth login, or paste a token.", "vibe64_publishing_github_cli_missing");
    }
  }

  /**
   * obtainCredential for one target: the account's token in the shape its
   * destination expects, or the app's install key.
   */
  function obtainFor(target) {
    return async (spec) => {
      if (spec.id === ANDROID_SIDELOAD_KEYSTORE.id || spec.id === ANDROID_SIDELOAD_KEY_PASSWORD.id) {
        const stored = JSON.parse(keys.read(sideloadKeyEntryId(target)).toString("utf8"));
        return spec.id === ANDROID_SIDELOAD_KEYSTORE.id ? Buffer.from(stored.keystore, "base64") : stored.password;
      }
      if (!target.account) throw publishingError(`Choose a publishing account for ${target.id}.`, "vibe64_publishing_account_missing", { params: { targetId: target.id } });
      const token = keys.read(accountEntryId(target.account)).toString("utf8");
      if (spec.id === "npm-userconfig") return packaging.npmTokenUserconfig({ registry: target.settings?.registry || undefined, token });
      return token;
    };
  }

  async function facts({ targets = [], toolchains = {} } = {}) {
    const result = {};
    const tempRoot = await tempFolder();
    for (const target of targets) {
      const obtainCredential = obtainFor(target);
      Object.assign(result, await packaging.gatherCredentialFacts({ targets: [target], obtainCredential, toolchains, tempRoot }));
    }
    return result;
  }

  async function dryRun({ target, version, artifacts, toolchains = {} }) {
    const destination = packaging.vibe64Destination(target.destination);
    const tempRoot = await tempFolder();
    return packaging.withStageCredentials(
      {
        credentials: destination.credentials,
        obtainCredential: obtainFor(target),
        tempRoot
      },
      (credentials) => destination.dryRun({ target, version, artifacts, credentials, baseEnvironment, toolchains, tempRoot })
    );
  }

  async function publish({ target, version, artifacts, previous = null, toolchains = {} }) {
    return packaging.publishTarget({
      destination: packaging.vibe64Destination(target.destination),
      target,
      version,
      artifacts,
      previous: previous?.status === "proven" ? previous : null,
      obtainCredential: obtainFor(target),
      baseEnvironment,
      toolchains,
      tempRoot: await tempFolder(),
      now
    });
  }

  /**
   * Creates the app's install key straight into the person's keys.
   */
  async function createSideloadKey({
    target,
    appName,
    javaHome
  }) {
    const entryId = sideloadKeyEntryId(target);
    const exists = () => publishingError(`${target.package} already has an install key.`, "vibe64_publishing_key_exists");
    if (keys.has(entryId)) throw exists();
    return packaging.generateSideloadKey({
      javaHome,
      commonName: appName || target.package,
      tempRoot: await tempFolder(),
      sink: async ({ keystore, password, certificateSha256 }) => {
        const value = Buffer.from(JSON.stringify({ keystore: keystore.toString("base64"), password: password.toString("utf8") }), "utf8");
        try {
          // Never over a key a request that started at the same time stored first: that key may already sign the app.
          await keys.put(entryId, {
            value,
            kind: "android-sideload-key",
            label: `Install key for ${appName || target.package}`,
            meta: { certificateSha256, package: target.package },
            replace: false
          }).catch((error) => {
            throw error?.code === "vibe64_publishing_key_exists" ? exists() : error;
          });
        } finally {
          value.fill(0);
        }
      }
    });
  }

  /**
   * What a dry run reports, without local paths or anything credential-like.
   */
  function safeReport(report) {
    const keep = [
      "destination",
      "alreadyPublished",
      "previousVersion",
      "diff",
      "integrity",
      "repository",
      "tag",
      "tagPushed",
      "channel",
      "releaseExists",
      "project",
      "version",
      "index",
      "check"
    ];
    const result = {};
    for (const field of keep) if (report?.[field] !== undefined) result[field] = JSON.parse(JSON.stringify(report[field]));
    if (Array.isArray(report?.files)) {
      result.files = report.files.slice(0, 200).map((file) => ({
        ...(file.path ? { path: String(file.path) } : {}),
        ...(file.name ? { name: file.name } : {}),
        ...(Number.isFinite(file.size) ? { size: file.size } : {}),
        ...(file.sha256 ? { sha256: file.sha256 } : {}),
        ...(file.alreadyAttached !== undefined ? { alreadyAttached: file.alreadyAttached } : {})
      }));
    }
    return result;
  }

  function safeOutcome(outcome = {}) {
    return {
      status: outcome.status,
      version: outcome.version,
      checksum: outcome.checksum,
      alreadyPublished: Boolean(outcome.alreadyPublished),
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      proof: plainProof(outcome.proof),
      // The signed APK's place in the result store, for downloads; never shown.
      ...(outcome.proof?.file || outcome.localFile ? { localFile: outcome.proof?.file || outcome.localFile } : {})
    };
  }

  return Object.freeze({
    accounts,
    addAccount,
    createSideloadKey,
    dryRun,
    facts,
    obtainFor,
    publish,
    removeAccount,
    safeOutcome,
    safeReport
  });
}

export { createCredentialBroker, sideloadKeyEntryId };
