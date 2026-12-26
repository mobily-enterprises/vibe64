// File jobs off the editor's main thread: a whole job of many filesystem calls (a tree removed, a tree walked), run in a
// worker thread of the editor's own process, so its thousands of promise turns never hold up a request. 26 Dec 2026
// (F29): a live editor's profile spent about 6% of its main thread in such walks while checks ran.
//
// What runs where. A pool is one worker file (it calls serveFileJobs with the jobs it holds, by name) and at most
// `size` workers of it (2 by default), each started on the first job it is needed for and running one job at a time;
// jobs past that wait in order. A worker is a thread of the same process, so a job runs as the editor (its user, groups,
// umask, working directory and limits) with exactly the guards it has on the main thread: it is the same function,
// given the same arguments. Nothing is chosen in the worker but which named job runs.
//
// What crosses back. A job's answer as structured clone carries it (plain data, Buffers, bigints, Maps, Sets). An error
// crosses as its class name, message, stack and every own property (code, errno, syscall, path, status, details,
// params, size...), and its cause, so a caller tells it apart exactly as it would on the main thread; an error class of
// its own (AppError) arrives as an Error with that name and the same fields, never as an instance of the class. A job
// whose answer cannot be cloned fails with vibe64_file_job_answer_uncloneable, naming the job.
//
// What fails a job. A worker that dies while running it (an exception nothing caught, an out-of-memory, exit()) fails
// that job with vibe64_file_job_worker_failed, naming the job and why, and is replaced by the next job that needs a
// worker. A job's own signal or timeout ends it at once: its worker is terminated (an fs call already started finishes in
// libuv's pool, as a killed process's would), the job fails with the signal's reason or vibe64_file_job_timeout, and a
// job that was still waiting leaves the queue. close() ends every worker and fails every running and waiting job with
// vibe64_file_jobs_closed.
//
// Holding the process. A worker is held (ref) only while it runs a job, as a running command is, so an idle pool never
// keeps a process alive, and needs no stop of its own: an ending process ends its threads.
import { Worker, isMainThread, parentPort } from "node:worker_threads";

const WORKER_FAILED = "vibe64_file_job_worker_failed";
const JOB_TIMEOUT = "vibe64_file_job_timeout";
const POOL_CLOSED = "vibe64_file_jobs_closed";
const UNKNOWN_JOB = "vibe64_file_job_unknown";
const ANSWER_UNCLONEABLE = "vibe64_file_job_answer_uncloneable";
const DEFAULT_SIZE = 2;
// The error classes a worker's error is rebuilt as; any other comes back as an Error carrying its name.
const ERROR_CLASSES = Object.freeze({ Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError });
// How deep an error's causes are carried.
const MAX_CAUSES = 8;

/** An error as it crosses from a worker: its class name, message, stack, cloneable own properties and cause. */
function errorRecord(error, depth = 0) {
  if (!(error instanceof Error)) return { thrown: cloneable(error) ? error : String(error) };
  const fields = {};
  for (const key of Object.keys(error)) {
    if (key === "cause" || key === "name" || key === "message" || key === "stack") continue;
    if (cloneable(error[key])) fields[key] = error[key];
  }
  const record = { name: error.name, message: error.message, stack: error.stack, fields };
  if (error.cause !== undefined && depth < MAX_CAUSES) record.cause = errorRecord(error.cause, depth + 1);
  return record;
}

function cloneable(value) {
  if (typeof value === "function" || typeof value === "symbol") return false;
  try {
    structuredClone(value);
    return true;
  } catch {
    return false;
  }
}

/** The error a record names, as close to the worker's own as a clone can be. */
function errorFrom(record) {
  if (!record || typeof record !== "object" || !("message" in record)) return record?.thrown;
  const ErrorClass = Object.hasOwn(ERROR_CLASSES, record.name) ? ERROR_CLASSES[record.name] : Error;
  const error = new ErrorClass(record.message);
  if (error.name !== record.name) {
    Object.defineProperty(error, "name", { value: record.name, writable: true, configurable: true, enumerable: false });
  }
  Object.assign(error, record.fields);
  if (record.stack) error.stack = record.stack;
  if (record.cause !== undefined) {
    Object.defineProperty(error, "cause", { value: errorFrom(record.cause), writable: true, configurable: true, enumerable: false });
  }
  return error;
}

function fileJobError(message, code, fields = {}) {
  return Object.assign(new Error(message), { code, ...fields });
}

/**
 * A pool of at most `size` workers of `workerUrl`, each running one job at a time.
 * @param {URL | string} workerUrl a file that calls serveFileJobs
 * @param {{ size?: number, name?: string }} [options] `name` says whose jobs they are in errors
 */
