import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  GENESIS_CALL_WEB_PATH,
  GENESIS_MACHINE_CITY_PATH,
  GENESIS_PROGRAM_CITY_PATH
} from "../../packages/vibe64-genesis/src/server/index.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { INPUT_LIMIT_BYTES } from "../../packages/vibe64-execution/src/host/helperPayload.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import {
  readGenesisCallWeb,
  readGenesisCity
} from "../../packages/vibe64-system-graph/src/server/genesisCities.js";
import {
  __testables,
  createService
} from "../../packages/vibe64-system-graph/src/server/service.js";

const { ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES } = __testables;

function machineCityFixture() {
  return {
    schema: "genesis.machine-city.v1",
    schemaVersion: 1,
    status: "current",
    codeHash: "machine-code-hash",
    stackComponents: ["nodejs"],
    indexers: ["javascript"],
    diagnostics: [],
    districts: [{
      id: "directory:.",
      path: "",
      title: "Project",
      parentId: null
    }],
    buildings: [{
      id: "file:src/catalog.js",
      path: "src/catalog.js",
      title: "catalog.js",
      districtId: "directory:.",
      language: "javascript",
      role: "source",
      mode: 0o100644,
      bytes: 42,
      lines: 2,
      hash: "catalog-hash",
      extractors: ["javascript"],
      functionIds: ["function:src/catalog.js:listBooks:function:1:1"],
      publicFunctionCount: 1,
      internalFunctionCount: 0
    }],
    functions: [{
      id: "function:src/catalog.js:listBooks:function:1:1",
      name: "listBooks",
      qualifiedName: "listBooks",
      kind: "function",
      visibility: "public",
      container: null,
      path: "src/catalog.js",
      fileId: "file:src/catalog.js",
      line: 1,
      column: 1,
      parameters: [],
      async: false,
      generator: false,
      static: false,
      role: "source",
      language: "javascript",
      extractor: "javascript"
    }]
  };
}

function programCityFixture() {
  return {
    schema: "genesis.program-city.v1",
    schemaVersion: 1,
    status: "current",
    programHash: "program-hash",
    diagnostics: [],
    districts: [{
      id: "subsystem:catalog",
      path: "catalog",
      title: "catalog",
      parentId: null
    }],
    buildings: [{
      id: "operation:catalog/list-books",
      name: "list-books",
      title: "List books",
      description: "Lists the catalogue.",
      publicContract: "Returns the current books.",
      implementationMap: "- `listBooks()` returns the records.",
      path: "genesis/program/catalog/list-books.md",
      subsystem: "catalog",
      districtId: "subsystem:catalog",
      sources: ["src/catalog.js"],
      mainSource: "src/catalog.js",
      sourceFileIds: ["file:src/catalog.js"]
    }],
    links: [{
      kind: "implemented-by",
      fromId: "operation:catalog/list-books",
      toId: "file:src/catalog.js"
    }]
  };
}

function projectServiceFor(root, { sessionRoot } = {}) {
  return {
    async createRuntime() {
      return {
        async getSession(sessionId) {
          return {
            metadata: {
              source_kind: "session_clone",
              source_path: root,
              source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
            },
            sessionId,
            ...(sessionRoot ? { sessionRoot } : {})
          };
        },
        getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
        // The session store admits the refresh's agent write at once.
        store: {
          async runSessionExclusive(_sessionId, _lock, operation) {
            return { acquired: true, value: await operation() };
          }
        }
      };
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); }
  };
}

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeCities(root, {
  machine = machineCityFixture(),
  program = programCityFixture()
} = {}) {
  await Promise.all([
    writeJson(path.join(root, GENESIS_MACHINE_CITY_PATH), machine),
    writeJson(path.join(root, GENESIS_PROGRAM_CITY_PATH), program)
  ]);
}

