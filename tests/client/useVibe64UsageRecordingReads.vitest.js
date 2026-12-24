// A recording in Usage: its requests are followed every 5 seconds while it runs, read once more when it stops, read
// newest first only when it was opened live, searched after a short pause in typing, and nothing keeps polling or
// waiting once the view is gone. Run on fake timers, through a real component, over reads that only record their calls.
import { computed, createRenderer, nextTick, reactive, ref, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SEARCH_DELAY_MS } from "../../packages/vibe64-system-graph/src/client/usage/usageModel.js";
import { useVibe64UsageRecordingReads } from "../../packages/vibe64-system-graph/src/client/usage/useVibe64UsageRecordingReads.js";

const LIVE_REFRESH_MS = 5000;
const RECORDING = "rec_aaaaaaaaaaaaaaaaaaaa";
const listing = (state) => ({ recordings: [{ id: RECORDING, state }] });
const filter = (values = {}) => ({ recordingId: RECORDING, q: "", includeEmpty: false, newestFirst: false, ...values });

function fakeRead() {
  return { data: shallowRef(null), loading: ref(false), error: ref(""), run: vi.fn(async () => null) };
}

const apps = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.useRealTimers();
});

// The reads every call of which is recorded, and the view's props, as the Usage view gives them.
function mountReads({ recordings = null } = {}) {
  const usage = {
    recordings: fakeRead(),
    targets: fakeRead(),
    requests: { ...fakeRead(), refresh: vi.fn(async () => null), more: vi.fn() },
    result: fakeRead()
  };
  usage.recordings.data.value = recordings;
  const props = reactive({
    active: true, sessionId: "s1", snapshotKey: "scan-1",
    state: { mode: "recording", recording: RECORDING, request: "", interaction: "", subsystem: "" }
  });
  const update = vi.fn();
  let reads;
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({
    setup() {
      reads = useVibe64UsageRecordingReads({ props, usage, mode: computed(() => "recording"), pickerOpen: ref(false), update, closePanel: vi.fn() });
      return () => null;
    }
  });
  app.mount({});
  apps.push(app);
  const clear = () => { for (const mock of [usage.recordings.run, usage.targets.run, usage.requests.run, usage.requests.refresh]) mock.mockClear(); };
  return { app, clear, props, reads, update, usage };
}

describe("following a live recording", () => {
  it("opens a recording that runs newest first, polls it every 5 seconds, and reads once more when it stops", async () => {
    const { clear, usage } = mountReads();
    expect(usage.recordings.run).toHaveBeenCalledTimes(1);
    expect(usage.requests.run).not.toHaveBeenCalled();

    usage.recordings.data.value = listing("recording");
    await nextTick();
    expect(usage.requests.run).toHaveBeenLastCalledWith(filter({ newestFirst: true }));

    clear();
    vi.advanceTimersByTime(LIVE_REFRESH_MS - 1);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length]).toEqual([0, 0]);
    vi.advanceTimersByTime(1);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length]).toEqual([1, 1]);
    expect(usage.requests.refresh).toHaveBeenLastCalledWith(filter({ newestFirst: true }));
    vi.advanceTimersByTime(LIVE_REFRESH_MS);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length]).toEqual([2, 2]);

    // Stopping reads the requests once more, so the last ones are listed, and ends the polling.
    clear();
    usage.recordings.data.value = listing("stopped");
    await nextTick();
    expect(usage.requests.refresh).toHaveBeenCalledTimes(1);
    expect(usage.requests.refresh).toHaveBeenLastCalledWith(filter({ newestFirst: true }));
    clear();
    vi.advanceTimersByTime(LIVE_REFRESH_MS * 4);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length, usage.requests.run.mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("follows a recording that is stopping as it follows one that is recording, and reads a stopped one oldest first without polling", async () => {
    const stopping = mountReads();
    stopping.usage.recordings.data.value = listing("stopping");
    await nextTick();
    stopping.clear();
    vi.advanceTimersByTime(LIVE_REFRESH_MS);
    expect(stopping.usage.requests.refresh).toHaveBeenCalledTimes(1);

    const stopped = mountReads();
    stopped.usage.recordings.data.value = listing("stopped");
    await nextTick();
    expect(stopped.usage.requests.run).toHaveBeenLastCalledWith(filter({ newestFirst: false }));
    stopped.clear();
    vi.advanceTimersByTime(LIVE_REFRESH_MS * 4);
    expect([stopped.usage.recordings.run.mock.calls.length, stopped.usage.requests.refresh.mock.calls.length]).toEqual([0, 0]);
  });

  it("stops polling when the view is gone", async () => {
    const { app, clear, usage } = mountReads();
    usage.recordings.data.value = listing("recording");
    await nextTick();
    vi.advanceTimersByTime(LIVE_REFRESH_MS);
    expect(usage.requests.refresh).toHaveBeenCalledTimes(1);

    clear();
    app.unmount();
    apps.splice(apps.indexOf(app), 1);
    vi.advanceTimersByTime(LIVE_REFRESH_MS * 4);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length]).toEqual([0, 0]);
  });

  it("does not poll while the view is not the one showing", async () => {
    const { clear, props, usage } = mountReads();
    usage.recordings.data.value = listing("recording");
    await nextTick();
    props.active = false;
    await nextTick();
    clear();
    vi.advanceTimersByTime(LIVE_REFRESH_MS * 4);
    expect([usage.recordings.run.mock.calls.length, usage.requests.refresh.mock.calls.length]).toEqual([0, 0]);
  });
});

describe("searching a recording's requests", () => {
  it("reads once, after the typing has paused for the search delay, with the trimmed words", async () => {
    const { clear, reads, usage } = mountReads({ recordings: listing("stopped") });
    await nextTick();
    clear();

    reads.recordingHandlers["update:search"]("ab");
    await nextTick();
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(usage.requests.run).not.toHaveBeenCalled();
    // More typing starts the pause again.
    reads.recordingHandlers["update:search"]("abc ");
    await nextTick();
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(usage.requests.run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(usage.requests.run).toHaveBeenCalledTimes(1);
    expect(usage.requests.run).toHaveBeenLastCalledWith(filter({ q: "abc" }));
  });

  it("reads nothing for a search typed just before the view is gone", async () => {
    const { app, clear, reads, usage } = mountReads({ recordings: listing("stopped") });
    await nextTick();
    clear();
    reads.recordingHandlers["update:search"]("abc");
    await nextTick();

    app.unmount();
    apps.splice(apps.indexOf(app), 1);
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(usage.requests.run).not.toHaveBeenCalled();
  });
});

describe("choosing a recording", () => {
  it("opens the first recording when the one in the address is not in the list", async () => {
    const { props, update, usage } = mountReads();
    props.state.recording = "rec_gone";
    usage.recordings.data.value = listing("stopped");
    await nextTick();
    expect(update).toHaveBeenCalledWith({ recording: RECORDING, request: "", interaction: "", subsystem: "" });
  });
});