function createFileJobPool(workerUrl, { size = DEFAULT_SIZE, name = "Vibe64's file jobs" } = {}) {
  if (!Number.isInteger(size) || size < 1) throw new TypeError("A file job pool has at least one worker.");
  /** @type {Set<{ worker: Worker, job: object | null, exited: boolean }>} */
  const slots = new Set();
  const waiting = [];
  let closed = false;

  function startSlot() {
    const slot = { worker: new Worker(workerUrl), job: null, exited: false };
    slot.worker.unref();
    let failure = null;
    slot.worker.on("error", (error) => {
      failure = error;
    });
    slot.worker.on("message", (message) => {
      const job = slot.job;
      if (!job || message?.id !== job.id) return;
      finish(slot, job);
      if (message.ok) job.resolve(message.value);
      else job.reject(errorFrom(message.error));
    });
    slot.worker.on("exit", (exitCode) => {
      slot.exited = true;
      slots.delete(slot);
      const job = slot.job;
      if (job) {
        finish(slot, job);
        const why = failure ? `${failure.message || failure}` : `it exited with code ${exitCode}`;
        const fields = { job: job.job, exitCode, ...(failure ? { cause: failure } : {}) };
        job.reject(fileJobError(`${name}' worker ended while running ${job.job}: ${why}.`, WORKER_FAILED, fields));
      }
      dispatch();
    });
    slots.add(slot);
    return slot;
  }

  function finish(slot, job) {
    job.settled = true;
    job.cleanup();
    slot.job = null;
    if (!slot.exited) slot.worker.unref();
    queueMicrotask(dispatch);
  }

  function dispatch() {
    while (!closed && waiting.length) {
      let slot = [...slots].find((candidate) => !candidate.job && !candidate.exited);
      if (!slot) {
        if (slots.size >= size) return;
        slot = startSlot();
      }
      const job = waiting.shift();
      slot.job = job;
      job.slot = slot;
      slot.worker.ref();
      try {
        slot.worker.postMessage({ id: job.id, job: job.job, args: job.args });
      } catch (error) {
        // Arguments no clone carries: the job never started, and the worker is free.
        finish(slot, job);
        job.reject(error);
      }
    }
  }

  /** Ends a job early: a waiting one leaves the queue, a running one's worker is terminated. */
  function end(job, error) {
    if (job.settled) return;
    job.settled = true;
    job.cleanup();
    const at = waiting.indexOf(job);
    if (at >= 0) waiting.splice(at, 1);
    const slot = job.slot;
    if (slot && slot.job === job) {
      slot.job = null;
      slots.delete(slot);
      slot.exited = true;
      slot.worker.terminate().catch(() => {});
    }
    job.reject(error);
    queueMicrotask(dispatch);
  }

  let nextId = 0;

  /**
   * Runs the worker's job `job` with `args` (structured clone carries them), answering what it answers or throwing
   * what it throws (errorFrom).
   * @param {string} job
   * @param {unknown[]} [args]
   * @param {{ signal?: AbortSignal | null, timeoutMs?: number }} [options]
   */
  function run(job, args = [], { signal = null, timeoutMs = 0 } = {}) {
    if (closed) return Promise.reject(fileJobError(`${name} are closed: ${job} did not run.`, POOL_CLOSED, { job }));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const record = { id: (nextId += 1), job, args, resolve, reject, slot: null, settled: false, cleanup: () => {} };
      let timer = null;
      const onAbort = () => end(record, signal.reason);
      if (timeoutMs > 0) {
        const late = () => fileJobError(`${name}' ${job} did not finish within ${timeoutMs} ms.`, JOB_TIMEOUT, { job, timeoutMs });
        timer = setTimeout(() => end(record, late()), timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      record.cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      waiting.push(record);
      dispatch();
    });
  }

  /** How many workers there are, how many run a job, and how many jobs wait. */
  function state() {
    return { workers: slots.size, running: [...slots].filter((slot) => slot.job).length, waiting: waiting.length };
  }

  /** Ends every worker; every running and waiting job fails with vibe64_file_jobs_closed. */
  async function close() {
    closed = true;
    const pending = [...waiting, ...[...slots].map((slot) => slot.job).filter(Boolean)];
    for (const job of pending) end(job, fileJobError(`${name} were closed while ${job.job} ran.`, POOL_CLOSED, { job: job.job }));
    await Promise.all([...slots].map((slot) => slot.worker.terminate().catch(() => {})));
    slots.clear();
  }

  return Object.freeze({
    run,
    state,
    close
  });
}

// One pool per worker file in the process, shared by every bundled copy of this module (commandSpawner.js says why a
// release holds several copies).
const POOLS = Symbol.for("@local/vibe64-execution/fileJobs");
// readable-check: allow no-process-state - per-process: one pool per worker file, so the process holds at most its size of workers
const pools = globalThis[POOLS] ??= new Map();

/**
 * This process's pool of `workerUrl`, made on first use; a closed one is made again.
 * @param {URL} workerUrl
 * @param {{ size?: number, name?: string }} [options] used when the pool is made
 */
function fileJobPool(workerUrl, options = {}) {
  const key = String(workerUrl);
  let pool = pools.get(key);
  if (!pool) {
    const made = createFileJobPool(workerUrl, options);
    const close = () => {
      if (pools.get(key) === pool) pools.delete(key);
      return made.close();
    };
    pool = Object.freeze({
      run: made.run,
      state: made.state,
      close
    });
    pools.set(key, pool);
  }
  return pool;
}

/**
 * The worker side: answers each job its pool sends with the job of that name, one at a time as the pool sends them.
 * @param {Record<string, (...args: any[]) => unknown>} jobs
 */
function serveFileJobs(jobs) {
  if (isMainThread || !parentPort) throw new Error("serveFileJobs runs in a file job pool's worker.");
  parentPort.on("message", async ({ id, job, args }) => {
    let answer;
    try {
      if (!Object.hasOwn(jobs, job)) throw fileJobError(`This worker has no file job ${job}.`, UNKNOWN_JOB, { job });
      answer = { id, ok: true, value: await jobs[job](...args) };
    } catch (error) {
      answer = { id, ok: false, error: errorRecord(error) };
    }
    try {
      parentPort.postMessage(answer);
    } catch (error) {
      const refusal = fileJobError(`${job}'s answer cannot cross from its worker: ${error.message}`, ANSWER_UNCLONEABLE, { job });
      parentPort.postMessage({ id, ok: false, error: errorRecord(refusal) });
    }
  });
}

export {
  ANSWER_UNCLONEABLE, JOB_TIMEOUT, POOL_CLOSED, UNKNOWN_JOB, WORKER_FAILED,
  createFileJobPool, errorFrom, errorRecord, fileJobPool, serveFileJobs
};