async function withTempRoot(operation) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-city-"));
  const root = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  try {
    await mkdir(root, { recursive: true });
    await operation(root);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

// A session can write its own source, where the Cities and the call web live,
// so it can put a link in a City's place, or in the place of the folder that
// holds the call web, naming another project's (or the editor's own) file.
// The editor shows what it reads there to whoever opens Architecture.
test('a City or a call web that is a link out of the source is not read, not even another project\'s', async () => {
  await withTempRoot(async root => {
    const other = path.join(path.dirname(root), 'other-project');
    const otherCity = path.join(other, GENESIS_MACHINE_CITY_PATH);
    await writeJson(otherCity, { ...machineCityFixture(), codeHash: 'other-project' });
    await mkdir(path.dirname(path.join(root, GENESIS_MACHINE_CITY_PATH)), { recursive: true });
    await symlink(otherCity, path.join(root, GENESIS_MACHINE_CITY_PATH));
    await assert.rejects(readGenesisCity(root, 'machine').then(read => assert.fail(`read ${read.city?.codeHash}`)), { code: 'vibe64_path_outside_root' });

    const callWeb = JSON.stringify({ secret: 'SECRET other project call web' });
    await mkdir(path.join(other, path.dirname(GENESIS_CALL_WEB_PATH)), { recursive: true });
    await writeFile(path.join(other, GENESIS_CALL_WEB_PATH), callWeb);
    await rm(path.join(root, path.dirname(GENESIS_CALL_WEB_PATH)), { recursive: true, force: true });
    await symlink(path.join(other, path.dirname(GENESIS_CALL_WEB_PATH)), path.join(root, path.dirname(GENESIS_CALL_WEB_PATH)));
    const architecture = {
      callWeb: { path: GENESIS_CALL_WEB_PATH, identity: `sha256:${createHash('sha256').update(callWeb).digest('hex')}` },
      files: []
    };
    const read = readGenesisCallWeb(root, architecture, { validate: document => document });
    // The call web is never read through a link, not even one that stays inside: it is not the regular file a scan wrote.
    await assert.rejects(read.then(document => assert.fail(`read ${JSON.stringify(document)}`)), { code: 'vibe64_invalid_genesis_call_web_file' });
  });
});

test('a City reached through a link that stays in the source still reads', async () => {
  await withTempRoot(async root => {
    const kept = path.join(root, 'kept', 'machine.json');
    await writeJson(kept, machineCityFixture());
    await mkdir(path.dirname(path.join(root, GENESIS_MACHINE_CITY_PATH)), { recursive: true });
    await symlink(kept, path.join(root, GENESIS_MACHINE_CITY_PATH));
    assert.equal((await readGenesisCity(root, 'machine')).city.codeHash, 'machine-code-hash');
  });
});

test('validated City reads share an unchanged snapshot and invalidate replacements, failures and deletion', async () => {
  await withTempRoot(async root => {
    await writeCities(root);
    const [first, concurrent] = await Promise.all([readGenesisCity(root, 'machine'), readGenesisCity(root, 'machine')]);
    assert.equal(first, concurrent, 'concurrent status and view reads share validation');
    assert.equal(await readGenesisCity(root, 'machine'), first);
    const cityPath = path.join(root, GENESIS_MACHINE_CITY_PATH);
    await writeJson(cityPath, { ...machineCityFixture(), codeHash: 'changed-code-hash' });
    const changed = await readGenesisCity(root, 'machine');
    assert.notEqual(changed, first);
    assert.equal(changed.city.codeHash, 'changed-code-hash');
    assert.equal(first.city.codeHash, 'machine-code-hash', 'an already loaded view retains its own snapshot');
    await writeFile(cityPath, '{invalid', 'utf8');
    await assert.rejects(readGenesisCity(root, 'machine'), /invalid JSON/);
    await assert.rejects(readGenesisCity(root, 'machine'), /invalid JSON/);
    await writeJson(cityPath, machineCityFixture());
    assert.equal((await readGenesisCity(root, 'machine')).city.codeHash, 'machine-code-hash');
    const otherRoot = path.join(root, 'other-project');
    await writeJson(path.join(otherRoot, GENESIS_MACHINE_CITY_PATH), { ...machineCityFixture(), codeHash: 'other-project' });
    assert.equal((await readGenesisCity(otherRoot, 'machine')).city.codeHash, 'other-project');
    assert.equal((await readGenesisCity(root, 'machine')).city.codeHash, 'machine-code-hash');
    await rm(cityPath);
    assert.equal((await readGenesisCity(root, 'machine')).exists, false);
  });
});

// One session's status reads both its Cities; a second session open on Architecture reads its own two. A Machine City
// is tens of MiB of JSON to read, parse and validate again, and the call web cache already keeps two sessions.
test('two sessions reading their Cities in turn reuse each loaded City', async () => {
  await withTempRoot(async root => {
    async function reloadsInSecondRound(roots) {
      const round = () => Promise.all(roots.flatMap(source => [readGenesisCity(source, 'machine'), readGenesisCity(source, 'program')]));
      for (const source of roots) await writeCities(source);
      const first = await round();
      const second = await round();
      return second.filter((record, position) => record !== first[position]).length;
    }
    const other = path.join(root, '..', '..', 'session-2', 'source');
    const one = await reloadsInSecondRound([root]);
    const two = await reloadsInSecondRound([root, other]);
    assert.equal(two, one, `Cities read again in the second round: ${one} with one session, ${two} with two`);
  });
});

test('loaded Cities are released after two idle minutes and when a scan starts', async (t) => {
  await withTempRoot(async root => {
    await writeCities(root);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const first = await readGenesisCity(root, 'machine');
    t.mock.timers.tick(119 * 1000);
    assert.equal(await readGenesisCity(root, 'machine'), first, 'each read renews the loaded City');
    t.mock.timers.tick(119 * 1000);
    assert.equal(await readGenesisCity(root, 'machine'), first);
    t.mock.timers.tick(120 * 1000);
    const reloaded = await readGenesisCity(root, 'machine');
    assert.notEqual(reloaded, first, 'two idle minutes release the parsed City');
    assert.deepEqual(reloaded.city, first.city);

    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: 'unconfigured', inspectors: [] }),
      refresher: async () => {
        // The unchanged file is read again: the scan dropped the loaded copy.
        assert.notEqual(await readGenesisCity(root, 'machine'), reloaded);
        return { changedFiles: [], diagnostics: [], machine: machineCityFixture(), program: programCityFixture(), status: 'ready', summary: '' };
      }
    });
    assert.equal((await service.refresh({ sessionId: 'session-1' })).ok, true);
  });
});

test("Genesis City status reports both missing documents without scanning source", async () => {
  await withTempRoot(async (root) => {
    await writeFile(path.join(root, "broken-source.js"), "this is deliberately not valid JavaScript {\n", "utf8");
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root),
      refresher: async () => {
        throw new Error("refresh should not run while reading status");
      }
    });

    const status = await service.readStatus({ sessionId: "session-1" });

    assert.equal(status.ok, true);
    assert.equal(status.status, "missing");
    assert.deepEqual(status.cities, {
      machine: {
        available: false,
        error: null,
        path: GENESIS_MACHINE_CITY_PATH,
        state: "missing"
      },
      program: {
        available: false,
        error: null,
        path: GENESIS_PROGRAM_CITY_PATH,
        state: "missing"
      }
    });
    const missing = await service.readArchitecture({ sessionId: "session-1" });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "vibe64_genesis_city_missing");
  });
});

