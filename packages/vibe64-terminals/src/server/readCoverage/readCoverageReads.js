// The readers of read coverage (readCoverage.js): what a session's agents received, from the tool calls their engines
// record. Each engine finds its transcripts (a conversation's own and its helper agents') and turns their lines into
// reads. Claude Code keeps a conversation in `<config>/projects/<workdir>/<id>.jsonl` and its helper agents beside it in
// `<id>/subagents/agent-*.jsonl`; Codex keeps each thread's rollout where its state database says
// (`threads.rollout_path`), and the threads it spawned in `thread_spawn_edges`, at any depth. An engine with no reader
// here (OpenCode) is one Vibe64 cannot measure.
//
// A read is unambiguous evidence of the lines a model received:
// - Claude Code's Read result: where it starts, how many lines, their content and the file's line count, as returned.
//   A Read that failed is none. A helper agent's transcript keeps only the numbered lines the model got, with no
//   structured result beside them (Claude Code 2.1.308, 12 Dec 2026): those count, as a shell read's output does, when
//   they are the file's lines as it is when Vibe64 reads the transcript.
// - A shell command whose output, as the model got it, is exactly what Vibe64 works out the command prints from the
//   files as they are when it reads the transcript: `cat`, `cat -n` and `nl -ba` of files (globs included),
//   `sed -n 'A,Bp'`, either piped into `sed -n 'A,Bp'`, and `for f in …; do …; done` loops of those, `echo` and `cd`,
//   after `cd <dir> &&` or `cd <dir>;`, each path resolved against the directory in effect where it runs. In a command
//   that does more (a ledger written first, a grep beside it, a loop step it cannot work out, such as a `printf`
//   header), each such read counts when what it prints is in the output whole, line for line. Anything else, such as
//   grep, rg, head or tail, is none, nor is output cut short.
// - Output too large for the conversation (Claude Code saves it as `tool-results/<id>.txt` and shows a preview) is
//   read once the agent has Read that saved file to its end.
// Each read is kept as its engine, time, line range, the file's line count and a hash of those lines.
//
// Every file and folder these readers look at, from whatever a transcript or a hook names, goes through `places`
// (coveragePlaces.js): the session's source and its connected copies, so the editor never reads, enters or globs
// anything else for a session. Its transcripts are read as regular files reached through no final link, at most
// TRANSCRIPT_READ_MAX_BYTES at a time, and a Codex rollout only from its Codex home's own sessions folder.
import { constants } from "node:fs";
import { glob, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeHistoryPath } from "@jskit-ai/assistant-core/server/claude-history";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { CLIMBS } from "./coveragePlaces.js";

// The most of a transcript one scan reads: the cursor goes on from there next time. A line longer than this is never
// parsed, and the scan goes on past it (24 Dec 2026, security pass: a transcript was read whole, however large).
const TRANSCRIPT_READ_MAX_BYTES = 64 * 1024 * 1024;
// A transcript is opened as itself, never through a final link, and never waits on a pipe.
const TRANSCRIPT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Calls a transcript has started but not yet answered, and saved outputs not yet read through, kept per transcript.
const PENDING_LIMIT = 200;
// The bytes a scan reads at a time (eachLine).
const LINE_CHUNK = 1024 * 1024;
const SHELL_TOOLS = new Set(["exec_command", "shell", "shell_command", "local_shell"]);
// Claude Code's preview of an output it saved: the agent saw only the preview.
const SAVED_OUTPUT = /^<persisted-output>\s*Output too large[^\n]*Full output saved to: (\S+)/u;

/**
 * A file's lines, as a reader numbers them (a final newline ends the last line, it opens none): a line ends at LF or
 * CRLF, its CR not its own, as the tools show it (PR-YP2CH49B, 23 Dec 2026: a CRLF file's full Read never counted).
 */
