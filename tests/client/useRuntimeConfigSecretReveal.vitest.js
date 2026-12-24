import { describe, expect, it, vi } from "vitest";

import {
  useRuntimeConfigSecretReveal
} from "../../src/composables/useRuntimeConfigSecretReveal.js";

// A reveal whose answer the test gives when it chooses.
function heldReveals() {
  const held = [];
  const revealValue = vi.fn(() => {
    const answer = Promise.withResolvers();
    held.push(answer);
    return answer.promise;
  });
  return { held, revealValue };
}

// A reveal read as Env reads it, through JSKIT's useCommand: a call while an earlier read is unsettled sends nothing and
// answers null at once.
function oneReadAtATime() {
  const held = [];
  let reading = false;
  const revealValue = vi.fn(() => {
    if (reading) return null;
    reading = true;
    const answer = Promise.withResolvers();
    held.push(answer);
    return answer.promise.finally(() => { reading = false; });
  });
  return { held, revealValue };
}

describe("runtime config secret reveal", () => {
  it("tracks loading and revealed values by secret key", async () => {
    let finishReveal;
    const revealValue = vi.fn(() => new Promise((resolve) => {
      finishReveal = resolve;
    }));
    const reveal = useRuntimeConfigSecretReveal({ revealValue });
    const pending = reveal.revealSecret({ key: "DB_PASSWORD", secret: true });

    expect(reveal.secretRevealBusyKey.value).toBe("DB_PASSWORD");
    finishReveal("private");
    await expect(pending).resolves.toBe(true);
    expect(reveal.secretRevealBusyKey.value).toBe("");
    expect(reveal.revealedSecrets.value).toEqual({ DB_PASSWORD: "private" });

    expect(reveal.hideSecret("DB_PASSWORD")).toBe(true);
    expect(reveal.revealedSecrets.value).toEqual({});
  });

  it.each([null, undefined])("reveals nothing when the read answers %s", async (answer) => {
    const reveal = useRuntimeConfigSecretReveal({ revealValue: vi.fn(async () => answer) });

    await expect(reveal.revealSecret("API_KEY")).resolves.toBe(false);
    expect(reveal.revealedSecrets.value).toEqual({});
    expect(reveal.secretRevealBusyKey.value).toBe("");
  });

  it("refuses a second reveal while one is read, and reads it once", async () => {
    const { held, revealValue } = heldReveals();
    const reveal = useRuntimeConfigSecretReveal({ revealValue });
    const first = reveal.revealSecret("API_KEY");

    const second = reveal.revealSecret("DB_PASSWORD");
    expect(revealValue).toHaveBeenCalledTimes(1);
    await expect(second).resolves.toBe(false);
    held[0].resolve("key");
    await expect(first).resolves.toBe(true);
    expect(reveal.revealedSecrets.value).toEqual({ API_KEY: "key" });
  });

  it("frees Reveal again when the read fails", async () => {
    const { held, revealValue } = heldReveals();
    const reveal = useRuntimeConfigSecretReveal({ revealValue });
    const pending = reveal.revealSecret("API_KEY");

    held[0].reject(new Error("refused"));
    await expect(pending).rejects.toThrow("refused");
    expect(reveal.secretRevealBusyKey.value).toBe("");
    expect(reveal.revealedSecrets.value).toEqual({});
  });

  it("clears every revealed value", async () => {
    const reveal = useRuntimeConfigSecretReveal({ revealValue: vi.fn(async (key) => `${key}-value`) });
    await reveal.revealSecret("API_KEY");
    await reveal.revealSecret("DB_PASSWORD");
    expect(reveal.revealedSecrets.value).toEqual({ API_KEY: "API_KEY-value", DB_PASSWORD: "DB_PASSWORD-value" });

    reveal.clearRevealedSecrets();
    expect(reveal.revealedSecrets.value).toEqual({});
  });

  // Env clears its revealed values when the project or session changes and before each reload: a read still in flight
  // then belongs to the Env that was left, and its answer must not show beside the next one's row of the same name. The
  // reveal action is a command that runs once at a time (oneReadAtATime), so the next reveal waits for the left read.
  it.each([
    ["answers", (read) => read.resolve("the left Env's value")],
    ["fails", (read) => read.reject(new Error("The left session is archived."))]
  ])("drops a reveal still read when the values were cleared, and reveals the next once that read %s", async (_end, end) => {
    const { held, revealValue } = oneReadAtATime();
    const reveal = useRuntimeConfigSecretReveal({ revealValue });
    const left = reveal.revealSecret("DATABASE_URL");

    reveal.clearRevealedSecrets();
    expect(reveal.secretRevealBusyKey.value).toBe("");
    const next = reveal.revealSecret("DATABASE_URL");
    expect(reveal.secretRevealBusyKey.value).toBe("DATABASE_URL");
    expect(revealValue).toHaveBeenCalledTimes(1);

    end(held[0]);
    await expect(left).resolves.toBe(false);
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(reveal.revealedSecrets.value).toEqual({});
    expect(reveal.secretRevealBusyKey.value).toBe("DATABASE_URL");

    held[1].resolve("this Env's value");
    await expect(next).resolves.toBe(true);
    expect(revealValue.mock.results.map(({ value }) => value === null)).toEqual([false, false]);
    expect(reveal.revealedSecrets.value).toEqual({ DATABASE_URL: "this Env's value" });
    expect(reveal.secretRevealBusyKey.value).toBe("");
  });

  it("tells the read whether its Env was left, and a reveal waiting for a left read drops out at the next clear", async () => {
    const { held, revealValue } = oneReadAtATime();
    const reveal = useRuntimeConfigSecretReveal({ revealValue });
    const left = reveal.revealSecret("API_KEY");
    const [, , { isLeft }] = revealValue.mock.calls[0];
    expect(isLeft()).toBe(false);

    reveal.clearRevealedSecrets();
    expect(isLeft()).toBe(true);
    const waiting = reveal.revealSecret("API_KEY");
    reveal.clearRevealedSecrets();
    const last = reveal.revealSecret("DB_PASSWORD");

    held[0].resolve("old");
    await expect(left).resolves.toBe(false);
    await expect(waiting).resolves.toBe(false);
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(revealValue.mock.calls.map(([key]) => key)).toEqual(["API_KEY", "DB_PASSWORD"]);
    held[1].resolve("new");
    await expect(last).resolves.toBe(true);
    expect(reveal.revealedSecrets.value).toEqual({ DB_PASSWORD: "new" });
  });
});
