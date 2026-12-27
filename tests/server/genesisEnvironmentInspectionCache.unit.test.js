import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GENESIS_CONTRACTS } from "genesis-compiler";

import { inspectGenesisEnvironment } from "../../packages/vibe64-genesis/src/server/index.js";

// Every command a session starts reads its project's Stack environment: Genesis reads it once while the Stack's
// files are unchanged, and again as soon as one changes.

const stack = (component) => `# Stack\n\n## Stack packages\n- \`genesis-stack\`\n\n## Components\n- \`${component}\`\n`;
const customization = (title) => `# Stack customization: ${title}\n\n## Add\n\n### Guidance\n\nUse uv for every Python command.\n`;

async function genesisProject(t) {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "v64-genesis-environment-cache-"));
  t.after(() => rm(projectRoot, { force: true, recursive: true }));
  await mkdir(path.join(projectRoot, "genesis"));
  await writeFile(path.join(projectRoot, "genesis/stack.md"), stack("nodejs"));
  return { projectRoot, options: { projectRoot, environment: {}, rootMode: "directory" } };
}

// The test seam's stand-in for Genesis: a fresh answer object at each inspection it runs, and a count of them.
function countingInspector() {
  const inspector = async () => {
    inspector.runs += 1;
    return { contract: GENESIS_CONTRACTS.environment, run: inspector.runs };
  };
  inspector.runs = 0;
  return inspector;
}

// Holds every read of `file` until `gate` settles, through node:fs/promises's own readFile, which the inspection
// imports; the returned function puts the real readFile back.
function holdReadFile(file, gate) {
  const fsPromises = createRequire(import.meta.url)("node:fs/promises");
  const realReadFile = fsPromises.readFile;
  fsPromises.readFile = (target, ...rest) => (String(target) === file
    ? gate.then(() => realReadFile(target, ...rest))
    : realReadFile(target, ...rest));
  syncBuiltinESMExports();
  return () => {
    fsPromises.readFile = realReadFile;
    syncBuiltinESMExports();
  };
}

// Counts the stats the inspection makes below `root`, through node:fs/promises's own stat, which it imports; `settled`
// resolves, a turn after the last one issued so far has settled, once every one has, so whatever followed them in the
// same call has run. The returned `restore` puts the real stat back.
function watchStats(root) {
  const fsPromises = createRequire(import.meta.url)("node:fs/promises");
  const realStat = fsPromises.stat;
  const settled = Promise.withResolvers();
  let issued = 0;
  let done = 0;
  fsPromises.stat = (target, ...rest) => {
    if (!String(target).startsWith(`${root}${path.sep}`)) return realStat(target, ...rest);
    issued += 1;
    return realStat(target, ...rest).finally(() => {
      done += 1;
      if (done === issued) setImmediate(settled.resolve);
    });
  };
  syncBuiltinESMExports();
  return {
    settled: settled.promise,
    restore() {
      fsPromises.stat = realStat;
      syncBuiltinESMExports();
    }
  };
}

test("an unchanged project's environment is inspected once and its answer reused, frozen", async (t) => {
  const { options } = await genesisProject(t);
  const first = await inspectGenesisEnvironment(options);
  const [again, together] = await Promise.all([inspectGenesisEnvironment(options), inspectGenesisEnvironment(options)]);

  assert.deepEqual(first.components, ["nodejs"]);
  assert.equal(again, first);
  assert.equal(together, first);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.components));
  // Another Env is another inspection: its inputs decide the answer's status.
  assert.notEqual(await inspectGenesisEnvironment({ ...options, environment: { APP_MODE: "demo" } }), first);
});

test("two calls on a fresh project share one inspection", async (t) => {
  const { options } = await genesisProject(t);
  const inspector = countingInspector();
  const [one, other] = await Promise.all([
    inspectGenesisEnvironment(options, { inspector }),
    inspectGenesisEnvironment(options, { inspector })
  ]);

  assert.equal(inspector.runs, 1);
  assert.equal(one, other);
});