function fileLines(text) {
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The hash a read keeps of lines start..end of a file: trailing whitespace aside, as tools trim their output. */
function rangeHash(lines, start, end) {
  return sha256Hex(lines.slice(start - 1, end).join("\n").trimEnd());
}

const trimEnd = (text) => text.replace(/\s+$/u, "");

// ---- Shell commands ----------------------------------------------------------------------------------------------

// Shell words and the operators `&&`, `||`, `|`, `;` and newline. A word is its parts: text (with `glob` when unquoted
// and holding * ? or [) or a variable. Anything else (substitutions, redirections, backgrounding, escapes) is an OPAQUE
// token, which no read takes, so the part of the command holding it reads nothing; a comment and a redirection of
// errors (`2>/dev/null`, `2>&1`) change nothing printed and are left out. An unclosed quote makes it null.
const OPAQUE = Object.freeze({ opaque: true });
function shellTokens(command) {
  const tokens = [];
  let word = null;
  const add = (part) => {
    word ||= { parts: [] };
    word.parts.push(part);
  };
  const end = () => {
    if (word) tokens.push(word.opaque ? OPAQUE : word);
    word = null;
  };
  const opaque = () => {
    word ||= { parts: [] };
    word.opaque = true;
  };
  const variable = (text, index) => /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/u.exec(text.slice(index));
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    const errors = word ? null : /^2>(?:&1|\s*\/dev\/null)(?=[\s;|&]|$)/u.exec(command.slice(index));
    if (errors) {
      index += errors[0].length - 1;
    } else if (character === "#" && !word) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
    } else if (character === "\n" || character === ";") {
      end();
      tokens.push(character === ";" ? ";" : "\n");
    } else if (/\s/u.test(character)) {
      end();
    } else if (character === "'") {
      const close = command.indexOf("'", index + 1);
      if (close < 0) return null;
      add({ text: command.slice(index + 1, close) });
      index = close;
    } else if (character === "\"") {
      const close = command.indexOf("\"", index + 1);
      if (close < 0) return null;
      const quoted = command.slice(index + 1, close);
      add({ text: "" });
      for (let at = 0; at < quoted.length; at += 1) {
        if (quoted[at] === "$") {
          const name = variable(quoted, at);
          if (!name) {
            opaque();
            continue;
          }
          add({ variable: name[1] || name[2] });
          at += name[0].length - 1;
        } else if (/[\\`]/u.test(quoted[at])) {
          opaque();
        } else {
          add({ text: quoted[at] });
        }
      }
      index = close;
    } else if (character === "$") {
      const name = variable(command, index);
      if (!name) {
        opaque();
        continue;
      }
      add({ variable: name[1] || name[2] });
      index += name[0].length - 1;
    } else if (character === "&" && command[index + 1] === "&") {
      end();
      tokens.push("&&");
      index += 1;
    } else if (character === "|" && command[index + 1] === "|") {
      end();
      tokens.push("||");
      index += 1;
    } else if (character === "|") {
      end();
      tokens.push("|");
    } else if (character === "\\" && command[index + 1] === "\n") {
      end();
      index += 1;
    } else if (character === "\\") {
      opaque();
      index += 1;
    } else if (/[<>()`&{}~!#]/u.test(character)) {
      end();
      tokens.push(OPAQUE);
    } else {
      add({ text: character, glob: /[*?[\]]/u.test(character) });
    }
  }
  end();
  return tokens;
}

// A command without its here-documents' bodies, which are text given to a command, not commands.
function withoutHeredocs(command) {
  const lines = command.split("\n");
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    kept.push(lines[index]);
    for (const [, dash, , word] of lines[index].matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z_]\w*)\2/gu)) {
      index += 1;
      while (index < lines.length && (dash ? lines[index].replace(/^\t+/u, "") : lines[index]) !== word) index += 1;
    }
  }
  return kept.join("\n");
}

const isWord = (token) => typeof token === "object" && token !== OPAQUE;
// A word's literal text, when it is one: no variable and no glob.
const literal = (token) => isWord(token) && token.parts.every((part) => part.text !== undefined && !part.glob)
  ? token.parts.map((part) => part.text).join("") : null;

/**
 * A shell command as the reads it makes, or null for any other command: its directory after `cd … &&`, then a
 * pipeline (one command, optionally piped into `sed -n 'A,Bp'`) or a `for` loop over words whose body is such
 * commands, `echo` and `cd`, between `;`, newlines and `&&`.
 * @param {string} command
 * @param {string} cwd the directory it ran in
 */
function parseShellRead(command, cwd) {
  const tokens = shellTokens(String(command || "").trim());
  if (!tokens?.length) return null;
  while (tokens.at(-1) === "\n" || tokens.at(-1) === ";") tokens.pop();
  let directory = cwd;
  while (literal(tokens[0]) === "cd" && literal(tokens[1]) !== null && tokens[2] === "&&") {
    directory = path.resolve(directory, literal(tokens[1]));
    tokens.splice(0, 3);
  }
  return parsedRead(tokens, directory);
}

/** One pipeline or `for` loop's tokens, run in `directory`, as the reads it makes, or null. */
function parsedRead(tokens, directory) {
  if (literal(tokens[0]) === "for") {
    const name = literal(tokens[1]);
    const doAt = tokens.findIndex((token) => literal(token) === "do");
    if (!name || !/^[A-Za-z_]\w*$/u.test(name) || literal(tokens[2]) !== "in" || doAt < 4 ||
        ![";", "\n"].includes(tokens[doAt - 1]) || literal(tokens.at(-1)) !== "done") return null;
    const words = tokens.slice(3, doAt - 1);
    // A step that fails ends the reads that count (expectedOutput), so `&&` in the body joins steps as `;` does.
    const body = split(tokens.slice(doAt + 1, -1), [";", "\n", "&&"]).filter((step) => step.length);
    if (!words.length || words.some((token) => !isWord(token)) || !body.length) return null;
    const steps = body.map((step) => loopStep(step, name));
    return steps.every(Boolean) ? { directory, loop: { name, words, steps } } : null;
  }
  const step = pipeline(tokens);
  return step ? { directory, steps: [step] } : null;
}

// A loop step this reader cannot work out (a `printf` header, a `wc -l`): it prints something unknown, so only a
// command that does more than read counts the loop's reads (partReads), each where it is in the output whole.
const UNKNOWN = Object.freeze({ unknown: true });
// Words with which such a step could move where the loop reads, set its variable or run anything: the loop is none.
const MOVES_A_LOOP = new Set(["cd", "pushd", "popd", "eval", "source", ".", "exec"]);

// A loop body's step: `cd <word>`, which moves the steps after it (in this iteration and the next), a pipeline, or a
// step it cannot work out (UNKNOWN), unless that step could change where or what the loop reads.
function loopStep(tokens, name) {
  if (literal(tokens[0]) !== "cd") {
    const step = pipeline(tokens);
    if (step) return step;
    const moves = tokens.some((token) => {
      if (!isWord(token)) return false;
      // A word's text up to its first variable: `f="$g"` sets f as `f=g.js` does.
      const variableAt = token.parts.findIndex((part) => part.text === undefined);
      const start = token.parts.slice(0, variableAt < 0 ? undefined : variableAt).map((part) => part.text).join("");
      return MOVES_A_LOOP.has(start) || start === name || start.startsWith(`${name}=`);
    });
    return moves ? null : UNKNOWN;
  }
  return tokens.length === 2 && isWord(tokens[1]) && !tokens[1].parts.some((part) => part.glob) ? { cd: tokens[1] } : null;
}

