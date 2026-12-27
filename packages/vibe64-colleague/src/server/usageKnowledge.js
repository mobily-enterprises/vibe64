import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { resolveStudioAppRoot } from "@local/vibe64-core/server/studioRoots";

import { failure } from "./colleagueFailure.js";

const topicPattern = /^[a-z][a-z0-9-]{0,63}$/u;
// Colleague reads a guide whole, never truncated. The owner raised the limit from 24,000 characters on 30 Nov 2026 so
// that guides keep their detail: a guide that outgrows it means raising it again, with room to grow, never trimming
// the guide or moving its detail behind links to fit. Raised from 32,000 on 11 Dec 2026, when a host's test machines
// guide reached 32,903.
const maxGuideCharacters = 48000;
// A guard taken before the file is read: UTF-8 spends at most 4 bytes on a character, so it never refuses a guide the
// character limit takes.
const maxGuideBytes = maxGuideCharacters * 4;

function createColleagueUsageKnowledge({ directory = path.join(resolveStudioAppRoot({ env: process.env }), "docs/colleague-usage") } = {}) {
  const warned = new Set();
  // Each listed guide's title, summary and search text, by topic, with the file identity they were read from: a listing
  // reads only the guides that changed since (a stat each), where every listing, each page and search, read all of them
  // whole (108 guides, 1.4 MB, in December 2026).
  const listed = new Map();

  /**
   * measured receives the guide's size as it is read, for the topic list's warning.
   */
  async function readGuide(topicId, measured = {}) {
    if (!topicPattern.test(topicId)) {
      throw failure("Choose a topic ID returned by the usage topic list.", "vibe64_colleague_usage_topic_invalid", 400);
    }
    let file;
    try {
      file = await open(path.join(directory, `${topicId}.md`), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      measured.bytes = stat.size;
      if (!stat.isFile() || stat.size > maxGuideBytes) {
        throw new Error("This usage guide is too large or is not a regular file. Ask for another topic.");
      }
      const text = await file.readFile("utf8");
      measured.characters = Array.from(text).length;
      if (measured.characters > maxGuideCharacters) {
        throw new Error(`The ${topicId} usage guide is longer than the ${maxGuideCharacters.toLocaleString("en-US")} characters ` +
          "Colleague reads whole. Its application release needs a higher limit.");
      }
      const title = text.match(/^# ([^\n]+)$/mu)?.[1]?.trim();
      if (!title) throw new Error("This usage guide has no title. Its release documentation needs correction.");
      const summary = text.replace(/^# [^\n]+\n/u, "").trim().split(/\n\s*\n/u)[0].replace(/\s+/gu, " ").slice(0, 400);
      return { topicId, title, summary, text };
    } finally {
      await file?.close();
    }
  }

  async function listTopics({ query = "", offset = 0, limit = 20 } = {}) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") {
        return {
          ok: false,
          error: "Usage guides are unavailable in this application release.",
          topics: [],
          hasMore: false
        };
      }
      throw error;
    }
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const topics = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const topicId = entry.name.slice(0, -3);
      if (!topicPattern.test(topicId)) continue;
      const measured = {};
      let topic, searchable = topicId;
      try {
        const info = await lstat(path.join(directory, entry.name), { bigint: true });
        const identity = info.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : "";
        let known = identity && listed.get(topicId);
        if (known?.identity !== identity) {
          listed.delete(topicId);
          const guide = await readGuide(topicId, measured);
          const topic = { topicId, title: guide.title, summary: guide.summary };
          known = { identity, topic, searchable: `${topicId} ${guide.text}`.toLowerCase() };
          if (identity) listed.set(topicId, known);
        }
        ({ topic, searchable } = known);
      } catch (error) {
        // A refused guide is listed as unavailable; it never hides the other topics.
        topic = { topicId, error: error.code ? "This usage guide could not be read in this application release." : error.message };
        const size = measured.bytes === undefined ? "size unknown"
          : `${measured.bytes} bytes${measured.characters === undefined ? "" : `, ${measured.characters} characters`}`;
        const warning = `Colleague usage guide ${path.join(directory, entry.name)} (${size}) is unavailable: ${error.message}`;
        if (!warned.has(warning)) {
          warned.add(warning);
          console.warn(warning);
        }
      }
      if (terms.some(term => !searchable.includes(term))) continue;
      topics.push(topic);
    }
    const present = new Set(entries.map(entry => entry.name.slice(0, -3)));
    for (const topicId of listed.keys()) if (!present.has(topicId)) listed.delete(topicId);
    const page = topics.slice(offset, offset + limit);
    const hasMore = offset + page.length < topics.length;
    return { ok: true, topics: page, total: topics.length, hasMore, ...(hasMore ? { nextOffset: offset + page.length } : {}) };
  }

  async function readTopicGuide({ topicId }) {
    try {
      return { ok: true, ...await readGuide(topicId) };
    } catch (error) {
      if (["ENOENT", "ELOOP"].includes(error.code)) {
        return {
          ok: false,
          topicId,
          error: "That usage topic is unavailable in this application release. Search the topic list for an available guide."
        };
      }
      // A guide that cannot be read (too large, over the limit, untitled) is answered as the list shows it: unavailable,
      // with its reason. A refusal with a code (a topic ID that is not one) stays a refusal.
      if (!error.code) return { ok: false, topicId, error: error.message };
      throw error;
    }
  }

  return Object.freeze({
    topics: listTopics,
    guide: readTopicGuide
  });
}

export { createColleagueUsageKnowledge, maxGuideBytes, maxGuideCharacters };
