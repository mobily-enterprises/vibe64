import { createRenderer, nextTick, ref } from "vue";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VIBE64_ASSISTANT_VIEWER_KEY } from "../../src/lib/vibe64AssistantHost.js";

const harness = vi.hoisted(() => ({ command: null, options: null }));
// Only command placement/admission is a bounded harness. Reads run through the
// original resource, real Vue Query observers, cancellation and HTTP client.
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand(options) {
    harness.options = options;
    return { run: context => harness.command(
      options.buildCommandOptions(null, { context }).path,
      options.buildRawPayload(null, { context })
    ) };
  }
}));
import { useVibe64LearningCourses } from "../../src/composables/useVibe64LearningCourses.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const selection = { courseId: "getting-started", release: "0.1.7", lessonCode: "V64-START-00", expectedRevision: 4 };
const originalClient = getHttpWebClient();
let app, queryClient, viewer, open, courses, read;
const flush = async () => { await nextTick(); await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
const progress = learnerId => ({ ok: true, available: true, learnerId, sessions: [], revision: 4, history: [] });
function mount(options = {}) {
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() { courses = useVibe64LearningCourses({ active: open, ...options }); return () => null; } });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  app.use(VueQueryPlugin, { queryClient }); app.provide(VIBE64_ASSISTANT_VIEWER_KEY, viewer); app.mount({});
}
beforeEach(async () => {
  harness.command = vi.fn(async () => ({ ok: true, available: true, active: { attemptId: A }, revision: 5 }));
  viewer = ref({ actorKey: "owner" });
  open = ref(true);
  read = vi.fn(async path => path.endsWith("/learning") ? progress(`learner-${viewer.value.actorKey}`) : { ok: true, courses: [] });
  // Starts and resumes are posted through the HTTP client, answered here by the command harness.
  configureHttpWebClient({ request: (path, options = {}) => options.method === "POST"
    ? harness.command(path, options.body) : read(path, options) });
  mount();
  await flush();
});
afterEach(() => { vi.useRealTimers(); app.unmount(); queryClient.clear(); configureHttpWebClient(originalClient); });

it("reads actor-scoped resources while Learning is open, without requiring a project", async () => {
  expect(courses.active.value).toBe(true);
  expect(courses.learnerId.value).toBe("learner-owner");
  // The official catalogue is read only while Learning is open, beside the installed courses.
  expect(read.mock.calls.map(([path]) => path)).toEqual(["/api/vibe64/training/courses", "/api/vibe64/training/learning", "/api/vibe64/training/available"]);
  expect(courses.learningResource.data.value.learnerId).toBe("learner-owner");
});

it("makes no request while Learning is closed, and reads the courses and saved lessons once it opens", async () => {
  app.unmount(); queryClient.clear(); read.mockClear();
  open.value = false;
  mount();
  await flush();
  expect(read).not.toHaveBeenCalled();
  expect(courses.learningResource.data.value).toBeNull();
  open.value = true; await flush();
  expect([...new Set(read.mock.calls.map(([path]) => path))].sort()).toEqual(["/api/vibe64/training/available", "/api/vibe64/training/courses", "/api/vibe64/training/learning"]);
  expect(courses.learnerId.value).toBe("learner-owner");
});

it("hides old progress synchronously on account change and sign-out using real query observers", async () => {
  const member = Promise.withResolvers();
  read.mockImplementation(path => path.endsWith("/learning") ? member.promise : Promise.resolve({ ok: true, courses: [] }));
  viewer.value = { actorKey: "member" };
  expect(courses.learningResource.data.value).toBeNull();
  expect(courses.learningResource.query.data.value).toBeNull();
  expect(courses.learnerId.value).toBe("");
  await flush();
  member.resolve(progress("learner-member")); await flush();
  expect(courses.learnerId.value).toBe("learner-member");
  viewer.value = null;
  expect(courses.learningResource.data.value).toBeNull();
  const count = read.mock.calls.length;
  await courses.refresh(); await courses.learningResource.reload();
  await courses.learningResource.query.refetch({ cancelRefetch: false });
  expect(read).toHaveBeenCalledTimes(count);
  await expect(courses.startLesson(selection)).rejects.toThrow("read your saved lessons");
});

