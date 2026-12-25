import { reactive, ref } from "vue";
import { expect, it, vi } from "vitest";
import { useVibe64TemporaryAiNewTask } from "../../src/composables/useVibe64TemporaryAiNewTask.js";

// Quality pass, 25 Dec 2026: pressing "New temporary AI task" twice in a session whose Main chat is empty created two chats.
function flow({ mainHasMessages = false } = {}) {
  const gate = { release: null };
  const createTask = vi.fn(() => new Promise((resolve) => { gate.release = resolve; }));
  const props = reactive({ mainHasMessages, projectSlug: "shop", sessionId: "s-1" });
  const task = useVibe64TemporaryAiNewTask({
    props, temporary: { activeTask: ref(null), createTask }, selectionRevision: ref(0), selectMainChat: vi.fn()
  });
  return { createTask, gate, task };
}

it("creates one chat for a double press, and the next press after it finishes creates another", async () => {
  const { createTask, gate, task } = flow();
  const first = task.openNewTask();
  const second = task.openNewTask();
  expect(createTask).toHaveBeenCalledTimes(1);
  expect(task.creatingTask.value).toBe(true);
  gate.release();
  await Promise.all([first, second]);
  expect(task.creatingTask.value).toBe(false);
  const third = task.openNewTask();
  gate.release();
  await third;
  expect(createTask).toHaveBeenCalledTimes(2);
});