test("Genesis City status reports both ready documents and the service exposes no raw City reads", async () => {
  await withTempRoot(async (root) => {
    await writeCities(root, { machine: machineCityFixture(), program: programCityFixture() });
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root)
    });

    const status = await service.readStatus({ sessionId: "session-1" });
    assert.equal(status.status, "ready");
    assert.equal(status.cities.machine.status, "current");
    assert.equal(status.cities.program.status, "current");
    for (const retired of ["readSubsystems", "readMachineCity", "readProgramCity"]) assert.equal(service[retired], undefined);
    assert.deepEqual(await service.readArchitecture({ sessionId: "session-1" }), { ok: true, architecture: null });
  });
});

test("Genesis City schema validation rejects corrupt documents and broken references", async () => {
  await withTempRoot(async (root) => {
    const invalidMachine = machineCityFixture();
    invalidMachine.schema = "genesis.machine-city.v0";
    await writeCities(root, { machine: invalidMachine });
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root)
    });

    const status = await service.readStatus({ sessionId: "session-1" });
    assert.equal(status.ok, true);
    assert.equal(status.status, "invalid");
    assert.equal(status.cities.machine.state, "invalid");
    assert.equal(status.cities.machine.error.code, "vibe64_invalid_genesis_city");
    await assert.rejects(readGenesisCity(root, "machine"), (error) => {
      assert.equal(error.code, "vibe64_invalid_genesis_city");
      assert.equal(error.message, "Machine City schema must be genesis.machine-city.v1.");
      assert.deepEqual(error.details, { cityKind: "machine", path: GENESIS_MACHINE_CITY_PATH });
      return true;
    });

    const response = await service.readArchitecture({ sessionId: "session-1" });
    assert.equal(response.ok, false);
    assert.equal(response.code, "vibe64_invalid_genesis_city");

    const brokenReference = machineCityFixture();
    brokenReference.buildings[0].functionIds = ["function:missing"];
    await writeJson(path.join(root, GENESIS_MACHINE_CITY_PATH), brokenReference);
    await assert.rejects(
      readGenesisCity(root, "machine"),
      (error) => error.code === "vibe64_invalid_genesis_city" && /unknown function id/u.test(error.message)
    );
    const invalidProgram = programCityFixture();
    invalidProgram.buildings[0].mainSource = 'src/uncited.py';
    await writeJson(path.join(root, GENESIS_PROGRAM_CITY_PATH), invalidProgram);
    await assert.rejects(readGenesisCity(root, 'program'), error => error.code === 'vibe64_invalid_genesis_city' && /mainSource must be a cited source/u.test(error.message));
    const invalidArchitecture = { ...machineCityFixture(), architecture: { schema: "genesis.architecture.v0" } };
    await writeJson(path.join(root, GENESIS_MACHINE_CITY_PATH), invalidArchitecture);
    await assert.rejects(readGenesisCity(root, "machine"), (error) => {
      assert.equal(error.code, "vibe64_invalid_genesis_city_architecture");
      assert.match(error.message, /^Machine City architecture is invalid: /u);
      assert.deepEqual(error.details, { cityKind: "machine", path: GENESIS_MACHINE_CITY_PATH });
      return true;
    });
  });
});

test("refresh delegates to Genesis exactly once and validates its native result", async () => {
  await withTempRoot(async (root) => {
    const machine = machineCityFixture();
    const program = programCityFixture();
    const calls = [];
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: "unconfigured", inspectors: [] }),
      refresher: async (input) => {
        calls.push(input);
        return {
          changedFiles: [GENESIS_MACHINE_CITY_PATH, GENESIS_PROGRAM_CITY_PATH],
          diagnostics: [],
          machine,
          program,
          status: "ready",
          summary: "Indexed one function and one Program operation."
        };
      }
    });

    const refreshed = await service.refresh({ sessionId: "session-1" });

    assert.deepEqual(calls, [{
      projectRoot: root,
      write: true,
      callWeb: true,
      signal: calls[0].signal
    }]);
    assert.ok(calls[0].signal instanceof AbortSignal);
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.status, "ready");
    // The response reports the new Cities' status; it never carries the documents.
    assert.deepEqual(refreshed.cities, {
      machine: { available: true, error: null, path: GENESIS_MACHINE_CITY_PATH, schema: machine.schema, schemaVersion: machine.schemaVersion, state: "ready", status: machine.status },
      program: { available: true, error: null, path: GENESIS_PROGRAM_CITY_PATH, schema: program.schema, schemaVersion: program.schemaVersion, state: "ready", status: program.status }
    });
    assert.deepEqual(refreshed.changedFiles, [
      GENESIS_MACHINE_CITY_PATH,
      GENESIS_PROGRAM_CITY_PATH
    ]);
  });
});

test("refresh keeps the call web out of Git through the clone's own exclude file", async () => {
  await withTempRoot(async (root) => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, ".gitignore"), "node_modules/\n");
    const ignored = [];
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: "unconfigured", inspectors: [] }),
      refresher: async () => {
        // Genesis asks Git exactly this before it writes the call web.
        ignored.push(execFileSync("git", ["check-ignore", ".genesis/call-web.json"], { cwd: root, encoding: "utf8" }).trim());
        return { machine: machineCityFixture(), program: programCityFixture() };
      }
    });
    assert.equal((await service.refresh({ sessionId: "session-1" })).ok, true);
    assert.deepEqual(ignored, [".genesis/call-web.json"]);
    assert.equal(await readFile(path.join(root, ".gitignore"), "utf8"), "node_modules/\n", "no project file changes");
    assert.match(await readFile(path.join(root, ".git/info/exclude"), "utf8"), /^\/\.genesis\/call-web\.json$/mu);
    assert.deepEqual(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(), "?? .gitignore");
  });
  // Without a plain Git directory the scan still runs; Genesis then reports
  // that the call web is not ignored.
  await withTempRoot(async (root) => {
    let refreshed = 0;
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: "unconfigured", inspectors: [] }),
      refresher: async () => { refreshed += 1; return { machine: machineCityFixture(), program: programCityFixture() }; }
    });
    assert.equal((await service.refresh({ sessionId: "session-1" })).ok, true);
    assert.equal(refreshed, 1);
    assert.deepEqual(await readdir(root), []);
  });
});