function split(tokens, operators) {
  return tokens.reduce((groups, token) => {
    if (operators.includes(token)) groups.push([]);
    else groups.at(-1).push(token);
    return groups;
  }, [[]]);
}

// `sed -n 'A,Bp'` or `sed -n 'Ap'`: the range it prints, or null.
function sedRange(words) {
  if (literal(words[0]) !== "sed" || literal(words[1]) !== "-n") return null;
  const range = /^(\d+)(?:,(\d+|\$))?p$/u.exec(literal(words[2]) || "");
  if (!range || Number(range[1]) < 1) return null;
  return { start: Number(range[1]), end: range[2] === "$" ? Infinity : Number(range[2] ?? range[1]) };
}

// One step: `echo …`, or a command that prints files, optionally piped into `sed -n 'A,Bp'`.
function pipeline(tokens) {
  if (tokens.some((token) => !isWord(token) && token !== "|")) return null;
  const stages = split(tokens, ["|"]);
  if (stages.length > 2 || stages.some((stage) => !stage.length)) return null;
  const [first, filter] = stages;
  const range = filter ? sedRange(filter) : null;
  if (filter && (!range || filter.length !== 3)) return null;
  const command = literal(first[0]);
  if (command === "echo" && !filter) return { echo: first.slice(1) };
  if (command === "cat" && literal(first[1]) === "-n") return files(first.slice(2), { numbered: true, range });
  if (command === "nl" && literal(first[1]) === "-ba") return files(first.slice(2), { numbered: true, range });
  if (command === "cat") return files(first.slice(1), { numbered: false, range });
  const sed = sedRange(first);
  if (sed && !filter && first.length > 3) return files(first.slice(3), { numbered: false, range: sed });
  return null;
}

function files(words, { numbered, range }) {
  if (!words.length || words.some((word) => (literal(word) ?? "").startsWith("-"))) return null;
  return { files: words, numbered, range };
}

