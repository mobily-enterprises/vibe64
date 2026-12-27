// Each service's image at AWS, built at AWS: its upload (image.js imageUpload: the release archive with its
// Containerfile) is kept in the deployment's releases bucket, at releases/<app>/<tag>/release.tar.gz with its
// declaration beside it (<tag>.json), and built by the deployment's CodeBuild project (base.js BUILDSPEC) into the
// deployment's ECR as <images>/<app>:<tag>. The tag is the first 32 hexadecimal digits of the upload's SHA-256, so the
// same upload is built once: an image already in ECR, or a build under way (its id kept at <tag>.build), is not
// started again; one whose build succeeded but whose image is gone from ECR (removed by hand or by pruneImages) is built
// again. Nothing of Vibe64's is in the build: the project's role is the account's, its source the bucket.
//
// While a build runs, the calls that need its image answer a retryable refusal, so the engine's next step asks again.
import { createHash } from "node:crypto";

import { ensureBase, notOurs, unless } from "./base.js";
import { adapterError, keyValueTags } from "./context.js";
import { asList } from "./xml.js";

const TAG_LENGTH = 32;
// How many images each of the deployment's repositories keeps (the person's answer, 27 Dec 2026): the newest ten, and
// every image a service runs or ran last, however old (pruneImages), never an ECR lifecycle rule: it counts by push time
// alone, so Deploys that built an image and never went live would push out the one a service runs. An older image
// removed is built again from its release while the bucket keeps it (builtImage).
const IMAGES_KEPT = 10;
const BUILD_ENDED_BADLY = new Set(["FAILED", "FAULT", "TIMED_OUT", "STOPPED"]);
// CodeBuild's one state of a build that hasn't ended.
const BUILDING = "IN_PROGRESS";

/** The image tag of an upload: its SHA-256's first 32 hexadecimal digits. @param {{ sha256: string }} upload */
const tagOfUpload = (upload) => String(upload.sha256).replace(/^sha256:/u, "").slice(0, TAG_LENGTH);

const sourceOf = (app, tag) => `releases/${app}/${tag}/`;
const objectOf = (app, tag, ending) => `releases/${app}/${tag}${ending}`;

/** The deployment's repository of an app's images, made once: its URI. */
async function repositoryOf(ctx, app) {
  if (ctx.cache.repositories.has(app)) return ctx.cache.repositories.get(app);
  const { client } = ctx;
  const base = await ensureBase(ctx);
  const repositoryName = `${base.repositoryPrefix}/${app}`;
  let repository = asList((await unless(["RepositoryNotFoundException"], () => client.json("ecr", "DescribeRepositories", { repositoryNames: [repositoryName] })))?.repositories)[0];
  if (repository) {
    const { tags } = await client.json("ecr", "ListTagsForResource", { resourceArn: repository.repositoryArn });
    if (!ctx.isOwn(tags)) throw notOurs("The ECR repository", repositoryName);
  } else {
    repository = (await client.json("ecr", "CreateRepository", {
      repositoryName, imageTagMutability: "IMMUTABLE", tags: keyValueTags(ctx.tagsFor("base.images"))
    })).repository;
  }
  ctx.cache.repositories.set(app, repository.repositoryUri);
  return repository.repositoryUri;
}

/** Whether ECR holds an app's image of this tag. */
async function isBuilt(ctx, app, tag) {
  const base = await ensureBase(ctx);
  const answer = await unless(["ImageNotFoundException"], () => ctx.client.json("ecr", "DescribeImages", {
    repositoryName: `${base.repositoryPrefix}/${app}`, imageIds: [{ imageTag: tag }]
  }));
  return asList(answer?.imageDetails).length > 0;
}

/** The build kept for a release, or null: CodeBuild's account of it. */
async function buildOf(ctx, app, tag) {
  const base = await ensureBase(ctx);
  const kept = await unless(["NoSuchKey"], () => ctx.client.s3("GET", base.bucket, objectOf(app, tag, ".build")));
  if (!kept) return null;
  return asList((await ctx.client.json("codebuild", "BatchGetBuilds", { ids: [kept.text.trim()] })).builds)[0] ?? null;
}

/**
 * CodeBuild's idempotency token of a release's build. CodeBuild keeps a token five minutes and answers a repeated one
 * with the build it already started, so a build started again after one that ended carries that build's id in its
 * token: a rebuild after a failure is a new build at once, not the failed one again.
 * @param {string} app @param {string} tag @param {{ id?: string } | null} previous the release's last build, when it had one
 */
const tokenOfBuild = (app, tag, previous) => (
  previous?.id ? `${app}-${tag}-${createHash("sha256").update(String(previous.id)).digest("hex").slice(0, 12)}` : `${app}-${tag}`
);

/** Starts a release's build from its kept source (`previous`: the build it follows, if any), and keeps its id. */
async function startBuild(ctx, app, tag, previous = null) {
  const base = await ensureBase(ctx);
  const uri = await repositoryOf(ctx, app);
  const { build } = await ctx.client.json("codebuild", "StartBuild", {
    projectName: base.project,
    sourceTypeOverride: "S3",
    sourceLocationOverride: `${base.bucket}/${sourceOf(app, tag)}`,
    environmentVariablesOverride: [{ name: "IMAGE_URI", value: `${uri}:${tag}`, type: "PLAINTEXT" }],
    idempotencyToken: tokenOfBuild(app, tag, previous)
  });
  await ctx.client.s3("PUT", base.bucket, objectOf(app, tag, ".build"), { body: build.id, headers: { "content-type": "text/plain" } });
}