function architectureFixture() {
  const machine = machineCityFixture();
  machine.architecture = {
    schema: 'genesis.architecture.v1', snapshotId: 'fixture-snapshot',
    subsystems: [{ id: 'directory:.', root: '.', fileIds: ['file:src/catalog.js'], parentId: null }],
    files: [{ ...machine.buildings[0], subsystemId: 'directory:.' }],
    symbols: machine.functions.map(symbol => ({ ...symbol, rangeAvailable: false })), relations: [], packages: [],
    uiDiscovery: { status: 'configured', discoveries: [] }, ui: null,
    capabilities: { symbols: 'partial', dependencies: 'partial', pages: 'complete', runtimeCalls: 'unsupported' }, diagnostics: [],
  };
  return machine;
}

const emptyObservations = () => ({ schema: 'genesis.architecture-observations.v1', adapter: 'fixture', inputs: [], pages: [], registrations: [], components: [], componentUses: [], entryOperations: [], operationUses: [], diagnostics: [], capabilities: { pages: 'complete', components: 'partial', entryOperations: 'partial', operationUses: 'partial' } });
const inspectorFixture = () => ({ status: 'ready', stackHash: 'stack-hash', inspectors: [{ id: 'fixture', title: 'Fixture', runtimeRequirements: ['nodejs'], workdir: '.', argv: ['node', 'inspect.mjs'], timeout: 1000, maxBuffer: 4096 }] });

// The exec helper runs standalone and cannot import the inspection bound, so
// this keeps its payload limit in step: the largest request, as base64, plus
// the 1 MiB the rest of the payload has always had.
test("the exec helper's payload limit carries the largest inspection request", () => {
  assert.equal(ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES, 4 * 1024 * 1024);
  assert.equal(INPUT_LIMIT_BYTES, Buffer.alloc(ARCHITECTURE_INSPECTION_INPUT_MAX_BYTES).toString("base64").length + 1024 * 1024);
});

test('configured architecture inspection uses managed execution and publishes only validated observations', async () => {
  await withTempRoot(async root => {
    const project = { ...projectServiceFor(root), async readCurrentProject() { return { slug: 'fixture' }; }, async projectInspectionEnvironment() { return { FIXTURE: '1' }; } };
    const calls = []; const machine = architectureFixture();
    const service = createService({ logger: console, publishSessionChanged: async () => null, project, inspectorReader: async () => inspectorFixture(), runtimeReader: ids => { assert.deepEqual(ids, ['nodejs']); return { available: true, runtimes: ['fixture-node'] }; },
      refresher: async input => { calls.push(input); const observed = await input.observations(machine.architecture); calls.push({ published: observed }); return { machine, program: programCityFixture() }; },
      runCommand: async input => {
        assert.equal(input.actor, 'app'); assert.equal(input.mode, 'capture'); assert.equal(input.purpose, 'source'); assert.equal(input.envPolicy, 'project');
        assert.equal(input.cwd, root); assert.deepEqual(input.allowedRoots, [root]); assert.equal(input.command, 'node'); assert.deepEqual(input.args, ['inspect.mjs']);
        assert.deepEqual(input.runtimes, ['fixture-node']); assert.equal(input.timeout, 1000); assert.equal(input.maxBuffer, 4096); assert.ok(input.signal instanceof AbortSignal);
        const request = JSON.parse(input.input);
        assert.equal(request.schema, 'jskit.architecture-inspection-input.v1'); assert.deepEqual(request.files, [{ path: 'src/catalog.js', hash: 'catalog-hash' }]);
        assert.equal(Object.hasOwn(request, 'cacheDirectory'), false, 'without a session folder the inspector runs cold');
        return { ok: true, stdout: JSON.stringify(emptyObservations()) };
      }
    });
    assert.equal((await service.refresh({ sessionId: 'session-1' })).ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].write, true, 'one native index operation owns scan, inspection and guarded publication');
    assert.equal(calls[0].callWeb, true, 'refresh also builds the call web');
    assert.equal(typeof calls[0].observations, 'function');
    assert.equal(calls[1].published.adapter, 'fixture');
  });
});

