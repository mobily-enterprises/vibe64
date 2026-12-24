import { expect, it } from "vitest";
import {
  zenAccessTitle,
  zenCheckIsRunning,
  zenCheckProgress,
  zenCheckSummary
} from "../../packages/vibe64-accounts/src/client/lib/zenModelCheck.js";

const account = (check, mode) => ({ modelAccess: { ...(mode ? { mode } : {}), ...(check ? { check } : {}) } });

it("a Zen model check is running while it starts, runs or is being stopped", () => {
  for (const status of ["starting", "running", "cancelling"]) expect(zenCheckIsRunning(account({ status }))).toBe(true);
  for (const status of ["complete", "failed", "cancelled", "", undefined]) expect(zenCheckIsRunning(account({ status }))).toBe(false);
  expect(zenCheckIsRunning(account())).toBe(false);
  expect(zenCheckIsRunning(undefined)).toBe(false);
});

it("its progress is a percentage held between 0 and 100, and 0 when nothing is counted", () => {
  expect(zenCheckProgress(account({ status: "running", checked: 3, total: 12 }))).toBe(25);
  expect(zenCheckProgress(account({ status: "running", checked: 12, total: 12 }))).toBe(100);
  expect(zenCheckProgress(account({ status: "running", checked: 15, total: 12 }))).toBe(100);
  expect(zenCheckProgress(account({ status: "starting", checked: 0, total: 0 }))).toBe(0);
  expect(zenCheckProgress(account({ status: "starting", checked: 4 }))).toBe(0);
  expect(Number.isNaN(zenCheckProgress(account()))).toBe(false);
  expect(zenCheckProgress(account())).toBe(0);
});

it("the access title says what is running, else which Zen models are enabled", () => {
  expect(zenAccessTitle(account({ status: "running" }, "all"))).toBe("Checking Zen models…");
  expect(zenAccessTitle(account({ status: "starting" }))).toBe("Checking Zen models…");
  expect(zenAccessTitle(account({ status: "cancelling" }, "verified"))).toBe("Stopping model check…");
  expect(zenAccessTitle(account({ status: "complete", enabled: 4 }, "all"))).toBe("All current Zen models enabled");
  expect(zenAccessTitle(account({ status: "complete", enabled: 4 }, "verified"))).toBe("4 additional Zen models enabled");
  expect(zenAccessTitle(account({ status: "complete" }, "verified"))).toBe("0 additional Zen models enabled");
  expect(zenAccessTitle(account({ status: "complete" }, "recommended"))).toBe("Recommended Zen model only");
  expect(zenAccessTitle(account())).toBe("Recommended Zen model only");
});

it("the summary shows progress while it runs and the counts, with any message, once it ends", () => {
  expect(zenCheckSummary(account())).toBe("");
  expect(zenCheckSummary({})).toBe("");
  expect(zenCheckSummary(account({ status: "starting", total: 0 }))).toBe("Reading the current Zen catalogue");
  expect(zenCheckSummary(account({ status: "running", checked: 3, total: 12 }))).toBe("3 of 12 checked");
  expect(zenCheckSummary(account({ status: "running", checked: 3, total: 12, currentModelId: "big-pickle" })))
    .toBe("3 of 12 checked · Now checking big-pickle");
  expect(zenCheckSummary(account({ status: "complete", total: 10, checked: 9, enabled: 5, rejected: 2, retryable: 2 })))
    .toBe("5 enabled · 2 rejected · 2 could not be confirmed · 1 unchecked");
  expect(zenCheckSummary(account({ status: "complete", total: 10, checked: 9, enabled: 5, rejected: 2, retryable: 2, message: "Stopped early." })))
    .toBe("5 enabled · 2 rejected · 2 could not be confirmed · 1 unchecked. Stopped early.");
  expect(zenCheckSummary(account({ status: "complete", total: 3, checked: 7 })))
    .toBe("0 enabled · 0 rejected · 0 could not be confirmed · 0 unchecked");
});
