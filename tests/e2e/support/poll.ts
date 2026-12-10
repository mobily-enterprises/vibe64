import { expect } from "@playwright/test";

/**
 * expect.poll that rechecks every 25 ms instead of Playwright's back-off (100, 250, 500 then 1000 ms), which can leave a
 * test waiting up to a second after the value it polls for is already there. The timeout is unchanged.
 */
export function poll<T>(read: () => T | Promise<T>, options: { message?: string; timeout?: number } = {}) {
  return expect.poll(read, { intervals: [25], ...options });
}