test('each inspector gets its own shared cache folder beside the session, outside the source', async () => {
  await withTempRoot(async root => {
    const sessionRoot = path.join(root, '..', '..', '..', '..', 'state', 'session-1');
    await mkdir(sessionRoot, { recursive: true });
    await chmod(sessionRoot, 0o2770); // a shared project folder passes its group on
    const project = { ...projectServiceFor(root, { sessionRoot }), async readCurrentProject() { return {}; }, async projectInspectionEnvironment() { return {}; } };
    const inspection = inspectorFixture();
    inspection.inspectors.push({ ...inspection.inspectors[0], id: 'second', title: 'Second', argv: ['node', 'second.mjs'] });
    const requests = [];
    const service = createService({ logger: console, publishSessionChanged: async () => null, project, inspectorReader: async () => inspection, runtimeReader: () => ({ available: true, runtimes: [] }),
      refresher: async input => { await input.observations(architectureFixture().architecture); return { machine: architectureFixture(), program: programCityFixture() }; },
      runCommand: async input => { requests.push(JSON.parse(input.input)); return { ok: true, stdout: JSON.stringify({ ...emptyObservations(), adapter: input.args[0] }) }; }
    });
    configureVibe64Host({ sharedGroupAccess: true });
    try {
      assert.equal((await service.refresh({ sessionId: 'session-1' })).ok, true);
    } finally {
      configureVibe64Host(null);
    }
    assert.deepEqual(requests.map(request => request.cacheDirectory), [
      path.join(sessionRoot, 'architecture-cache', 'fixture'),
      path.join(sessionRoot, 'architecture-cache', 'second')
    ]);
    for (const request of requests) {
      assert.equal((await stat(request.cacheDirectory)).mode & 0o7777, 0o2770);
      assert.equal(request.cacheDirectory.startsWith(`${root}${path.sep}`), false);
    }

    // A cache folder that cannot be prepared leaves the inspector to run cold.
    await rm(path.join(sessionRoot, 'architecture-cache'), { recursive: true });
    await writeFile(path.join(sessionRoot, 'architecture-cache'), 'not a folder');
    requests.length = 0;
    assert.equal((await service.refresh({ sessionId: 'session-1' })).ok, true);
    assert.deepEqual(requests.map(request => Object.hasOwn(request, 'cacheDirectory')), [false, false]);
  });
});

test('architecture refresh respects the existing assistant write admission lock', async () => {
  await withTempRoot(async root => {
    const base = projectServiceFor(root);
    const service = createService({ logger: console,
      publishSessionChanged: async () => null,
      project: { async createRuntime() {
        const runtime = await base.createRuntime();
        return { ...runtime, store: { async runSessionExclusive(sessionId, lock, operation, options) {
          assert.equal(sessionId, 'session-1'); assert.equal(lock, 'agent-write-mode'); assert.equal(options.operation, 'architecture-refresh');
          return { acquired: false, blockingOperation: 'prepare-agent-session' };
        } } };
      }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      inspectorReader: async () => { throw new Error('Must not inspect while admission is blocked'); },
      refresher: async () => { throw new Error('Must not index while admission is blocked'); }
    });
    const result = await service.refresh({ sessionId: 'session-1' });
    assert.equal(result.ok, false); assert.equal(result.code, 'vibe64_agent_write_mode_busy');
    assert.match(result.error, /reconnecting/u);
  });
});

test('invalid output and changed Stack never reach architecture publication', async () => {
  await withTempRoot(async root => {
    const project = { ...projectServiceFor(root), async readCurrentProject() { return {}; }, async projectInspectionEnvironment() { return {}; } };
    for (const failure of ['invalid-json', 'invalid-evidence', 'changed-stack']) {
      const calls = []; let reads = 0;
      const service = createService({ logger: console, publishSessionChanged: async () => null, project, runtimeReader: () => ({ available: true, runtimes: [] }),
        inspectorReader: async () => ({ ...inspectorFixture(), stackHash: failure === 'changed-stack' && reads++ ? 'changed' : 'stack-hash' }),
        refresher: async input => { calls.push(input); const machine = architectureFixture(); await input.observations(machine.architecture); assert.fail('Invalid inspection must not publish'); },
        runCommand: async () => ({ ok: true, stdout: failure === 'invalid-json' ? 'broken' : JSON.stringify(failure === 'invalid-evidence' ? { ...emptyObservations(), inputs: [{ path: 'src/catalog.js', hash: 'stale' }] } : emptyObservations()) })
      });
      const result = await service.refresh({ sessionId: 'session-1' });
      assert.equal(result.ok, false, failure);
      assert.deepEqual(calls.map(input => input.write), [true], failure);
    }
  });
});

test('cancel waits for managed cleanup, keeps the last artifact and prevents overlapping refresh', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture(); await writeCities(root, { machine });
    const project = { ...projectServiceFor(root), async readCurrentProject() { return {}; }, async projectInspectionEnvironment() { return {}; } };
    let started; const ready = new Promise(resolve => { started = resolve; });
    let interrupted; const aborted = new Promise(resolve => { interrupted = resolve; });
    let cleanup; const cleanupReady = new Promise(resolve => { cleanup = resolve; });
    const calls = [];
    const service = createService({ logger: console, publishSessionChanged: async () => null, project, inspectorReader: async () => inspectorFixture(), runtimeReader: () => ({ available: true, runtimes: [] }),
      refresher: async input => { calls.push(input); const observed = await input.observations(machine.architecture); calls.push({ published: observed }); return { machine, program: programCityFixture() }; },
      runCommand: async ({ signal }) => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); interrupted(); await cleanupReady; return { ok: false, stdout: '' }; }
    });
    const refresh = service.refresh({ sessionId: 'session-1' }); await ready;
    const progress = await service.readRefreshStatus({ sessionId: 'session-1' });
    assert.equal(progress.ok, true);
    assert.match(progress.refresh.message, /Running/u);
    assert.ok(progress.refresh.elapsedSeconds >= 0);
    const cancel = service.cancelRefresh({ sessionId: 'session-1' }); await aborted;
    assert.equal((await service.readRefreshStatus({ sessionId: 'session-1' })).refresh.message, 'Stopping analysis…');
    assert.equal((await service.refresh({ sessionId: 'session-1' })).alreadyRunning, true);
    let completed = false; cancel.then(() => { completed = true; }); await Promise.resolve(); assert.equal(completed, false);
    cleanup();
    assert.equal((await refresh).code, 'vibe64_architecture_cancelled'); assert.equal((await cancel).cancelled, true);
    assert.deepEqual(calls.map(input => input.write), [true]);
    assert.equal((await service.readArchitecture({ sessionId: 'session-1' })).architecture.snapshotId, machine.architecture.snapshotId);
    assert.deepEqual((await readGenesisCity(root, 'machine')).city.architecture, machine.architecture);
    assert.equal((await service.cancelRefresh({ sessionId: 'session-1' })).cancelled, false);
    assert.equal((await service.readRefreshStatus({ sessionId: 'session-1' })).refresh.status, 'cancelled');
  });
});

