// How the Packages page words what a person reads as the proof of a publish, and where it links them: the public
// page of a published version (only on a registry that really has one), the one-line proof, how long ago, and each
// release step's name.
import { expect, it } from "vitest";

import {
  destinationAccent,
  destinationIcon,
  hostOf,
  packageLabeller,
  proofLine,
  publicPageUrl,
  relativeTime,
  shortCommit,
  statusInfo,
  stepLabel
} from "../../packages/vibe64-publishing/src/client/publishFormat.js";

it("a published npm version links to npmjs.com only on npm's own registry, never on another or a lookalike host", () => {
  const link = (settings) => publicPageUrl("npm", { package: "@acme/sdk", version: "1.2.0", settings });
  expect(link(undefined)).toBe("https://www.npmjs.com/package/@acme/sdk/v/1.2.0");
  expect(link({ registry: "https://registry.npmjs.org/" })).toBe("https://www.npmjs.com/package/@acme/sdk/v/1.2.0");
  expect(link({ registry: "https://npmjs.org" })).toBe("https://www.npmjs.com/package/@acme/sdk/v/1.2.0");
  expect(publicPageUrl("npm", { package: "sdk", settings: {} })).toBe("https://www.npmjs.com/package/sdk");
  for (const registry of [
    "http://127.0.0.1:4873/",
    "https://registry.example.com/npm/",
    "https://evilnpmjs.org/",
    "https://registry.npmjs.org.evil.example/",
    "https://evil.example/registry.npmjs.org/"
  ]) {
    expect(link({ registry }), registry).toBe("");
  }
});

it("a published PyPI version links to its own index's project page, and any other destination has no link", () => {
  expect(publicPageUrl("pypi", { package: "acme-sdk", version: "1.2.0", settings: { instance: "pypi" } })).toBe("https://pypi.org/project/acme-sdk/1.2.0/");
  expect(publicPageUrl("pypi", { package: "acme-sdk", version: "1.2.0", settings: { instance: "testpypi" } })).toBe("https://test.pypi.org/project/acme-sdk/1.2.0/");
  expect(publicPageUrl("pypi", { package: "acme-sdk", settings: { instance: "pypi" } })).toBe("https://pypi.org/project/acme-sdk/");
  expect(publicPageUrl("pypi", { package: "acme-sdk", version: "1.2.0", settings: { instance: "private" } })).toBe("");
  expect(publicPageUrl("pypi", { package: "acme-sdk", version: "1.2.0", settings: {} })).toBe("");
  expect(publicPageUrl("github-releases", { package: "sdk", version: "1.2.0" })).toBe("");
  expect(publicPageUrl("android-sideload", { package: "app", version: "1.2.0" })).toBe("");
  expect(publicPageUrl("npm", { version: "1.2.0" }), "no package, no link").toBe("");
  expect(publicPageUrl("npm")).toBe("");
});

it("a registry is shown as its host and path, without a trailing slash, and text that is no address is shown as it is", () => {
  expect(hostOf("https://registry.npmjs.org/")).toBe("registry.npmjs.org");
  expect(hostOf("https://registry.example.com:8443/npm//")).toBe("registry.example.com:8443/npm");
  expect(hostOf("not an address")).toBe("not an address");
  expect(hostOf(undefined)).toBe("");
});

it("the proof line is the link, else the integrity, else the sha256 or checksum, cut to 19 characters", () => {
  const integrity = `sha512-${"A".repeat(80)}`;
  const sha256 = `sha256:${"b".repeat(64)}`;
  expect(proofLine({ url: "https://pypi.org/project/shop/1.2.0/", integrity, sha256 })).toBe("https://pypi.org/project/shop/1.2.0/");
  expect(proofLine({ integrity, sha256 })).toBe(`sha512-${"A".repeat(12)}…`);
  expect(proofLine({ sha256, checksum: "sha256:ignored" })).toBe(`sha256 ${"b".repeat(12)}…`);
  expect(proofLine({ checksum: `sha256:${"c".repeat(64)}` })).toBe(`sha256 ${"c".repeat(12)}…`);
  expect(proofLine({ checksum: "0123456789abcdef0123456789" })).toBe("0123456789abcdef012…");
  expect(proofLine({})).toBe("");
  expect(proofLine(null)).toBe("");
  expect(proofLine()).toBe("");
});

it("how long ago reads just now under 45 s, then minutes, hours and days, and a date from 30 days", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const ago = (ms) => relativeTime(new Date(now - ms).toISOString(), now);
  expect(ago(44_000)).toBe("just now");
  expect(ago(45_000)).toBe("1 min ago");
  expect(ago(59 * 60_000)).toBe("59 min ago");
  expect(ago(60 * 60_000)).toBe("1 h ago");
  expect(ago(23 * 3_600_000)).toBe("23 h ago");
  expect(ago(24 * 3_600_000)).toBe("1 d ago");
  expect(ago(29 * 86_400_000)).toBe("29 d ago");
  expect(ago(30 * 86_400_000)).toBe(new Date(now - 30 * 86_400_000).toLocaleDateString());
  expect(relativeTime("", now)).toBe("");
  expect(relativeTime("not a time", now)).toBe("");
});

it("each release step is named for what it does, a target's by its package and destination", () => {
  const targets = { npm: { package: "web", destination: "npm", destinationLabel: "npm registry" }, phone: { package: "app", destination: "android-sideload" } };
  const label = packageLabeller([{ id: "web", label: "Notes web" }, { id: "app" }]);
  expect(stepLabel("tag:v1.2.0", targets)).toBe("Tag v1.2.0");
  expect(stepLabel("build:web", targets)).toBe("Build web");
  expect(stepLabel("build:web", targets, label)).toBe("Build Notes web");
  expect(stepLabel("dry-run:npm", targets)).toBe("Dry run web → npm registry");
  expect(stepLabel("publish:npm", targets, label)).toBe("Publish Notes web → npm registry");
  expect(stepLabel("publish:phone", targets)).toBe("Publish app → android-sideload");
  expect(stepLabel("publish:gone", targets)).toBe("Publish gone");
  expect(stepLabel("tag:release:2026", targets)).toBe("Tag release:2026");
  expect(stepLabel("dry-run:npm")).toBe("Dry run npm");
  expect(label("app")).toBe("app");
  expect(label("other")).toBe("other");
});

it("each status has its words, colour and icon, and an unknown one is shown by its name", () => {
  expect(statusInfo("succeeded")).toEqual({ label: "Published", color: "success", icon: "$checkCircleFilled" });
  expect(statusInfo("partial")).toEqual({ label: "Partly published", color: "warning", icon: "$errorFilled" });
  expect(statusInfo("failed")).toEqual({ label: "Failed", color: "error", icon: "$cancel" });
  expect(statusInfo("queued")).toEqual({ label: "queued", color: "default", icon: "$circle" });
  expect(statusInfo(undefined)).toEqual({ label: "Unknown", color: "default", icon: "$circle" });
  expect(["android-sideload", "github-releases", "npm", "pypi", "other"].map(destinationIcon)).toEqual(["$installMobile", "$github", "$npm", "$languagePython", "$circle"]);
  expect(["android-sideload", "github-releases", "npm", "pypi", "other"].map(destinationAccent)).toEqual(["success", "primary", "error", "info", "primary"]);
  expect(shortCommit("0123456789abcdef")).toBe("0123456");
  expect(shortCommit(undefined)).toBe("");
});