// A word's values: its variable replaced, its glob expanded against the directory, sorted as a C locale sorts. A glob
// is expanded only below a folder inside the places, never climbing out of it, and matches only what is inside them;
// any other matches nothing.
async function expand(word, directory, variables, places) {
  let text = "";
  let pattern = "";
  for (const part of word.parts) {
    const value = part.variable !== undefined ? variables[part.variable] : part.text;
    if (value === undefined) return null;
    text += value;
    pattern += part.glob ? value : value.replace(/[*?[\]{}]/gu, "\\$&");
  }
  if (!word.parts.some((part) => part.glob)) return [text];
  const matches = [];
  // The folder its literal start names (`..` there resolved), then only names below it.
  const fixed = text.slice(0, Math.max(0, text.search(/[*?[]/u))).replace(/[^/]*$/u, "");
  if (CLIMBS.test(text.slice(fixed.length)) || !await places.isFolder(path.resolve(directory, fixed))) return [text];
  for await (const match of glob(pattern, { cwd: directory })) {
    if (await places.contains(path.resolve(directory, match))) matches.push(match);
  }
  return matches.length ? matches.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : [text];
}

/**
 * What a parsed command prints from the files as they are now: its lines, each with the file line it shows (or none
 * for an `echo`) and the step that printed it (`block`), or null when it reads a file that is not there; with `partial`,
 * a step reading a file that is not there prints nothing and the others still count. A loop's `cd` moves where its
 * later steps read, and one into a folder that is not there makes the whole command none.
 * @param {object} read
 * @param {{ partial?: boolean, places: object }} options places: where files are read (coveragePlaces.js)
 */
async function expectedOutput(read, { partial = false, places }) {
  const rows = [];
  let block = 0;
  let directory = read.directory;
  const run = async (step, variables) => {
    block += 1;
    if (step.unknown) return partial;
    if (step.cd) {
      const [target, ...more] = await expand(step.cd, directory, variables, places) || [];
      const next = target && !more.length ? path.resolve(directory, target) : null;
      if (!next || !await places.isFolder(next)) return null;
      directory = next;
      return true;
    }
    if (step.echo) {
      const words = [];
      for (const word of step.echo) {
        const values = await expand(word, directory, variables, places);
        if (!values) return false;
        for (const value of values) words.push(value);
      }
      rows.push({ text: words.join(" "), block });
      return true;
    }
    const stream = [];
    let endsWithNewline = true;
    for (const word of step.files) {
      const names = await expand(word, directory, variables, places);
      if (!names) return false;
      for (const name of names) {
        const file = path.resolve(directory, name);
        const text = await places.text(file);
        // A file whose last line has no newline runs into the next one: what that line shows is not one file's line.
        if (text === null || !endsWithNewline) return false;
        fileLines(text).forEach((line, index) => stream.push({ text: line, file, line: index + 1 }));
        endsWithNewline = text === "" || text.endsWith("\n");
      }
    }
    const shown = stream.map((row, index) => ({
      ...row, block, numbered: step.numbered, text: step.numbered ? `${String(index + 1).padStart(6)}\t${row.text}` : row.text
    }));
    // One by one: a log a read printed whole runs to hundreds of thousands of lines, past what a spread into a call
    // takes (12 Dec 2026: a deep run's every `plan read` failed with "Maximum call stack size exceeded").
    for (const row of step.range ? shown.slice(step.range.start - 1, step.range.end) : shown) rows.push(row);
    return true;
  };
  if (read.loop) {
    for (const word of read.loop.words) {
      const values = await expand(word, read.directory, {}, places);
      if (!values) return null;
      for (const value of values) {
        for (const step of read.loop.steps) {
          const ran = await run(step, { [read.loop.name]: value });
          if (ran === null || (!ran && !partial)) return null;
        }
      }
    }
  } else if (!await run(read.steps[0], {}) && !partial) {
    return null;
  }
  return rows;
}

/**
 * The line ranges a shell command proved: its output, as the model got it, exactly what it prints from the files now.
 * @param {string} command
 * @param {string} cwd
 * @param {string} output
 * @param {object} places where files are read (coveragePlaces.js)
 * @returns {Promise<{ file: string, start: number, end: number }[]>}
 */
async function provenShellRanges(command, cwd, output, places) {
  if (!path.isAbsolute(cwd)) return [];
  const read = parseShellRead(command, cwd);
  const rows = read ? await expectedOutput(read, { places }) : null;
  // A printed line ends at LF or CRLF, as a file's does (fileLines): `cat` prints a CRLF file's CRs.
  if (!rows || trimEnd(rows.map((row) => row.text).join("\n")) !== trimEnd(output.replace(/\r\n/gu, "\n"))) return partReads(command, cwd, output, places);
  const ranges = rangesOf(rows);
  // An empty file printed whole: nothing to show, everything shown.
  if (!read.loop) {
    const shown = new Set(ranges.map((range) => range.file));
    for (const word of read.steps[0].files || []) {
      for (const name of await expand(word, read.directory, {}, places) || []) {
        const file = path.resolve(read.directory, name);
        if (!shown.has(file) && !read.steps[0].range && await places.text(file) === "") ranges.push({ file, start: 1, end: 0 });
      }
    }
  }
  return ranges;
}

/**
 * The reads in a command that does more than read: each pipeline or loop between its `;`, `&&`, `||` and newlines that
 * reads (its directory following the literal `cd`s before it) counts each file it printed whose lines, as that step
 * prints them from the file now, are in the output whole and in order: the model got them, whatever else it printed.
 * @param {string} command
 * @param {string} cwd
 * @param {string} output
 * @param {object} places
 */
async function partReads(command, cwd, output, places) {
  const tokens = shellTokens(withoutHeredocs(String(command || "")));
  if (!tokens) return [];
  const got = trimEnd(output).split(/\r?\n/u).map((line) => {
    const numbered = NUMBERED.exec(line);
    return { text: trimEnd(line), number: numbered ? Number(numbered[1]) : null, line: numbered ? trimEnd(numbered[2]) : null };
  });
  const ranges = [];
  let directory = cwd;
  for (const part of commandParts(tokens)) {
    if (literal(part[0]) === "cd") {
      if (part.length !== 2 || literal(part[1]) === null) break;
      directory = path.resolve(directory, literal(part[1]));
      continue;
    }
    const read = parsedRead(part, directory);
    const rows = read ? await expectedOutput(read, { partial: true, places }) : null;
    if (!rows) continue;
    // Each file a step printed, on its own: another file changed since does not hide it. `cat -n` numbers its files as
    // one stream, so a file's lines count under any numbers that follow on from each other.
    const shown = Map.groupBy(rows.filter((row) => row.file), (row) => `${row.block}\n${row.file}`);
    for (const lines of shown.values()) if (holdsLines(got, lines)) for (const range of rangesOf(lines)) ranges.push(range);
  }
  return ranges;
}

// A command's tokens split at `;`, `&&`, `||` and newlines, a `for … done` loop kept whole.
function commandParts(tokens) {
  const parts = [[]];
  const separators = [";", "\n", "&&", "||"];
  let loops = 0;
  let previous;
  for (const token of tokens) {
    const word = literal(token);
    const atCommand = previous === undefined || [...separators, "|"].includes(previous) || literal(previous) === "do";
    if (atCommand && word === "for") loops += 1;
    if (atCommand && word === "done" && loops) loops -= 1;
    if (!loops && separators.includes(token)) parts.push([]);
    else parts.at(-1).push(token);
    previous = token;
  }
  return parts.filter((part) => part.length);
}

// A numbered print's line: its number, a tab and the line, whatever the line holds (dotAll: a CR with no LF after it,
// U+2028 or U+2029 is part of its line; without it `.` stopped there, the match failed, and holdsLines threw, failing the
// whole plan read: whs2, 23 Dec 2026, PR-GJQMGED7).
const NUMBERED = /^ *(\d+)\t(.*)$/su;

// Whether output lines `got` hold a file's `rows` as consecutive lines: as printed, or for numbered rows, each line
// after a number one more than the last.
function holdsLines(got, rows) {
  const wanted = rows.map((row) => trimEnd(row.numbered ? NUMBERED.exec(row.text)[2] : row.text));
  const matches = (entry, index, first) => rows[0].numbered
    ? entry?.line === wanted[index] && entry.number === first.number + index
    : entry?.text === wanted[index];
  for (let at = 0; at + wanted.length <= got.length; at += 1) {
    if (wanted.every((_, index) => matches(got[at + index], index, got[at]))) return true;
  }
  return false;
}

// The line ranges of each file that rows show.
function rangesOf(rows) {
  const shown = new Map();
  for (const row of rows) {
    if (!row.file) continue;
    if (!shown.has(row.file)) shown.set(row.file, new Set());
    shown.get(row.file).add(row.line);
  }
  const ranges = [];
  for (const [file, lines] of shown) {
    const sorted = [...lines].sort((a, b) => a - b);
    let start = sorted[0];
    sorted.forEach((line, index) => {
      if (sorted[index + 1] === line + 1) return;
      ranges.push({ file, start, end: line });
      start = sorted[index + 1];
    });
  }
  return ranges;
}

/**
 * The lines a Claude Code Read returned (its `file`, in the hook's tool_response and the transcript's toolUseResult): its
 * content is those lines joined by newlines, so a range whose last line is empty ends in a newline, and that empty line
 * is one of the lines it returned, never a final newline (fileLines would drop it). A final empty piece past the lines
 * it counts (`numLines`) is no line. 26 Dec 2026, F20: a 15,593-line file read whole in 63 consecutive 250-line Reads
 * never ticked, as the 12 Reads ending on a blank line each lost that line.
 * @param {{ content: string, numLines?: unknown }} file
 */
function readToolLines(file) {
  const lines = file.content === "" ? [] : file.content.split(/\r?\n/u);
  if (lines.at(-1) === "" && lines.length === Number(file.numLines) + 1) lines.pop();
  return lines;
}

// ---- Transcripts -------------------------------------------------------------------------------------------------

// Claude Code's Read result as returned: its range, the file's line count then and a hash of its lines.
function readResultRange(result) {
  const file = result?.file;
  if (!file || typeof file.filePath !== "string" || !path.isAbsolute(file.filePath) || typeof file.content !== "string") return null;
  const returned = readToolLines(file);
  const start = Number(file.startLine);
  const total = Number(file.totalLines);
  // Claude Code counts a file's final newline as one more, empty, line, in totalLines and in the range that reaches it:
  // every range of one Read result keeps that count, so ranges read one after another join at it (#170, 28 Dec 2026:
  // the last range, refused here, was taken at the file's own count, one less, and never joined the others).
  if (!Number.isSafeInteger(start) || start < 1 || returned.length !== Number(file.numLines) || !Number.isSafeInteger(total)) return null;
  return { file: file.filePath, start, end: start + returned.length - 1, total, hash: rangeHash(returned, 1, returned.length) };
}

// A Read result as a helper agent's transcript keeps it: only the lines the model got, numbered ("12\t" and the line;
// a file's final newline shows as one more, empty, numbered line). It counts when those lines are the file's lines now,
// kept with the file's line count and their hash as a shell read is.
async function numberedReadRange(file, content, places) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  const returned = [];
  let start = null;
  for (const line of textOf(content).split(/\r?\n/u)) {
    const numbered = /^ *(\d+)\t(.*)$/u.exec(line);
    if (!numbered || (start !== null && Number(numbered[1]) !== start + returned.length)) break;
    start ??= Number(numbered[1]);
    returned.push(numbered[2]);
  }
  return start ? returnedRange(file, start, returned, places) : null;
}