test('missing declared inspector prerequisites fail before source scanning or publication', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture(); await writeCities(root, { machine });
    const service = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root),
      runtimeReader: () => ({ available: true, runtimes: [] }),
      inspectorReader: async () => { const inspection = inspectorFixture(); inspection.inspectors[0].requiredFiles = ['tools/missing-inspector.py']; return inspection; },
      refresher: async () => { assert.fail('Missing inspector must be rejected before scanning source'); },
      runCommand: async () => { assert.fail('Missing inspector must not run'); }
    });
    const result = await service.refresh({ sessionId: 'session-1' });
    assert.equal(result.code, 'vibe64_architecture_prerequisite_missing');
    assert.match(result.error, /tools\/missing-inspector.py/u);
    assert.equal((await service.readRefreshStatus({ sessionId: 'session-1' })).refresh.status, 'failed');
    assert.equal((await service.readArchitecture({ sessionId: 'session-1' })).architecture.snapshotId, machine.architecture.snapshotId);
  });
});

test('failed inspectors retain bounded command diagnostics and the preceding artifact', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture(); await writeCities(root, { machine });
    const calls = [];
    const project = { ...projectServiceFor(root), async readCurrentProject() { return {}; }, async projectInspectionEnvironment() { return {}; } };
    const service = createService({ logger: console, publishSessionChanged: async () => null, project, runtimeReader: () => ({ available: true, runtimes: [] }), inspectorReader: async () => inspectorFixture(),
      refresher: async input => { calls.push(input); const observed = await input.observations(machine.architecture); calls.push({ published: observed }); return { machine, program: programCityFixture() }; },
      runCommand: async () => ({ ok: false, exitCode: 1, stderr: 'x'.repeat(4000) + 'Required module missing.' })
    });
    const result = await service.refresh({ sessionId: 'session-1' });
    assert.match(result.error, /exit 1/u);
    assert.equal(result.details.commandOutput.length, 2000);
    assert.match(result.details.commandOutput, /Required module missing\.$/u);
    assert.deepEqual(calls.map(input => input.write), [true]);
    assert.equal((await service.readArchitecture({ sessionId: 'session-1' })).architecture.snapshotId, machine.architecture.snapshotId);
  });
});

test('an inspector whose output passed its limit is said to be oversized, even when it exited 0', async () => {
  await withTempRoot(async root => {
    const project = { ...projectServiceFor(root), async readCurrentProject() { return {}; }, async projectInspectionEnvironment() { return {}; } };
    const service = createService({ logger: console, publishSessionChanged: async () => null, project, runtimeReader: () => ({ available: true, runtimes: [] }), inspectorReader: async () => inspectorFixture(),
      refresher: async input => { await input.observations(architectureFixture().architecture); assert.fail('Oversized output must not publish'); },
      // What the capture answers once the inspector's stdout passed maxBuffer: its first part, cut at the limit.
      runCommand: async () => ({ ok: false, exitCode: 0, code: 'vibe64_command_capture_output_too_large', stdout: '{'.repeat(4096),
        error: "Command's stdout was larger than 4096 characters: node inspect.mjs\nmaxBuffer exceeded" })
    });
    const result = await service.refresh({ sessionId: 'session-1' });
    assert.equal(result.code, 'vibe64_architecture_output_too_large');
    assert.equal(result.error, 'Fixture returned oversized output.');
  });
});


test('Architecture view keeps public ranges and complete dependency evidence without returning private symbol detail', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture();
    const publicSymbol = { id: 'public', fileId: machine.architecture.files[0].id, path: machine.architecture.files[0].path, name: 'run', qualifiedName: 'run', kind: 'function', visibility: 'public', start: {line:1,column:1}, end: {line:2,column:1}, rangeAvailable: true, parameters: ['request: Request'], returnType: 'Response' };
    publicSymbol.visibilityScope = 'crate';
    machine.architecture.symbols = [publicSymbol, { ...publicSymbol, id: 'internal', visibility: 'internal' }];
    const evidence = { path: machine.architecture.files[0].path, hash: machine.architecture.files[0].hash, start: {line:1,column:1}, end: {line:1,column:20} };
    machine.architecture.relations = [{ id: 'dependency', fromFileId: publicSymbol.fileId, targetFileId: publicSymbol.fileId, resolution: 'resolved', kind: 'type-import', typeOnly: true, specifier: './catalog.js', evidence }];
    await writeCities(root, { machine });
    const service = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root) });
    const response = await service.readArchitecture({sessionId:'session-1'});
    assert.equal(response.ok, true, response.error);
    assert.deepEqual(response.architecture.symbols.map(symbol => symbol.id), ['public']);
    assert.deepEqual(response.architecture.symbols[0].start, publicSymbol.start);
    assert.deepEqual(response.architecture.symbols[0].end, publicSymbol.end);
    assert.equal(response.architecture.symbols[0].visibilityScope, 'crate');
    assert.deepEqual(response.architecture.symbols[0].parameters, ['request: Request']);
    assert.equal(response.architecture.symbols[0].returnType, 'Response');
    assert.equal(response.architecture.files[0].dependencies, undefined);
    assert.deepEqual(response.architecture.relations[0].evidence, evidence);
    assert.equal(response.architecture.relations[0].typeOnly, true);
    assert.deepEqual((await readGenesisCity(root, 'machine')).city.architecture, machine.architecture);
  });
});

