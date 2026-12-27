import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { bundleFiles, canonicalJson, validateTopic } from "./content.js";
import { lessonHasSteps } from "./contentSchemas.js";
import { createCourseLock, readPinnedTopic } from "./catalogue.js";
import { createTrainingContentInstaller } from "./contentInstaller.js";
import { createInstalledTrainingCatalogue } from "./installedCatalogue.js";
import { pruneTrainingStorage } from "./trainingPrune.js";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const USAGE = [
  "Usage: vibe64 training <command>",
  "  validate <topic-directory>",
  "  bundle <topic-directory> <new-output-directory>",
  "  install-topic <committed-topic-directory> <system-root>",
  "  installed-courses <system-root>",
  "  enable-course <course.json> <course.lock.json> <system-root> <expected-revision>",
  "  disable-course <courseId> <release> <system-root> <expected-revision>",
  "  remove-course <courseId> <release> <system-root> <expected-revision>",
  "  publish-manifest <course.json> <committed-topic-directory...>",
  "  prune <system-root> [--remove]"
].join("\n");

/** A JSON file, or an error that names the file when it is not valid JSON. */
async function readJsonFile(filename) {
  const text = await readFile(filename, "utf8");
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`${filename} is not valid JSON (${cause.message}). Fix the file and run the command again.`, { cause });
  }
}