test("a rewritten genesis/stack.md is read again at the next inspection", async (t) => {
  const { projectRoot, options } = await genesisProject(t);
  assert.deepEqual((await inspectGenesisEnvironment(options)).components, ["nodejs"]);

  // "python" is as long as "nodejs", so the rewrite keeps the file's size and inode: only its nanosecond mtime and
  // ctime tell it apart, which holds on the filesystems Vibe64 runs on (ext4, xfs, tmpfs), not on a coarse-tick one.
  await writeFile(path.join(projectRoot, "genesis/stack.md"), stack("python"));
  assert.deepEqual((await inspectGenesisEnvironment(options)).components, ["python"]);
});

test("a Stack customization added in genesis/stack/ is read at the next inspection", async (t) => {
  const { projectRoot, options } = await genesisProject(t);
  await writeFile(path.join(projectRoot, "genesis/stack.md"), stack("python"));
  const before = await inspectGenesisEnvironment(options);

  await mkdir(path.join(projectRoot, "genesis/stack"));
  await writeFile(path.join(projectRoot, "genesis/stack/python.md"), customization("python"));
  const customized = await inspectGenesisEnvironment(options);
  assert.notEqual(customized, before);
  assert.deepEqual(customized.components, ["python"]);

  // Genesis reads the customization itself: one titled for another component is refused, not answered from before.
  await writeFile(path.join(projectRoot, "genesis/stack/python.md"), customization("nodejs"));
  await assert.rejects(inspectGenesisEnvironment(options), { code: "STACK_PIECE_INVALID" });

  // The refusal is not kept: once the file is fixed, the next call inspects it again.
  await writeFile(path.join(projectRoot, "genesis/stack/python.md"), customization("python"));
  assert.deepEqual((await inspectGenesisEnvironment(options)).components, ["python"]);
});

test("a reinstall that rewrites node_modules/.package-lock.json is read at the next inspection", async (t) => {
  const { projectRoot, options } = await genesisProject(t);
  const inspector = countingInspector();
  await mkdir(path.join(projectRoot, "node_modules"));
  await writeFile(path.join(projectRoot, "node_modules/.package-lock.json"), '{"packages":{}}\n');
  const before = await inspectGenesisEnvironment(options, { inspector });
  assert.equal(await inspectGenesisEnvironment(options, { inspector }), before);

  await writeFile(path.join(projectRoot, "node_modules/.package-lock.json"), '{"packages":{"node_modules/genesis-stack":{}}}\n');
  assert.notEqual(await inspectGenesisEnvironment(options, { inspector }), before);
  assert.equal(inspector.runs, 2);
});

test("Genesis's own source is inspected afresh every time", async (t) => {
  for (const name of ["genesis-compiler", "genesis-stack"]) {
    const { projectRoot, options } = await genesisProject(t);
    await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name }));
    const inspector = countingInspector();
    const first = await inspectGenesisEnvironment(options, { inspector });
    assert.notEqual(await inspectGenesisEnvironment(options, { inspector }), first, name);
    assert.equal(inspector.runs, 2, name);
  }
});

test("only the most recently used projects are kept", async (t) => {
  const projects = await Promise.all(Array.from({ length: 40 }, () => genesisProject(t)));
  const inspector = countingInspector();
  const answers = [];
  for (const { options } of projects) answers.push(await inspectGenesisEnvironment(options, { inspector }));
  const again = (index) => inspectGenesisEnvironment(projects[index].options, { inspector });

  assert.equal(await again(39), answers[39]);
  // 40 projects overflow the 32 kept: the first ones were dropped and are inspected again.
  assert.notEqual(await again(0), answers[0]);
  // Using a project keeps it: 9 (kept, and now the newest) outlives 10, which the inspection of 1 drops.
  assert.equal(await again(9), answers[9]);
  assert.notEqual(await again(1), answers[1]);
  assert.equal(await again(9), answers[9]);
  assert.notEqual(await again(10), answers[10]);
});