// A Machine City as Genesis writes it from version 3: no buildings, which repeated architecture.files, and each
// symbol without its file's path, language and extractor, without rangeAvailable, which follows from its end, and
// with its start only where it differs from its line and column.
function machineCityVersion3() {
  const { buildings: _buildings, functions: _functions, ...machine } = architectureFixture();
  const fileId = machine.architecture.files[0].id;
  const symbol = { fileId, kind: 'function', visibility: 'public', parameters: [], container: null, async: false, generator: false, static: false, role: 'source' };
  return {
    ...machine,
    schemaVersion: 3,
    architecture: {
      ...machine.architecture,
      schema: 'genesis.architecture.v2',
      symbols: [
        { ...symbol, id: 'run', name: 'run', qualifiedName: 'run', line: 1, column: 1, end: { line: 2, column: 1 } },
        { ...symbol, id: 'shifted', name: 'shifted', qualifiedName: 'shifted', line: 2, column: 8, start: { line: 2, column: 1 }, end: { line: 2, column: 20 } },
        { ...symbol, id: 'value', name: 'VALUE', qualifiedName: 'VALUE', kind: 'constant', line: 1, column: 14 },
      ],
    },
  };
}

test('Architecture view reads a version 3 Machine City: symbol ranges from line, column and end, and source size from its architecture files', async () => {
  await withTempRoot(async root => {
    const city = machineCityVersion3();
    const service = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root),
      cityReader: async (_root, kind) => ({ builtAt: new Date(0).toISOString(), city, exists: true, kind, path: GENESIS_MACHINE_CITY_PATH }) });
    const response = await service.readArchitecture({ sessionId: 'session-1' });
    assert.equal(response.ok, true, response.error);
    assert.deepEqual(response.architecture.symbols.map(({ id, start, end, rangeAvailable }) => ({ id, start, end, rangeAvailable })), [
      { id: 'run', start: { line: 1, column: 1 }, end: { line: 2, column: 1 }, rangeAvailable: true },
      { id: 'shifted', start: { line: 2, column: 1 }, end: { line: 2, column: 20 }, rangeAvailable: true },
      { id: 'value', start: { line: 1, column: 14 }, end: undefined, rangeAvailable: false },
    ]);
    // The source file's size comes from its architecture file, as it came from its building.
    assert.equal(response.architecture.files[0].sourceLines, 2);
  });
});

test('Architecture projects hash-matched source size and declared entry files without running an inspector', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture();
    await writeCities(root, { machine });
    const service = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root),
      inspectorReader: async ({projectRoot}) => { assert.equal(projectRoot, root); return { status: 'ready', inspectors: [{ entryFiles: ['src/catalog.js', 'missing/Main.kt'] }] }; },
      layoutReader: async ({projectRoot}) => { assert.equal(projectRoot, root); return { status: 'ready', groups: [{id:'work',title:'Application work',kind:'layer',purpose:'Handles work.',subsystems:[{root:'.',title:'Catalog',description:'Lists books.'}]}] }; },
      runCommand: async () => { throw new Error('Read must not execute project commands'); }
    });
    const response = await service.readArchitecture({sessionId:'session-1'});
    assert.equal(response.ok, true, response.error);
    assert.equal(response.architecture.files[0].sourceLines, 2);
    assert.equal(response.architecture.layout.groups[0].title, 'Application work');
    assert.deepEqual((await readGenesisCity(root, 'machine')).city.architecture, machine.architecture, 'presentation declarations do not rewrite native ownership or evidence');
    assert.deepEqual(response.architecture.entryPoints, [
      { file: 'src/catalog.js', fileId: 'file:src/catalog.js', subsystemId: 'directory:.', resolution: 'resolved' },
      { file: 'missing/Main.kt', fileId: null, subsystemId: null, resolution: 'unresolved' }
    ]);
    machine.architecture.files[0].hash = 'other-snapshot';
    await writeCities(root, { machine });
    assert.equal((await service.readArchitecture({sessionId:'session-1'})).architecture.files[0].sourceLines, null);
    const malformed = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root), inspectorReader: async () => { throw new Error('Malformed entry declarations'); }, layoutReader: async () => { throw new Error('Malformed group declarations'); } });
    const retained = await malformed.readArchitecture({sessionId:'session-1'});
    assert.equal(retained.ok, true);
    assert.match(retained.architecture.entryPointDiagnostic, /Malformed entry declarations/);
    assert.match(retained.architecture.layoutDiagnostic, /Malformed group declarations/);
    assert.equal(retained.architecture.layout, null);
  });
});


// A configured inspector can scan for minutes, longer than the hosted edge lets a request wait. The service answers
// within its held-answer window (two seconds by default), which this test shortens so no run waits it out.
test('a scan that outlasts the held-answer window answers that it is refreshing and goes on to its outcome in the status', async () => {
  await withTempRoot(async root => {
    await writeCities(root);
    const release = Promise.withResolvers();
    const service = createService({ logger: console,
      answerMs: 20,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: 'unconfigured', inspectors: [] }),
      publishSessionChanged: async () => null,
      refresher: async () => {
        await release.promise;
        return { machine: machineCityFixture(), program: programCityFixture() };
      }
    });
    const answer = await Promise.race([
      service.refresh({ sessionId: 'session-1' }),
      delay(1_000, 'still waiting', { ref: false })
    ]);
    assert.notEqual(answer, 'still waiting', 'The refresh waited for its scan');
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.refreshing, true);
    assert.equal(answer.refresh.status, 'running');
    assert.equal((await service.refresh({ sessionId: 'session-1' })).alreadyRunning, true);
    release.resolve();
    let status = 'running';
    for (let attempt = 0; attempt < 200 && status === 'running'; attempt++) {
      await delay(10);
      status = (await service.readRefreshStatus({ sessionId: 'session-1' })).refresh.status;
    }
    assert.equal(status, 'complete');
    assert.equal((await readGenesisCity(root, 'machine')).exists, true);
  });
});