it("masks revoked progress, while a transient read error retains this actor's saved state", async () => {
  read.mockRejectedValueOnce(Object.assign(new Error("offline"), { status: 503 }));
  await courses.learningResource.reload();
  expect(courses.learningResource.data.value.learnerId).toBe("learner-owner");
  read.mockRejectedValueOnce(Object.assign(new Error("denied"), { status: 403 }));
  await courses.learningResource.reload();
  expect(courses.learningResource.data.value).toBeNull();
  expect(courses.learningResource.query.data.value).toBeNull();
  expect(courses.learnerId.value).toBe("");
  await expect(courses.resumeLesson(A)).rejects.toThrow("read your saved lessons");
});

it("starts through the original action alone and returns the actual attempt", async () => {
  const outcome = await courses.startLesson(selection);
  const [[path, body]] = harness.command.mock.calls;
  expect(harness.command).toHaveBeenCalledTimes(1);
  expect(path).toBe("/api/vibe64/training/lessons/start");
  expect(body).toEqual({ ...selection, requestId: outcome.requestId });
  expect(body.requestId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
  expect(outcome).toMatchObject({ attemptId: A, learnerId: "learner-owner", current: true, ended: false });
  expect(courses.startRetry.value).toBeNull();
});

it("retains exact start identity and inputs across an uncertain result without admitting changed intent", async () => {
  harness.command.mockRejectedValueOnce(new Error("ack lost"));
  await expect(courses.startLesson(selection)).rejects.toThrow("ack lost");
  const first = harness.command.mock.calls[0][1];
  expect(courses.startRetry.value).toEqual(selection);
  await expect(courses.startLesson({ ...selection, lessonCode: "V64-START-01" })).rejects.toThrow("Retry that same lesson");
  expect(harness.command).toHaveBeenCalledTimes(1);
  await courses.startLesson(courses.startRetry.value);
  expect(harness.command.mock.calls[1][1]).toEqual(first);
  expect(courses.startRetry.value).toBeNull();
});

// A start or resume prepares the practice project, which can outlast the hosted edge's minute.
it("repeats a held start and a held resume with the same request until the saved attempt is confirmed", async () => {
  harness.command.mockResolvedValueOnce({ ok: true, preparing: true, requestId: "held", waitingFor: "preparing" });
  await expect(courses.startLesson(selection)).resolves.toMatchObject({ attemptId: A, current: true });
  expect(harness.command).toHaveBeenCalledTimes(2);
  expect(harness.command.mock.calls[1], "the repeat names the same start").toEqual(harness.command.mock.calls[0]);
  harness.command.mockClear();
  harness.command.mockResolvedValueOnce({ ok: true, preparing: true, attemptId: A, waitingFor: "preparing" });
  await expect(courses.resumeLesson(A)).resolves.toMatchObject({ attemptId: A, current: true });
  expect(harness.command.mock.calls).toEqual([[`/api/vibe64/training/attempts/${A}/resume`, {}], [`/api/vibe64/training/attempts/${A}/resume`, {}]]);
});

it.each([0, 502, 504])("repeats a start whose answer was lost with status %s, and never shows that failure", async (status) => {
  harness.command.mockRejectedValueOnce(Object.assign(new Error(`Request failed with status ${status}.`), { status }));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const starting = courses.startLesson(selection);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(starting).resolves.toMatchObject({ attemptId: A });
  expect(harness.command).toHaveBeenCalledTimes(2);
  expect(harness.command.mock.calls[1]).toEqual(harness.command.mock.calls[0]);
});

it("words a start refusal the server did not word, never showing its status", async () => {
  harness.command.mockRejectedValueOnce(Object.assign(new Error("Request failed with status 404."), { status: 404 }));
  await expect(courses.startLesson(selection)).rejects.toThrow("The lesson request was not confirmed. Retry the same request");
  expect(courses.startRetry.value, "the same start can be retried").toMatchObject(selection);
});

it("retains exact retry when the start response is not a confirmed saved attempt", async () => {
  harness.command.mockResolvedValueOnce({ ok: false });
  await expect(courses.startLesson(selection)).rejects.toThrow("did not return a confirmed saved attempt");
  expect(courses.startRetry.value).toEqual(selection);
});

it("reports the ended original replay, not an unrelated active successor returned beside it", async () => {
  harness.command.mockResolvedValueOnce({ ok: true, available: true,
    attempt: { attemptId: A, ended: { reason: "discarded" } }, active: { attemptId: B } });
  const outcome = await courses.startLesson(selection);
  expect(outcome).toMatchObject({ attemptId: A, ended: true });
  expect(harness.command).toHaveBeenCalledTimes(1);
});

it.each(["closed", "actor"])("keeps an admitted start truthful but not current after Learning is %s", async change => {
  const admitted = Promise.withResolvers(); harness.command.mockReturnValueOnce(admitted.promise);
  const pending = courses.startLesson(selection);
  if (change === "closed") open.value = false;
  if (change === "actor") viewer.value = { actorKey: "member" };
  admitted.resolve({ ok: true, available: true, active: { attemptId: A } });
  const outcome = await pending;
  expect(outcome).toMatchObject({ attemptId: A, current: false });
  expect(harness.command).toHaveBeenCalledTimes(1);
});

it("hands a confirmed start over before the progress reread, which only another person or revoked access then makes not current", async () => {
  const order = [];
  read.mockImplementation(async path => { if (path.endsWith("/learning")) order.push("reread"); return path.endsWith("/learning") ? progress("learner-owner") : { ok: true, courses: [] }; });
  const onAdmitted = vi.fn(attemptId => { order.push(`admitted ${attemptId}`); open.value = false; });
  const outcome = await courses.startLesson(selection, { onAdmitted });
  expect(order).toEqual([`admitted ${A}`, "reread"]);
  expect(outcome, "Courses closing for the start keeps it current").toMatchObject({ attemptId: A, current: true });
  open.value = true; await flush();
  read.mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 403 }));
  expect(await courses.resumeLesson(A, { onAdmitted: () => { open.value = false; } })).toMatchObject({ attemptId: A, current: false });
});