test("an inspection past its deadline is not joined by the next call", async (t) => {
  const { options } = await genesisProject(t);
  let answer;
  const hung = () => new Promise((resolve) => { answer = resolve; });
  t.after(() => answer?.({ contract: GENESIS_CONTRACTS.environment }));

  await assert.rejects(inspectGenesisEnvironment(options, { inspector: hung, timeoutMs: 20 }), { code: "vibe64_genesis_timeout" });
  const inspected = await inspectGenesisEnvironment(options, { timeoutMs: 5_000 });
  assert.deepEqual(inspected.components, ["nodejs"]);
});

test("a call past its deadline before its inspection began leaves nothing for the next call to join", async (t) => {
  const { projectRoot, options } = await genesisProject(t);
  // The abandoned call's options carry a mark that neither the cache's key nor Genesis reads, which reaches the
  // stand-in: an inspection that call began hangs, and any other is answered at once.
  const ABANDONED = Symbol("abandoned call");
  let answerHung;
  const inspector = async (inspection) => {
    if (!inspection[ABANDONED]) return { contract: GENESIS_CONTRACTS.environment, components: ["answered"] };
    return new Promise((resolve) => { answerHung = resolve; });
  };
  t.after(() => answerHung?.({ contract: GENESIS_CONTRACTS.environment }));

  // The own-source step (reading package.json) outlasts the call's deadline.
  const ownSourceRead = Promise.withResolvers();
  const restoreReadFile = holdReadFile(path.join(projectRoot, "package.json"), ownSourceRead.promise);
  t.after(restoreReadFile);
  await assert.rejects(inspectGenesisEnvironment({ ...options, [ABANDONED]: true }, { inspector, timeoutMs: 20 }), { code: "vibe64_genesis_timeout" });
  restoreReadFile();
  // The abandoned call goes on past its step and reads the Stack's files' signatures; once they have all settled, it
  // has decided, at once, whether to begin an inspection the next call could join.
  const stats = watchStats(projectRoot);
  t.after(stats.restore);
  ownSourceRead.resolve();
  await stats.settled;
  stats.restore();

  const next = await inspectGenesisEnvironment(options, { inspector, timeoutMs: 2_000 });
  assert.deepEqual(next.components, ["answered"]);
  assert.deepEqual((await inspectGenesisEnvironment(options, { timeoutMs: 5_000 })).components, ["nodejs"]);
});

test("a stand-in's answer is never returned to a real call, nor Genesis's to a stand-in", async (t) => {
  const { options } = await genesisProject(t);
  const standIn = async () => ({ contract: GENESIS_CONTRACTS.environment, components: ["stand-in"] });
  assert.deepEqual((await inspectGenesisEnvironment(options, { inspector: standIn })).components, ["stand-in"]);

  const real = await inspectGenesisEnvironment(options);
  assert.deepEqual(real.components, ["nodejs"]);
  const inspector = countingInspector();
  assert.notEqual(await inspectGenesisEnvironment(options, { inspector }), real);
  assert.equal(inspector.runs, 1);
});

test("a genesis/stack.md that links to another file is refused, every time, and never answered from the cache", async (t) => {
  // Genesis 1.11.2 reads genesis/stack.md only as a regular file (FILE_NOT_REGULAR); before, it followed the link, and
  // this test proved the cache read it again when the link's target changed. The cache must still never answer a
  // linked Stack from an earlier read: each inspection asks Genesis, which refuses it.
  const { projectRoot, options } = await genesisProject(t);
  await writeFile(path.join(projectRoot, "stack-source.md"), stack("nodejs"));
  await rm(path.join(projectRoot, "genesis/stack.md"));
  await symlink("../stack-source.md", path.join(projectRoot, "genesis/stack.md"));
  await assert.rejects(inspectGenesisEnvironment(options), { code: "FILE_NOT_REGULAR" });

  await writeFile(path.join(projectRoot, "stack-source.md"), stack("python"));
  await assert.rejects(inspectGenesisEnvironment(options), { code: "FILE_NOT_REGULAR" });
});