/**
 * Keeps a release's upload and declaration and starts its image's build, once: `{ version }`, the image's tag.
 * @param {any} ctx @param {string} app the service's app name (its declaration's) @param {{ bytes: Buffer, sha256: string, declaration: any }} upload
 */
async function uploadRelease(ctx, app, upload) {
  const base = await ensureBase(ctx);
  await repositoryOf(ctx, app);
  const tag = tagOfUpload(upload);
  await ctx.client.s3("PUT", base.bucket, objectOf(app, tag, ".json"), { body: JSON.stringify(upload.declaration), headers: { "content-type": "application/json" } });
  if (await isBuilt(ctx, app, tag)) return { version: tag };
  // Not in ECR (checked above), so only a build under way is waited for; one that ended, well or badly, is built again.
  const previous = await buildOf(ctx, app, tag);
  if (previous?.buildStatus === BUILDING) return { version: tag };
  await ctx.client.s3("PUT", base.bucket, `${sourceOf(app, tag)}release.tar.gz`, { body: upload.bytes, headers: { "content-type": "application/gzip" } });
  await startBuild(ctx, app, tag, previous);
  return { version: tag };
}

/**
 * A release's image URI once built. While its build runs, a retryable refusal; a build that failed, a refusal with
 * CodeBuild's reason and where its log is.
 */
async function builtImage(ctx, app, tag) {
  const uri = await repositoryOf(ctx, app);
  if (await isBuilt(ctx, app, tag)) return `${uri}:${tag}`;
  const build = await buildOf(ctx, app, tag);
  // None, or one that succeeded though its image is gone from ECR since: built again from the release kept.
  if (!build || build.buildStatus === "SUCCEEDED") {
    const base = await ensureBase(ctx);
    const kept = await unless(["NoSuchKey", "NotFound"], () => ctx.client.s3("HEAD", base.bucket, `${sourceOf(app, tag)}release.tar.gz`));
    if (!kept) throw adapterError("aws_release_missing", `${app}'s release ${tag} isn't kept at AWS any more: deploy again.`);
    await startBuild(ctx, app, tag, build);
    throw adapterError("aws_image_building", `Building ${app}'s image.`, true);
  }
  if (!BUILD_ENDED_BADLY.has(build.buildStatus)) {
    throw adapterError("aws_image_building", `Building ${app}'s image${build.currentPhase ? ` (${build.currentPhase.toLowerCase()})` : ""}.`, true);
  }
  const failed = asList(build.phases).find((phase) => BUILD_ENDED_BADLY.has(phase.phaseStatus));
  const why = asList(failed?.contexts).map((one) => one.message).filter(Boolean).join(" ") || `CodeBuild says ${build.buildStatus}.`;
  const base = await ensureBase(ctx);
  throw adapterError("aws_image_failed", `${app}'s image did not build${failed ? ` (${failed.phaseType})` : ""}: ${why} Its log is in CloudWatch Logs, ${base.logGroup}.`);
}

/** A release's declaration, kept beside its upload. */
async function declarationOf(ctx, app, tag) {
  const base = await ensureBase(ctx);
  const kept = await unless(["NoSuchKey"], () => ctx.client.s3("GET", base.bucket, objectOf(app, tag, ".json")));
  if (!kept) throw adapterError("aws_release_missing", `${app}'s release ${tag} isn't kept at AWS any more: deploy again.`);
  return JSON.parse(kept.text);
}

/**
 * Once a Deploy is live (services.js pruneSuperseded): each of the deployment's image repositories keeps its newest
 * IMAGES_KEPT images and every image `inUse` names (the images of the revisions and versions its services keep); the
 * others are deleted. Its cost follows the images the Deploys since the last one added.
 * @param {any} ctx @param {Set<string>} inUse image URIs, `<repository URI>:<tag>`
 */
async function pruneImages(ctx, inUse) {
  const base = await ensureBase(ctx);
  const repositories = [];
  let token;
  do {
    const page = await ctx.client.json("ecr", "DescribeRepositories", { maxResults: 1000, ...(token ? { nextToken: token } : {}) });
    repositories.push(...asList(page.repositories).filter((one) => String(one.repositoryName).startsWith(`${base.repositoryPrefix}/`)));
    token = page.nextToken || undefined;
  } while (token);
  for (const repository of repositories) {
    const { tags } = await ctx.client.json("ecr", "ListTagsForResource", { resourceArn: repository.repositoryArn });
    if (!ctx.isOwn(tags)) continue;
    const images = [];
    do {
      const page = await ctx.client.json("ecr", "DescribeImages", { repositoryName: repository.repositoryName, maxResults: 1000, ...(token ? { nextToken: token } : {}) });
      images.push(...asList(page.imageDetails));
      token = page.nextToken || undefined;
    } while (token);
    const gone = images.sort((left, right) => Number(right.imagePushedAt) - Number(left.imagePushedAt)).slice(IMAGES_KEPT)
      .map((image) => asList(image.imageTags))
      .filter((imageTags) => !imageTags.some((tag) => inUse.has(`${repository.repositoryUri}:${tag}`)))
      .flatMap((imageTags) => imageTags.map((imageTag) => ({ imageTag })));
    // ECR deletes at most 100 images a call.
    for (let index = 0; index < gone.length; index += 100) {
      await ctx.client.json("ecr", "BatchDeleteImage", { repositoryName: repository.repositoryName, imageIds: gone.slice(index, index + 100) });
    }
  }
}

export { IMAGES_KEPT, builtImage, declarationOf, pruneImages, tagOfUpload, uploadRelease };