/**
 * The range a tool returned of a file, from line `start`, when those lines are the file's lines as it is now (a
 * file's final newline may show as one more, empty, line): kept with the file's line count and their hash, or null.
 * An empty file returned whole is its one read.
 * @param {string} file an absolute path
 * @param {number} start
 * @param {string[]} returned
 * @param {object} places where files are read (coveragePlaces.js)
 */
async function returnedRange(file, start, returned, places) {
  if (typeof file !== "string" || !path.isAbsolute(file) || !Number.isSafeInteger(start) || start < 1) return null;
  const text = await places.text(file);
  if (text === null) return null;
  const lines = fileLines(text);
  const shown = [...returned];
  if (shown.at(-1) === "" && start + shown.length - 1 === lines.length + 1) shown.pop();
  if (!shown.length) return lines.length === 0 && start === 1 ? { file, start: 1, end: 0, total: 0, hash: rangeHash(lines, 1, 0) } : null;
  const end = start + shown.length - 1;
  if (end > lines.length) return null;
  // The lines compared as rangeHash hashes them, then hashed once: a 2 MB file read whole was hashed three times.
  const own = lines.slice(start - 1, end).join("\n").trimEnd();
  if (shown.join("\n").trimEnd() !== own) return null;
  return { file, start, end, total: lines.length, hash: sha256Hex(own) };
}

// A shell read's range, kept with the file's line count and the hash of its lines as they are now: what it printed.
async function withEvidence(range, places) {
  const text = await places.text(range.file);
  if (text === null) return null;
  const lines = fileLines(text);
  return { ...range, total: lines.length, hash: rangeHash(lines, range.start, range.end) };
}

/**
 * The ranges a shell command proved, each with its evidence.
 * @param {string} command
 * @param {string} cwd
 * @param {string} output
 * @param {object} places where files are read (coveragePlaces.js)
 */
async function shellReads(command, cwd, output, places) {
  return (await Promise.all((await provenShellRanges(command, cwd, output, places)).map((range) => withEvidence(range, places))))
    .filter(Boolean);
}

const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((part) => ["text", "input_text"].includes(part?.type)).map((part) => part.text).join("\n") : "";

// Codex's shell output as the model got it: what follows "Output:", only for a command that ended with code 0.
function codexShellOutput(output) {
  const text = textOf(output);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.output === "string") return parsed.metadata?.exit_code === 0 ? parsed.output : null;
  } catch {
    // Not JSON: unified exec's text, read below.
  }
  const marker = text.indexOf("\nOutput:\n");
  if (marker < 0 || !/^Process exited with code 0$/mu.test(text.slice(0, marker))) return null;
  return text.slice(marker + "\nOutput:\n".length);
}

function codexShellCommand(args) {
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    return null;
  }
  let command = parsed?.cmd ?? parsed?.command;
  if (Array.isArray(command)) {
    command = command.length === 3 && /^(?:ba|z)?sh$/u.test(path.basename(command[0])) && ["-c", "-lc"].includes(command[1])
      ? command[2] : null;
  }
  return typeof command === "string" ? { command, cwd: typeof parsed.workdir === "string" ? parsed.workdir : "" } : null;
}

// The ranges of a saved output Read so far join up to its end: its command's reads are then proven from the saved file.
async function savedOutputRanges(saved, range, places) {
  saved.read.push([range.start, range.end]);
  const text = await places.text(saved.path);
  if (text === null) return [];
  const total = fileLines(text).length;
  const covered = new Set();
  for (const [start, end] of saved.read) for (let line = start; line <= end; line += 1) covered.add(line);
  if (covered.size < total) return [];
  saved.done = true;
  return shellReads(saved.command, saved.cwd, text, places);
}