it("does not hand over a start admitted after Learning closed", async () => {
  const admitted = Promise.withResolvers(); harness.command.mockReturnValueOnce(admitted.promise);
  const onAdmitted = vi.fn();
  const pending = courses.startLesson(selection, { onAdmitted });
  open.value = false;
  admitted.resolve({ ok: true, available: true, active: { attemptId: A } });
  expect(await pending).toMatchObject({ attemptId: A, current: false });
  expect(onAdmitted).not.toHaveBeenCalled();
});

it("resumes only the exact requested attempt", async () => {
  const outcome = await courses.resumeLesson(A);
  expect(harness.command.mock.calls[0]).toEqual([`/api/vibe64/training/attempts/${A}/resume`, {}]);
  expect(outcome).toMatchObject({ attemptId: A, current: true });
  harness.command.mockResolvedValueOnce({ ok: true, available: true, active: { attemptId: B } });
  await expect(courses.resumeLesson(A)).rejects.toThrow("requested attempt");
  expect(harness.command).toHaveBeenCalledTimes(2);
});

it("clears the retry when a different lesson in progress refuses the start, then starts again with archiveCurrent", async () => {
  harness.command.mockRejectedValueOnce(Object.assign(new Error("Another lesson is in progress."), { code: "VIBE64_TRAINING_LESSON_IN_PROGRESS" }));
  await expect(courses.startLesson(selection)).rejects.toMatchObject({ code: "VIBE64_TRAINING_LESSON_IN_PROGRESS" });
  expect(courses.startRetry.value, "a definite refusal leaves nothing to retry").toBeNull();
  const outcome = await courses.startLesson({ ...selection, archiveCurrent: true });
  const [, body] = harness.command.mock.calls[1];
  expect(body).toEqual({ ...selection, archiveCurrent: true, requestId: outcome.requestId });
  expect(body.requestId, "a new start, not a replay").not.toBe(harness.command.mock.calls[0][1].requestId);
  expect(courses.continueLesson, "Continue lesson is gone").toBeUndefined();
});