// A source's last scan status is kept for the page that follows the scan, as long as the held outcome, and no
// longer: an editor that has served many sessions keeps the statuses of recent scans, not one for every session it
// ever scanned.
test('finished scan statuses are forgotten after the outcome window, so their count does not grow with the sessions scanned', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'vibe64-architecture-statuses-'));
  const rootFor = sessionId => path.join(temporaryRoot, 'sessions', 'active', sessionId, 'source');
  try {
    async function statusesKept(count) {
      const sessionIds = Array.from({ length: count }, (_, index) => `session-${count}-${index}`);
      for (const sessionId of sessionIds) {
        await mkdir(rootFor(sessionId), { recursive: true });
        await writeCities(rootFor(sessionId));
      }
      const service = createService({ logger: console, outcomeMs: 0,
        project: {
          createRuntime({ sessionId }) { return projectServiceFor(rootFor(sessionId)).createRuntime(); },
          createRuntimeWithoutSource(options) { return this.createRuntime(options); }
        },
        inspectorReader: async () => ({ status: 'unconfigured', inspectors: [] }),
        publishSessionChanged: async () => null,
        refresher: async () => ({ machine: machineCityFixture(), program: programCityFixture() })
      });
      for (const sessionId of sessionIds) assert.equal((await service.refresh({ sessionId })).ok, true);
      const kept = async () => (await Promise.all(sessionIds.map(sessionId => service.readRefreshStatus({ sessionId }))))
        .filter(answer => answer.refresh).length;
      // The window ends on a timer: wait for it, within a bound.
      let statuses = await kept();
      for (let attempt = 0; attempt < 50 && statuses > 0; attempt++) {
        await delay(10);
        statuses = await kept();
      }
      return statuses;
    }
    const small = await statusesKept(2);
    const large = await statusesKept(6);
    assert.equal(large, small, `statuses kept after scanning 2 sessions: ${small}; after 6: ${large}`);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('scan status and notifications survive readers leaving, duplicate admission and a failed next scan', async () => {
  await withTempRoot(async root => {
    await writeCities(root);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    let calls = 0;
    const events = [];
    const service = createService({ logger: console,
      project: projectServiceFor(root),
      inspectorReader: async () => ({ status: 'unconfigured', inspectors: [] }),
      publishSessionChanged: async (sessionId, payload) => { events.push({ sessionId, reason: payload.reason, refresh: (await service.readRefreshStatus({ sessionId })).refresh }); },
      refresher: async () => {
        calls++;
        if (calls === 2) throw new Error('Inspector failed after navigation');
        started(); await held;
        return { machine: machineCityFixture(), program: programCityFixture() };
      }
    });
    const first = service.refresh({ sessionId: 'session-1' });
    await entered;
    const returningReader = (await service.readRefreshStatus({ sessionId: 'session-1' })).refresh;
    const duplicate = await service.refresh({ sessionId: 'session-1' });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.alreadyRunning, true);
    assert.equal(duplicate.refresh.startedAt, returningReader.startedAt);
    assert.equal(duplicate.refresh.id, returningReader.id);
    assert.equal(duplicate.refresh.status, 'running');
    assert.equal(calls, 1);
    release();
    assert.equal((await first).ok, true);
    const completed = (await service.readRefreshStatus({ sessionId: 'session-1' })).refresh;
    assert.equal(completed.status, 'complete');
    assert.equal(completed.startedAt, returningReader.startedAt);
    assert.ok(completed.finishedAt >= completed.startedAt);
    assert.ok(events.some(event => event.refresh.status === 'running'));
    assert.equal(events.at(-1).refresh.status, 'complete');
    assert.ok(events.every(event => event.sessionId === 'session-1' && event.reason === 'architecture-refresh'));
    assert.equal((await service.refresh({ sessionId: 'session-1' })).ok, false);
    const failure = (await service.readRefreshStatus({ sessionId: 'session-1' })).refresh;
    assert.equal(failure.status, 'failed');
    assert.notEqual(failure.id, completed.id, 'separate scans have independent identities even within the same millisecond');
    assert.equal(failure.message, 'Inspector failed after navigation');
    assert.equal(events.at(-1).refresh.status, 'failed');
    assert.equal(calls, 2);
    assert.equal((await readGenesisCity(root, 'machine')).exists, true, 'failure retains the last valid artifact');
  });
});

test('an inspector folder missing from the checkout is refused in plain words, without the host path or errno', async () => {
  await withTempRoot(async root => {
    const machine = architectureFixture(); await writeCities(root, { machine });
    const service = createService({ logger: console, publishSessionChanged: async () => null, project: projectServiceFor(root),
      runtimeReader: () => ({ available: true, runtimes: [] }),
      inspectorReader: async () => { const inspection = inspectorFixture(); inspection.inspectors[0].workdir = 'tools/inspect'; return inspection; },
      refresher: async () => { assert.fail('A missing inspector folder must be rejected before scanning source'); },
      runCommand: async () => { assert.fail('An inspector without its folder must not run'); }
    });
    const result = await service.refresh({ sessionId: 'session-1' });
    assert.equal(result.code, 'vibe64_architecture_directory_invalid');
    assert.match(result.error, /Fixture needs the tools folder/u);
    for (const text of [result.error, (await service.readRefreshStatus({ sessionId: 'session-1' })).refresh.message]) {
      assert.doesNotMatch(String(text), /ENOENT|lstat/u);
      assert.equal(String(text).includes(root), false, 'no host path reaches the person');
    }
  });
});