/**
 * The reads one transcript line records, given what its transcript started: `pending` calls by id and `saved` outputs
 * by path, both updated here. Each read is `{ engine, file, start, end, total, hash }`.
 * @param {object} entry one parsed transcript line
 * @param {{ calls: Record<string, object>, saved: Record<string, object> }} pending
 * @param {object} places where files are read (coveragePlaces.js)
 */
async function entryReads(entry, pending, places) {
  return (await entryRanges(entry, pending, places)).map((range) => ({ engine: entry?.payload ? "codex" : "claude", ...range }));
}

// Whether a call is a Read of a saved output its transcript waits on.
const readsSavedOutput = (call, pending) => call.tool === "Read" && typeof call.file === "string" &&
  Object.keys(pending.saved).some((saved) => path.resolve(saved) === path.resolve(call.file));

async function entryRanges(entry, pending, places) {
  const ranges = [];
  // Codex: a shell call, then its output.
  const payload = entry?.payload;
  if (payload?.type === "function_call" && SHELL_TOOLS.has(payload.name)) {
    const call = codexShellCommand(payload.arguments);
    if (call && payload.call_id) pending.calls[payload.call_id] = { tool: "shell", ...call };
  } else if (payload?.type === "function_call_output" && pending.calls[payload.call_id]) {
    const call = pending.calls[payload.call_id];
    delete pending.calls[payload.call_id];
    if (pending.proven?.delete(payload.call_id)) return ranges;
    const output = codexShellOutput(payload.output);
    if (output !== null) for (const range of await shellReads(call.command, call.cwd, output, places)) ranges.push(range);
  }
  // Claude Code: a tool use in an assistant message, its result in the next user message.
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return ranges;
  for (const part of content) {
    if (part?.type === "tool_use" && ["Read", "Bash"].includes(part.name) && part.id) {
      pending.calls[part.id] = {
        tool: part.name, command: part.input?.command, file: part.input?.file_path, cwd: typeof entry.cwd === "string" ? entry.cwd : ""
      };
    } else if (part?.type === "tool_result" && pending.calls[part.tool_use_id]) {
      const call = pending.calls[part.tool_use_id];
      delete pending.calls[part.tool_use_id];
      if (part.is_error) continue;
      // A call its hook proved is not proved again, unless its Read reads a saved output on (savedOutputRanges).
      if (pending.proven?.delete(part.tool_use_id) && !readsSavedOutput(call, pending)) continue;
      if (call.tool === "Bash") {
        const output = textOf(part.content);
        const saved = SAVED_OUTPUT.exec(output);
        if (saved && path.isAbsolute(saved[1])) {
          pending.saved[saved[1]] = { path: saved[1], command: call.command, cwd: call.cwd, read: [] };
        } else {
          for (const range of await shellReads(call.command, call.cwd, output, places)) ranges.push(range);
        }
        continue;
      }
      const range = readResultRange(entry.toolUseResult) ?? await numberedReadRange(call.file, part.content, places);
      if (!range) continue;
      const saved = pending.saved[range.file];
      if (!saved) {
        ranges.push(range);
      } else {
        for (const shown of await savedOutputRanges(saved, range, places)) ranges.push(shown);
        if (saved.done) delete pending.saved[range.file];
      }
    }
  }
  return ranges;
}

/**
 * Passes each whole line of a file from byte `from` to byte `to` to `onLine` with the offset it starts at, read in
 * chunks of LINE_CHUNK bytes (a line longer than one is joined across them): a first scan of a 400 MB transcript holds
 * a chunk, never the whole file. Returns the offset after the last whole line.
 * @param {string | import("node:fs/promises").FileHandle} file a path, or a file already open, which stays open
 * @param {number} from
 * @param {number} to
 * @param {(line: string, offset: number) => unknown} onLine awaited
 */