it("clears the retry after any refusal the server words, rereading the saved lessons so the next start carries their revision", async () => {
  // Another tab moved the saved lessons on: the server refuses the stale revision before recording the request.
  harness.command.mockRejectedValueOnce(Object.assign(new Error("Learning state changed. Read the current revision and resume or retry the same request."),
    { code: "VIBE64_TRAINING_STATE_REVISION_CONFLICT", status: 409 }));
  read.mockImplementation(async path => path.endsWith("/learning") ? { ...progress("learner-owner"), revision: 6 } : { ok: true, courses: [] });
  await expect(courses.startLesson(selection)).rejects.toMatchObject({ code: "VIBE64_TRAINING_STATE_REVISION_CONFLICT" });
  expect(courses.startRetry.value, "a worded refusal leaves nothing to retry").toBeNull();
  expect(courses.learningResource.data.value.revision, "the saved lessons are reread").toBe(6);
  const outcome = await courses.startLesson({ ...selection, expectedRevision: courses.learningResource.data.value.revision });
  const [, body] = harness.command.mock.calls[1];
  expect(body).toEqual({ ...selection, expectedRevision: 6, requestId: outcome.requestId });
  expect(body.requestId, "a new start, not a replay").not.toBe(harness.command.mock.calls[0][1].requestId);
});

it("never overlaps another UI operation and retains the exact start retry", async () => {
  const admitted = Promise.withResolvers(); harness.command.mockReturnValueOnce(admitted.promise);
  const pending = courses.startLesson(selection); await flush();
  expect(await courses.resumeLesson(B)).toBeNull();
  expect(harness.command).toHaveBeenCalledTimes(1);
  admitted.reject(new Error("acknowledgement lost"));
  await expect(pending).rejects.toThrow("acknowledgement lost");
  expect(courses.startRetry.value).toEqual(selection);
  await courses.startLesson(courses.startRetry.value);
  expect(harness.command.mock.calls[1][1]).toEqual(harness.command.mock.calls[0][1]);
});

it("reports a start in flight as starting, offering its exact retry only after it settles unconfirmed", async () => {
  const admitted = Promise.withResolvers(); harness.command.mockReturnValueOnce(admitted.promise);
  const pending = courses.startLesson(selection); await flush();
  expect(courses.starting.value).toBe(true);
  expect(courses.startRetry.value).toBeNull();
  admitted.reject(new Error("ack lost"));
  await expect(pending).rejects.toThrow("ack lost");
  expect(courses.starting.value).toBe(false);
  expect(courses.startRetry.value).toEqual(selection);
  await courses.startLesson(courses.startRetry.value);
  expect(courses.startRetry.value).toBeNull();
});

it("reports an admitted start as not current after the fresh progress read revokes access", async () => {
  read.mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 403 }));
  const outcome = await courses.startLesson(selection);
  expect(outcome).toMatchObject({ attemptId: A, current: false });
  expect(courses.learningResource.data.value).toBeNull();
});

it("fences requests while Learning is closed and makes them again once it opens", async () => {
  open.value = false; await flush();
  expect(courses.active.value).toBe(false);
  await expect(courses.startLesson(selection)).rejects.toThrow("Open Courses");
  expect(harness.command).not.toHaveBeenCalled();
  open.value = true; await flush();
  const outcome = await courses.startLesson(selection);
  expect(outcome).toMatchObject({ attemptId: A, current: true });
  expect(harness.command.mock.calls.map(([path]) => path)).toEqual(["/api/vibe64/training/lessons/start"]);
});


// A host's own saved lessons beside the courses: its read is made through the
// same original actor-tagged resource (hostRead) and a lesson it lists resumes
// through original Resume only while that read still shows it (savedIn).
let host;
async function mountHostSaved(saved = B) {
  app.unmount(); queryClient.clear();
  const enabled = ref(true);
  read.mockImplementation(async path => path === "/api/host/saved"
    ? { ok: true, active: { attemptId: saved } }
    : path.endsWith("/learning") ? progress(`learner-${viewer.value.actorKey}`) : { ok: true, courses: [] });
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ setup() {
      courses = useVibe64LearningCourses({ active: open });
      const resource = courses.hostRead("host-saved", "/api/host/saved", enabled);
      const attempt = () => resource.data.value?.ok === true ? resource.data.value.active?.attemptId || "" : "";
      host = { resource, attempt, savedIn: attemptId => ({ current: () => attempt() === attemptId && !resource.loadError.value,
        reload: () => resource.reload() }) };
      return () => null;
    } });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  app.use(VueQueryPlugin, { queryClient }); app.provide(VIBE64_ASSISTANT_VIEWER_KEY, viewer); app.mount({});
  await flush(); return enabled;
}
const resumeSaved = attemptId => courses.resumeLesson(attemptId, { savedIn: host.savedIn(attemptId) });

