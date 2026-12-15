#!/usr/bin/env node
// @ts-check
// Repo guard: fails when a committed file holds anything shaped like a FounderOS API key (the fos_
// pattern in plugins/founderos-hooks/scripts/lib/redact.mjs), or when a committed settings or env file sets
// FOUNDEROS_API_KEY to a value. Test fixtures that need a key-shaped string build it at runtime.
// Prints file and line only, never the matched text. Usage: node scripts/check-no-keys.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Same shape as the fos_ rule in the redaction rules: change both together. */
export const KEY_RE = /\bfos_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}/;

/**
 * What the guard scans for: the same shape without the leading word boundary. Redaction keeps the
 * `\b` so it doesn't cut into words; the guard drops it so a key glued to a word character is
 * still caught, e.g. JSON-escaped (`\nfos_…`) or URL-encoded (`%20fos_…`, `%3Dfos_…`) text.
 */
export const GUARD_RE = new RegExp(KEY_RE.source.replace(/^\\b/, ""));

/** `FOUNDEROS_API_KEY=x`, `FOUNDEROS_API_KEY: x`, `"FOUNDEROS_API_KEY": "x"`. Passes: an empty value,
 * `null`, and a shell reference (`$VAR`, `${VAR}`, `$(cmd)`, quoted or not), none of which commits a key. */
const SETS_KEY_RE = /["']?\bFOUNDEROS_API_KEY["']?\s*[:=](?!\s*["']?\$)(?!\s*null\b)(?!\s*["']{2})(?!\s*[,}]|\s*$)\s*\S/;

/**
 * A settings or env file: `.env`, `.env.*`, `.envrc`, anything under `.claude/`, and any
 * `settings*.json`.
 * @param {string} path repo-relative, `/`-separated
 */
export function isSettingsOrEnv(path) {
  const base = path.split("/").pop() ?? "";
  return /^\.env(\..+)?$/.test(base) || base === ".envrc" || /(^|\/)\.claude\//.test(path) || /^settings.*\.json$/.test(base);
}

/**
 * The findings for one file's text: `{ line, rule }` for each offending line.
 * @param {string} path
 * @param {string} text
 * @returns {{ line: number, rule: "key" | "env" }[]}
 */
export function scan(path, text) {
  /** @type {{ line: number, rule: "key" | "env" }[]} */
  const found = [];
  const settings = isSettingsOrEnv(path);
  text.split("\n").forEach((line, i) => {
    if (GUARD_RE.test(line)) found.push({ line: i + 1, rule: "key" });
    else if (settings && SETS_KEY_RE.test(line)) found.push({ line: i + 1, rule: "env" });
  });
  return found;
}

/**
 * A tracked file's text, or null for a binary file (skipped). A UTF-16 file with a BOM (`FF FE`
 * little-endian, `FE FF` big-endian) is decoded, and a UTF-8 BOM is stripped, so a key in either
 * is still found (hooks-hardening-1 §1.2). Any other file holding a NUL byte counts as binary.
 * @param {Buffer} buf
 * @returns {string | null}
 */
export function decode(buf) {
  // UTF-16 only when the rest has a NUL byte: ASCII (a key included) in UTF-16 always does. A BOM
  // in front of plain UTF-8 text must not turn that text into unreadable code units (review #49).
  const rest = buf.subarray(2, buf.length - (buf.length % 2));
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe && rest.includes(0)) return rest.toString("utf16le");
  // swap16 works in place: copy the whole code units, then swap.
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff && rest.includes(0)) return Buffer.from(rest).swap16().toString("utf16le");
  const text = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? buf.subarray(3) : buf;
  if (text.includes(0)) return null;
  return text.toString("utf8");
}

function main() {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
  let bad = 0;
  for (const path of files) {
    /** @type {Buffer} */
    let buf;
    try {
      buf = readFileSync(path);
    } catch {
      continue; // deleted in the working tree, or a submodule
    }
    const text = decode(buf);
    if (text === null) continue; // binary
    for (const f of scan(path, text)) {
      bad++;
      const what = f.rule === "key" ? "key-shaped fos_ string" : "FOUNDEROS_API_KEY set to a value";
      console.error(`${path}:${f.line}: ${what}`);
    }
  }
  if (bad) {
    console.error(`\n${bad} finding(s). Never commit a key: build test keys at runtime, keep real keys in a password manager.`);
    process.exit(1);
  }
  console.log(`check-no-keys: ${files.length} files, no key-shaped strings.`);
}

/** True when this file is the script node was asked to run, symlinks resolved on both sides. */
function isEntry() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(arg)).href;
  } catch {
    return false;
  }
}

if (isEntry()) main();
