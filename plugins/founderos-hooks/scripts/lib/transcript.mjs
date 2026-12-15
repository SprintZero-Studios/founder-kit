// @ts-check
// Running token totals from the session transcript, read incrementally.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/**
 * @typedef {{
 *   tokens_in: number, tokens_out: number,
 *   input_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number,
 *   split: boolean, transcript_offset: number, seen_message_ids_tail: string[]
 * }} Usage
 * `tokens_in` is always the sum of the three parts while `split` is true. `split` is false for
 * a session whose totals were first written by plugin 0.3.x (no parts): its parts would
 * undercount what was already reported, so only `tokens_in` is sent.
 */

const SEEN_TAIL = 200;
const CHUNK = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

/** @param {unknown} n */
const num = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/**
 * Adds the usage of assistant lines from `prev.transcript_offset` to the last complete line.
 * Lines are deduped by `message.id` (one API message is written as several lines that repeat
 * the same usage). Sidechain (subagent) lines are not counted. If the file shrank, it is
 * re-read from the start. Never throws: on any error the previous totals come back unchanged.
 * @param {string | undefined} path
 * @param {Partial<Usage>} prev
 * @returns {Usage}
 */
export function readUsage(path, prev) {
  /** @type {Usage} */
  let usage = {
    tokens_in: num(prev.tokens_in),
    tokens_out: num(prev.tokens_out),
    input_tokens: num(prev.input_tokens),
    cache_creation_input_tokens: num(prev.cache_creation_input_tokens),
    cache_read_input_tokens: num(prev.cache_read_input_tokens),
    split: isSplit(prev),
    transcript_offset: num(prev.transcript_offset),
    seen_message_ids_tail: Array.isArray(prev.seen_message_ids_tail) ? prev.seen_message_ids_tail.slice(-SEEN_TAIL) : [],
  };
  if (typeof path !== "string" || !path) return usage;

  /** @type {number | undefined} */
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size < usage.transcript_offset) {
      // Totals restart from zero, so the parts are complete again.
      usage = { ...ZERO, split: true, transcript_offset: 0, seen_message_ids_tail: [] };
    }
    const seen = new Set(usage.seen_message_ids_tail);
    const order = [...usage.seen_message_ids_tail];
    let { tokens_in: tin, tokens_out: tout, input_tokens: inp, cache_creation_input_tokens: cc, cache_read_input_tokens: cr } = usage;
    let pos = usage.transcript_offset;
    /** @type {Buffer} */
    let carry = Buffer.alloc(0);

    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      const read = readSync(fd, buf, 0, len, pos);
      if (read <= 0) break;
      pos += read;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, read)]) : buf.subarray(0, read);
      const last = data.lastIndexOf(NEWLINE);
      if (last === -1) {
        carry = Buffer.from(data);
        continue;
      }
      let start = 0;
      while (start <= last) {
        const end = data.indexOf(NEWLINE, start);
        const line = data.toString("utf8", start, end);
        start = end + 1;
        // Cheap prefilter before JSON.parse: only assistant lines with usage matter.
        if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
        const add = lineUsage(line);
        if (!add || seen.has(add.id)) continue;
        seen.add(add.id);
        order.push(add.id);
        tin += add.in;
        tout += add.out;
        inp += add.inp;
        cc += add.cc;
        cr += add.cr;
      }
      carry = Buffer.from(data.subarray(last + 1));
    }

    // Stop at the last complete line; a partial line is read again next time.
    return {
      tokens_in: tin,
      tokens_out: tout,
      input_tokens: inp,
      cache_creation_input_tokens: cc,
      cache_read_input_tokens: cr,
      split: usage.split,
      transcript_offset: pos - carry.length,
      seen_message_ids_tail: order.slice(-SEEN_TAIL),
    };
  } catch {
    return usage;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * @param {string} line
 * @returns {{ id: string, in: number, out: number, inp: number, cc: number, cr: number } | null}
 */
export function lineUsage(line) {
  /** @type {any} */
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (!d || d.type !== "assistant" || d.isSidechain === true) return null;
  const m = d.message;
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.usage || typeof m.usage !== "object") return null;
  const u = m.usage;
  const inp = num(u.input_tokens);
  const cc = num(u.cache_creation_input_tokens);
  const cr = num(u.cache_read_input_tokens);
  return { id: m.id, in: inp + cc + cr, out: num(u.output_tokens), inp, cc, cr };
}

const ZERO = { tokens_in: 0, tokens_out: 0, input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/**
 * Whether stored usage carries the token parts. A stored `split` wins; without one (state from
 * plugin 0.3.x, or a new session), totals already reported without parts mean `false`.
 * @param {Partial<Usage>} prev
 */
function isSplit(prev) {
  if (typeof prev.split === "boolean") return prev.split;
  return num(prev.tokens_in) === 0;
}

/**
 * The token fields of a status event (contract 1 v0.3): `tokens_in`/`tokens_out`, plus the
 * three parts when the session tracks them. readUsage keeps the parts summing to `tokens_in`
 * while `split` is true; the sum is checked again here because the Console refuses the whole
 * status (422) if they disagree, and losing the parts is better than losing the status.
 * @param {Partial<Usage>} u
 * @returns {{ tokens_in?: number, tokens_out?: number, input_tokens?: number, cache_creation_input_tokens?: number, cache_read_input_tokens?: number }}
 */
export function statusTokens(u) {
  /** @type {ReturnType<typeof statusTokens>} */
  const out = {};
  if (typeof u.tokens_in === "number") out.tokens_in = u.tokens_in;
  if (typeof u.tokens_out === "number") out.tokens_out = u.tokens_out;
  if (
    out.tokens_in !== undefined && u.split === true &&
    typeof u.input_tokens === "number" && typeof u.cache_creation_input_tokens === "number" &&
    typeof u.cache_read_input_tokens === "number" &&
    u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens === out.tokens_in
  ) {
    out.input_tokens = u.input_tokens;
    out.cache_creation_input_tokens = u.cache_creation_input_tokens;
    out.cache_read_input_tokens = u.cache_read_input_tokens;
  }
  return out;
}

/**
 * Bytes not yet read (file size minus the stored offset), or null if the file can't be read.
 * @param {string | undefined} path
 * @param {number | undefined} offset
 */
export function unreadBytes(path, offset) {
  if (typeof path !== "string" || !path) return null;
  try {
    const size = statSync(path).size;
    return size < num(offset) ? size : size - num(offset);
  } catch {
    return null;
  }
}
