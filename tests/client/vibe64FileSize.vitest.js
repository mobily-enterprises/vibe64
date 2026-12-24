// A file size for people: whole bytes, then KiB, MiB and GiB with one decimal, switching exactly at each 1024 step.
import { describe, expect, it } from "vitest";
import { formatFileSize } from "../../src/lib/vibe64FileSize.js";

describe("formatFileSize", () => {
  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [1024, "1.0 KiB"],
    [1536, "1.5 KiB"],
    [1024 ** 2 - 1, "1024.0 KiB"],
    [1024 ** 2, "1.0 MiB"],
    [1.5 * 1024 ** 2, "1.5 MiB"],
    [1024 ** 3, "1.0 GiB"],
    [3 * 1024 ** 3, "3.0 GiB"],
    [-5, "0 B"],
    ["x", "0 B"],
    [undefined, "0 B"]
  ])("%s is %s", (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });
});
