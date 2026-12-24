import { CONTAINERFILE } from "../../image.js";
import { REPOSITORY } from "./base.js";
import { GoogleError } from "./client.js";
import { hashOf } from "./names.js";

// The Google Cloud adapter's releases: each service's upload kept in the build bucket (its source, and the declaration
// its release is made with), and its image built from it by Cloud Build into Artifact Registry, tagged with the
// upload's digest, so one upload is built once whichever step asks; one whose build failed is built again by the next
// Deploy that uploads it, never by the one that saw it fail.

const BUILDING = new Set(["QUEUED", "PENDING", "WORKING"]);

function createGoogleReleases(g) {
  const {
    call, listAll, project, region, buildServiceAccount, P, failed, registry, buildBucket
  } = g;

  // --- Releases: the source kept, the image built by Cloud Build ----------------------------------------------------

  const tagOfUpload = (upload) => `r-${upload.sha256.slice(0, 32)}`;
  const imageOf = (app, tag) => `${region}-docker.pkg.dev/${project}/${REPOSITORY}/${app}:${tag}`;
  const objectOf = (app, tag, extension) => `releases/${app}/${tag}.${extension}`;

  /** The builds tagged with a release's tag, newest first. */
  const buildsOf = (tag) => listAll("cloudbuild", `v1/${P}/locations/${region}/builds`, "builds", { filter: `tags="${tag}"` });

  /** An object put once: one already there (412) is kept. */
  async function putObject(bucket, name, bytes, contentType) {
    try {
      await call("storage", "POST", `upload/storage/v1/b/${bucket}/o`, { query: { uploadType: "media", name, ifGenerationMatch: 0 }, upload: { bytes, contentType } });
    } catch (error) {
      if (!(error instanceof GoogleError && error.status === 412)) throw error;
    }
  }

  /** The tag of the builds an attempt (a Deploy's release of a service, its idempotency key) started. */
  const attemptTagOf = (attempt) => `a-${hashOf(attempt, 16)}`;

  /** Starts the build of a release's image from its kept source, tagged with the attempt that started it. */
  async function startBuild(app, tag, attempt = null) {
    const [bucket] = await Promise.all([buildBucket(), registry()]);
    await call("cloudbuild", "POST", `v1/${P}/locations/${region}/builds`, {
      body: {
        source: { storageSource: { bucket, object: objectOf(app, tag, "tar.gz") } },
        steps: [{ name: "gcr.io/cloud-builders/docker", args: ["build", "--file", CONTAINERFILE, "--tag", imageOf(app, tag), "."] }],
        images: [imageOf(app, tag)],
        tags: ["vibe64", app, tag, ...(attempt ? [attemptTagOf(attempt)] : [])],
        timeout: "3600s",
        options: { logging: "CLOUD_LOGGING_ONLY" },
        ...(buildServiceAccount ? { serviceAccount: `${P}/serviceAccounts/${buildServiceAccount}` } : {})
      }
    });
  }

  /**
   * Keeps a release's source and declaration and starts its build, once: `{ version }`, its tag. A build that ended
   * badly (a failure of the source, or one of Google's: a timeout, an internal error, cancelled) is started again by a
   * later attempt: the engine's upload step, once a Deploy, or a release of a running service, which asks on every try
   * and names its Deploy's attempt (`attempt`), so a build this attempt started and saw fail stops it with its reason.
   * @param {string} app @param {{ bytes: Buffer, sha256: string, declaration: any }} upload @param {{ attempt?: string | null }} [options]
   */
  async function uploadRelease(app, upload, { attempt = null } = {}) {
    const tag = tagOfUpload(upload);
    const [build] = await buildsOf(tag);
    if (build && (build.status === "SUCCESS" || BUILDING.has(build.status) || (attempt && build.tags?.includes(attemptTagOf(attempt))))) return { version: tag };
    const bucket = await buildBucket();
    await putObject(bucket, objectOf(app, tag, "json"), Buffer.from(JSON.stringify(upload.declaration)), "application/json");
    await putObject(bucket, objectOf(app, tag, "tar.gz"), upload.bytes, "application/gzip");
    await startBuild(app, tag, attempt);
    return { version: tag };
  }

  /**
   * A release's image, once built: while its build runs, a retryable refusal (the engine's next step asks again); a
   * build that failed, a refusal with Cloud Build's reason and its log.
   */
  async function builtImage(app, tag) {
    const [build] = await buildsOf(tag);
    if (!build) await startBuild(app, tag);
    if (!build || BUILDING.has(build.status)) throw new GoogleError({ status: 409, code: "build_running", message: `Building ${app}'s image.`, retryable: true });
    if (build.status !== "SUCCESS") {
      throw failed(`The image of ${app} did not build (${build.status}): ${build.statusDetail || "Cloud Build gave no reason."}${build.logUrl ? ` Its log: ${build.logUrl}` : ""}`, "build_failed");
    }
    return imageOf(app, tag);
  }

  /** A release's declaration, kept beside its source. */
  async function declarationOf(app, tag) {
    const bytes = await call("storage", "GET", `storage/v1/b/${await buildBucket()}/o/${encodeURIComponent(objectOf(app, tag, "json"))}`, { query: { alt: "media" }, raw: true });
    return JSON.parse(String(bytes));
  }

  return { uploadRelease, builtImage, declarationOf };
}

export { createGoogleReleases };