async function runTrainingCli(args, { write = text => console.log(text) } = {}) {
  if (["--help", "-h", "help"].includes(args[0])) {
    write(USAGE);
    return 0;
  }
  if (args[0] === "install-topic") {
    const [, directory, systemRoot] = args;
    if (args.length !== 3 || !directory || !systemRoot) {
      throw new Error("Usage: vibe64 training install-topic <committed-topic-directory> <system-root>");
    }
    const sourceRoot = await realpath(directory);
    const { topicId, release, repository, commit, topicHash } = await readPinnedTopic(sourceRoot);
    const pin = { schemaVersion: 1, topicId, release, repository, commit, topicHash };
    const result = await createTrainingContentInstaller({ systemRoot: path.resolve(systemRoot) }).installTopic({ sourceRoot, pin });
    write(JSON.stringify({ ok: true, installed: result.installed, pin: result.pin }, null, 2));
    return 0;
  }
  if (args[0] === "installed-courses") {
    if (args.length !== 2 || !args[1]) throw new Error("Usage: vibe64 training installed-courses <system-root>");
    const catalogue = await createInstalledTrainingCatalogue({ systemRoot: path.resolve(args[1]) }).readCatalogue();
    write(JSON.stringify({ ok: true, ...catalogue }, null, 2));
    return 0;
  }
  if (["enable-course", "disable-course", "remove-course"].includes(args[0])) {
    const [command, first, second, systemRoot, revision] = args;
    if (args.length !== 5 ||
        !first ||
        !second ||
        !systemRoot ||
        !/^(0|[1-9][0-9]*)$/u.test(revision || "") ||
        !Number.isSafeInteger(Number(revision))) {
      throw new Error(command === "enable-course"
        ? "Usage: vibe64 training enable-course <course.json> <course.lock.json> <system-root> <expected-revision>"
        : `Usage: vibe64 training ${command} <courseId> <release> <system-root> <expected-revision>`);
    }
    const catalogue = createInstalledTrainingCatalogue({ systemRoot: path.resolve(systemRoot) });
    const expectedRevision = Number(revision);
    const result = command === "enable-course"
      ? await catalogue.enableCourse({
        course: await readJsonFile(first),
        lock: await readJsonFile(second),
        expectedRevision
      })
      : await catalogue[command === "remove-course" ? "removeCourse" : "disableCourse"]({
        courseId: first,
        release: second,
        expectedRevision
      });
    write(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
  }
  if (args[0] === "prune") {
    const [, systemRoot, flag] = args;
    if (!systemRoot || args.length > 3 || (flag !== undefined && flag !== "--remove")) {
      throw new Error("Usage: vibe64 training prune <system-root> [--remove]");
    }
    const result = await pruneTrainingStorage({ systemRoot: path.resolve(systemRoot), remove: flag === "--remove" });
    write(JSON.stringify({ ok: true, ...result }, null, 2));
    return 0;
  }
  if (args[0] === "publish-manifest") {
    const [, coursePath, ...directories] = args;
    if (!coursePath || !directories.length) {
      throw new Error("Usage: vibe64 training publish-manifest <course.json> <committed-topic-directory...>");
    }
    const input = await realpath(coursePath);
    const filename = path.join(await realpath(path.dirname(path.resolve(coursePath))), "course.lock.json");
    if (filename === input || path.basename(coursePath) === "course.lock.json") {
      throw new Error("Course lock output must not replace its input course descriptor.");
    }
    const course = await readJsonFile(input);
    const topics = [];
    for (const directory of directories) {
      const root = await realpath(directory);
      const relative = path.relative(root, filename);
      if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
        throw new Error("Course lock output must be outside every pinned source topic.");
      }
      await validateTopic(root, { authoring: true });
      topics.push(await readPinnedTopic(root));
    }
    const lock = createCourseLock(course, topics);
    await writeFileAtomic(filename, `${canonicalJson(lock)}\n`, { durable: false });
    write(JSON.stringify({
      ok: true,
      courseId: lock.courseId,
      status: lock.status,
      lockPath: filename,
      topics: lock.topics.length
    }, null, 2));
    return 0;
  }
  const [command, directory, destination] = args;
  if (!["validate", "bundle"].includes(command) ||
      !directory ||
      (command === "bundle" && !destination) ||
      args.length !== (command === "bundle" ? 3 : 2)) {
    throw new Error(USAGE);
  }
  const source = await realpath(directory);
  // The installer bundles installed topics with this same command.
  const result = await validateTopic(source, { authoring: command === "validate" });
  const manifest = {
    schemaVersion: 1,
    topic: result.topic,
    release: result.release,
    topicHash: result.topicHash,
    topicManifest: result.topicManifest,
    lessons: result.bundles.map(({ lesson, hash, status, required, manifest: lessonManifest }) => ({
      code: lesson.code,
      hash,
      status,
      required,
      manifest: lessonManifest
    }))
  };
  if (command === "bundle") {
    const requestedOutput = path.resolve(destination);
    const output = path.join(await realpath(path.dirname(requestedOutput)), path.basename(requestedOutput));
    const relative = path.relative(source, output);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("Bundle output must be outside the source topic.");
    }
    // Exclusive directory creation preserves existing output. The completion manifest is written last.
    await mkdir(output);
    try {
      const files = bundleFiles([result.topicManifest, ...result.bundles.map(bundle => bundle.manifest)]);
      for (const file of files) {
        const bytes = await readFile(path.join(source, file.path));
        if (sha256Hex(bytes) !== file.sha256) throw new Error(`Source changed during bundling: ${file.path}. Validate and retry.`);
        const filename = path.join(output, "files", file.path);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, bytes, { flag: "wx" });
      }
      await writeFile(path.join(output, "bundle.json"), `${canonicalJson(manifest)}\n`, { flag: "wx" });
    } catch (error) {
      await removeTree(output);
      throw error;
    }
  }
  write(JSON.stringify({
    ok: true,
    topicId: result.topic.topicId,
    status: result.topic.status,
    lessons: result.bundles.map(({ lesson, hash, status }) => ({
      code: lesson.code,
      hash,
      status,
      schemaVersion: lesson.schemaVersion,
      ...lesson.stage ? { stage: lesson.stage } : {},
      ...lessonHasSteps(lesson) ? { steps: lesson.steps.length } : {}
    }))
  }, null, 2));
  return 0;
}

export { runTrainingCli };