it("resumes only a lesson the host's own read still shows, through original Resume", async () => {
  await mountHostSaved();
  const normal = JSON.parse(JSON.stringify(courses.learningResource.data.value));
  harness.command.mockResolvedValueOnce({ ok: true, available: true, active: { attemptId: B } });
  const outcome = await resumeSaved(B);
  expect(harness.command.mock.calls).toEqual([[`/api/vibe64/training/attempts/${B}/resume`, {}]]);
  expect(outcome).toMatchObject({ attemptId: B, current: true, ended: false });
  expect(courses.learningResource.data.value).toEqual(normal);
  await expect(resumeSaved(A)).rejects.toThrow("exact saved lesson");
  expect(harness.command).toHaveBeenCalledTimes(1);
});

it("masks a host read immediately when it is disabled and refuses its Resume without effects", async () => {
  const enabled = await mountHostSaved();
  const hostReads = () => read.mock.calls.filter(([path]) => path === "/api/host/saved").length;
  const count = hostReads();
  enabled.value = false;
  expect(host.resource.data.value).toBeNull(); expect(host.attempt()).toBe("");
  await host.resource.reload(); await host.resource.query.refetch(); await courses.refresh();
  expect(hostReads()).toBe(count);
  await expect(resumeSaved(B)).rejects.toThrow("exact saved lesson");
  expect(harness.command).not.toHaveBeenCalled();
});

it.each(["disabled", "actor", "attempt"])("keeps a saved Resume admitted but not current when the host read is %s", async change => {
  const enabled = await mountHostSaved(); const admitted = Promise.withResolvers();
  harness.command.mockReturnValueOnce(admitted.promise); const pending = resumeSaved(B);
  if (change === "disabled") enabled.value = false;
  if (change === "actor") viewer.value = { actorKey: "another-owner" };
  if (change === "attempt") {
    read.mockImplementation(async path => path === "/api/host/saved" ? { ok: true, active: { attemptId: A } }
      : path.endsWith("/learning") ? progress("learner-owner") : { ok: true, courses: [] });
    await host.resource.reload();
  }
  admitted.resolve({ ok: true, available: true, active: { attemptId: B } });
  expect(await pending).toMatchObject({ attemptId: B, current: false });
  expect(harness.command).toHaveBeenCalledTimes(1);
});

it("retries an uncertain saved Resume exactly and reports it not current after the host read is revoked", async () => {
  await mountHostSaved();
  harness.command.mockRejectedValueOnce(new Error("Resume acknowledgement lost"));
  await expect(resumeSaved(B)).rejects.toThrow("Resume acknowledgement lost");
  read.mockImplementation(async path => {
    if (path === "/api/host/saved") throw Object.assign(new Error("owner revoked"), { status: 403 });
    return path.endsWith("/learning") ? progress("learner-owner") : { ok: true, courses: [] };
  });
  harness.command.mockResolvedValueOnce({ ok: true, available: true, active: { attemptId: B } });
  const outcome = await resumeSaved(B);
  expect(outcome).toMatchObject({ attemptId: B, current: false });
  expect(harness.command.mock.calls[1]).toEqual(harness.command.mock.calls[0]);
  expect(host.attempt()).toBe("");
});

it("rereads a host read with the courses when Learning reopens without reload", async () => {
  await mountHostSaved();
  open.value = false; await flush();
  read.mockImplementation(async path => path === "/api/host/saved" ? { ok: true, active: { attemptId: A } }
    : path.endsWith("/learning") ? progress("learner-owner") : { ok: true, courses: [] });
  read.mockClear();
  open.value = true; await flush();
  expect(host.attempt()).toBe(A);
  expect(read.mock.calls.filter(([path]) => path === "/api/host/saved")).toHaveLength(1);
  expect(harness.command).not.toHaveBeenCalled();
});