async function eachLine(file, from, to, onLine) {
  const given = typeof file !== "string";
  const handle = given ? file : await open(file, "r");
  let carried = Buffer.alloc(0);
  let lineStart = from;
  let position = from;
  try {
    while (position < to) {
      const chunk = Buffer.alloc(Math.min(LINE_CHUNK, to - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const bytes = carried.length ? Buffer.concat([carried, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      let at = 0;
      for (let end = bytes.indexOf(10, at); end >= 0; end = bytes.indexOf(10, at)) {
        await onLine(bytes.subarray(at, end).toString("utf8"), lineStart + at);
        at = end + 1;
      }
      carried = bytes.subarray(at);
      lineStart += at;
    }
  } finally {
    if (!given) await handle.close();
  }
  return lineStart;
}

/**
 * Reads what a transcript recorded since its cursor and passes each read to `onRead` with the byte offset of the line
 * that recorded it and the line's time. The cursor and the calls still waiting for a result are kept in `state`
 * (`{ offset, ino, pending }`), which the caller saves; only whole lines are read, so a line being written is read
 * next time. A transcript replaced or cut is read again from its start. The result of a call in `proven` (its hook
 * already recorded what it proved) is not proved again, and the call leaves `proven`.
 * @param {string} file
 * @param {{ offset?: number, ino?: number, pending?: { calls: object, saved: object } }} state
 * @param {(read: object) => void} onRead
 * @param {object} places where files are read (coveragePlaces.js): the session's, and this conversation's saved outputs
 * @param {Set<string>} [proven] tool call ids
 */
async function scanTranscript(file, state, onRead, places, proven = new Set()) {
  const opened = await openTranscript(file);
  if (!opened) return;
  const { handle, info } = opened;
  const offset = state.ino === info.ino && state.offset <= info.size ? state.offset : 0;
  if (offset !== state.offset || state.ino !== info.ino) state.pending = undefined;
  state.ino = info.ino;
  state.offset = offset;
  const pending = { calls: {}, saved: {}, ...state.pending, proven };
  // At most TRANSCRIPT_READ_MAX_BYTES a scan, from the transcript as it was opened.
  const to = Math.min(info.size, offset + TRANSCRIPT_READ_MAX_BYTES);
  let end;
  try {
    end = await eachLine(handle, offset, to, async (line, at) => {
      if (!line.trim()) return;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      const time = typeof entry?.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : "";
      for (const read of await entryReads(entry, pending, places)) onRead({ ...read, offset: at, at: time });
    });
  } finally {
    await handle.close();
  }
  if (end === offset) {
    // A line longer than a scan reads is never parsed: go on past it.
    if (to - offset === TRANSCRIPT_READ_MAX_BYTES) state.offset = to;
    return;
  }
  const calls = Object.entries(pending.calls).slice(-PENDING_LIMIT);
  const saved = Object.entries(pending.saved).slice(-PENDING_LIMIT);
  state.pending = calls.length || saved.length ? { calls: Object.fromEntries(calls), saved: Object.fromEntries(saved) } : undefined;
  state.offset = end;
}

/** The shell commands one transcript line starts, with their folders: Claude Code's Bash calls, Codex's shell calls. */
function entryShellCommands(entry) {
  const found = [];
  const payload = entry?.payload;
  if (payload?.type === "function_call" && SHELL_TOOLS.has(payload.name)) {
    const call = codexShellCommand(payload.arguments);
    if (call) found.push(call);
  }
  const content = entry?.message?.content;
  for (const part of Array.isArray(content) ? content : []) {
    if (part?.type === "tool_use" && part.name === "Bash" && typeof part.input?.command === "string") {
      found.push({ command: part.input.command, cwd: typeof entry.cwd === "string" ? entry.cwd : "" });
    }
  }
  return found;
}

/**
 * The shell commands a transcript records from a byte offset on (whole lines only), each `{ command, cwd }`: what a
 * turn ran, read from where its transcript ended as it started. A transcript cut or replaced since is read whole; one
 * that is gone holds none.
 * @param {string} file
 * @param {number} [offset]
 */
async function transcriptShellCommands(file, offset = 0) {
  return (await shellCommandsFrom(file, offset)).commands;
}

/**
 * transcriptShellCommands, with where the read stopped (`end`: after its last whole line, the offset the next read
 * goes on from) and the transcript's inode (null for one that is gone).
 * @param {string} file
 * @param {number} [offset]
 * @returns {Promise<{ commands: { command: string, cwd: string }[], from: number, end: number, ino: number | null }>}
 */
async function shellCommandsFrom(file, offset = 0) {
  const opened = await openTranscript(file);
  if (!opened) return { commands: [], from: 0, end: 0, ino: null };
  const { handle, info } = opened;
  const from = offset >= 0 && offset <= info.size ? offset : 0;
  let bytes;
  try {
    bytes = await readTranscriptBytes(handle, from, info.size);
  } finally {
    await handle.close();
  }
  const end = bytes.lastIndexOf(10);
  // A line longer than a read takes is never parsed: the next read goes on past it.
  if (end < 0 && bytes.length === TRANSCRIPT_READ_MAX_BYTES) return { commands: [], from, end: from + bytes.length, ino: info.ino };
  const commands = [];
  for (const line of end < 0 ? [] : bytes.subarray(0, end).toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      for (const command of entryShellCommands(JSON.parse(line))) commands.push(command);
    } catch {
      // A line that is not JSON records no command.
    }
  }
  return { commands, from, end: from + end + 1, ino: info.ino };
}

/**
 * A transcript opened to read: a regular file, its last name no link, with its size and inode as the open file has
 * them. Null for one that is gone, a link, or not a regular file.
 * @param {string} file
 */
async function openTranscript(file) {
  const handle = await open(file, TRANSCRIPT_FLAGS).catch(() => null);
  if (!handle) return null;
  const info = await handle.stat().catch(() => null);
  if (info?.isFile()) return { handle, info };
  await handle.close();
  return null;
}

/**
 * The open transcript's bytes from `from`, up to its size when it was opened and at most TRANSCRIPT_READ_MAX_BYTES.
 * @param {import("node:fs/promises").FileHandle} handle
 * @param {number} from
 * @param {number} size
 */
async function readTranscriptBytes(handle, from, size) {
  const bytes = Buffer.alloc(Math.min(size - from, TRANSCRIPT_READ_MAX_BYTES));
  let total = 0;
  for (let read = 1; read && total < bytes.length; total += read) {
    ({ bytesRead: read } = await handle.read(bytes, total, bytes.length - total, from + total));
  }
  return bytes.subarray(0, total);
}

/** Where each transcript ends now. */
async function transcriptEnds(files) {
  const cursors = {};
  for (const file of files) {
    const info = await lstat(file).catch(() => null);
    if (info?.isFile()) cursors[file] = { offset: info.size, ino: info.ino };
  }
  return cursors;
}

/** A Claude Code conversation's transcript and its helper agents'. @param {{ configRoot: string, workdir: string, conversationId: string }} binding */
async function claudeTranscripts({ configRoot, workdir, conversationId }) {
  const main = await claudeHistoryPath({ configRoot, workdir, conversationId }).catch(() => null);
  if (!main) return { main: [], helpers: [] };
  const directory = path.join(main.path.replace(/\.jsonl$/u, ""), "subagents");
  // At any depth: a Workflow's agents keep theirs in `subagents/workflows/<run>/` (12 Dec 2026: a pass's 14 readers,
  // Workflow agents, read 1,030 files and none counted).
  const names = await readdir(directory, { recursive: true }).catch(() => []);
  return { main: [main.path], helpers: names.filter((name) => name.endsWith(".jsonl")).sort().map((name) => path.join(directory, name)) };
}

/**
 * The real path of a rollout the state database names, when it is a regular file of the Codex home's own sessions
 * folder (itself no link), else null. The session can write its Codex home, state database included: a rollout path
 * it names elsewhere is never read (24 Dec 2026, security pass: the editor read any file it could, whole, as a
 * transcript).
 * @param {string} sessionsFolder the Codex home's sessions folder, as its real path
 * @param {unknown} rolloutPath
 */
async function codexRollout(sessionsFolder, rolloutPath) {
  if (typeof rolloutPath !== "string" || !path.isAbsolute(rolloutPath) || !rolloutPath.endsWith(".jsonl")) return null;
  const real = await realpath(rolloutPath).catch(() => null);
  const below = real ? path.relative(sessionsFolder, real) : "";
  if (!below || path.isAbsolute(below) || CLIMBS.test(below.split(path.sep).join("/"))) return null;
  return (await lstat(real).catch(() => null))?.isFile() ? real : null;
}

/** The real path of a Codex home's sessions folder, when it is that home's own folder and no link. @param {string} codexHome */
async function codexSessionsFolder(codexHome) {
  const home = await realpath(codexHome).catch(() => null);
  const folder = home ? path.join(home, "sessions") : "";
  const info = folder ? await lstat(folder).catch(() => null) : null;
  return info?.isDirectory() ? folder : null;
}

// Each Codex thread's family as its state database last gave it (each thread's id and rollout path), by database and
// thread, with the database's files' stamps then: a refresh while the database is unchanged opens it no more (25 Dec
// 2026: every tick of every busy session opened it and ran the recursive query again). The latest CODEX_FAMILIES_KEPT
// threads asked about are kept. Each rollout path is held to the sessions folder (codexRollout) at every refresh, kept
// or not.
// readable-check: allow no-process-state - per-process: a cache of a file on disk, used only while its stamps match
const codexFamilies = new Map();
const CODEX_FAMILIES_KEPT = 256;

/** A SQLite database's stamp: its file's and its write-ahead log's inode, size and change time. */
async function databaseStamp(file) {
  const stamps = await Promise.all([file, `${file}-wal`].map(async (name) => {
    const info = await stat(name, { bigint: true }).catch(() => null);
    return info ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : "none";
  }));
  return stamps.join("\n");
}

/**
 * The rollouts of a Codex thread's family rows, each below the Codex home's sessions folder (codexRollout), as
 * `{ main, helpers }`. @param {string} codexHome @param {string} threadId @param {{ id: string, rolloutPath: unknown }[]} rows
 */
async function familyRollouts(codexHome, threadId, rows) {
  const sessionsFolder = await codexSessionsFolder(codexHome);
  const rollouts = [];
  for (const row of sessionsFolder ? rows : []) {
    const rolloutPath = await codexRollout(sessionsFolder, row.rolloutPath);
    if (rolloutPath) rollouts.push({ id: row.id, rolloutPath });
  }
  return {
    main: rollouts.filter((row) => row.id === threadId).map((row) => row.rolloutPath),
    helpers: rollouts.filter((row) => row.id !== threadId).map((row) => row.rolloutPath).sort()
  };
}

/**
 * A Codex thread's rollout and those of the threads it spawned, at any depth, each below the Codex home's sessions
 * folder (codexRollout). @param {{ codexHome: string, threadId: string }} binding
 */
async function codexTranscripts({ codexHome, threadId }) {
  const databases = (await readdir(codexHome).catch(() => [])).filter((name) => /^state_\d+\.sqlite$/u.test(name))
    .sort((a, b) => Number(/\d+/u.exec(b)[0]) - Number(/\d+/u.exec(a)[0]));
  if (!databases.length) return { main: [], helpers: [] };
  const file = path.join(codexHome, databases[0]);
  const key = `${file}\0${threadId}`;
  const stamp = await databaseStamp(file);
  const kept = codexFamilies.get(key);
  codexFamilies.delete(key);
  if (kept?.stamp === stamp) {
    codexFamilies.set(key, kept);
    return familyRollouts(codexHome, threadId, kept.rows);
  }
  let database;
  try {
    database = new DatabaseSync(file, { readOnly: true });
    const rows = database.prepare(`WITH RECURSIVE family(id) AS (
        SELECT ? UNION SELECT edges.child_thread_id FROM thread_spawn_edges edges JOIN family ON edges.parent_thread_id = family.id
      ) SELECT threads.id AS id, threads.rollout_path AS rolloutPath FROM threads JOIN family ON threads.id = family.id`).all(threadId);
    const family = rows.map((row) => ({ id: row.id, rolloutPath: row.rolloutPath }));
    // Kept only when the database did not change while it was read.
    if (await databaseStamp(file) === stamp) {
      codexFamilies.set(key, { stamp, rows: family });
      while (codexFamilies.size > CODEX_FAMILIES_KEPT) codexFamilies.delete(codexFamilies.keys().next().value);
    }
    return await familyRollouts(codexHome, threadId, family);
  } catch {
    return { main: [], helpers: [] };
  } finally {
    database?.close();
  }
}

export {
  claudeTranscripts, codexTranscripts, eachLine, fileLines, rangeHash, readToolLines, returnedRange, scanTranscript, shellCommandsFrom,
  shellReads, transcriptEnds, transcriptShellCommands
};
