// @ts-check
// Safety-net redaction for the session task, summaries, notification messages and handoff content
// (also checked again by the server). The cases in test/fixtures/redaction-cases.json pin these
// rules; a server that redacts too can run the same cases against its own copy.

const REDACTED = "[redacted]";

const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bfos_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\bsb_secret_[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  // Bearer, any case, 8+ characters, on the same line or alone on the next indented line. A token
  // of lowercase letters only is prose ("the bearer receives"), not a credential. The rest of the
  // word goes too, so a token with an unusual character doesn't keep its tail.
  /\b[Bb][Ee][Aa][Rr][Ee][Rr](?:[ \t]+|[ \t]*\r?\n[ \t]+(?=\S+[ \t]*(?:\r?\n|$)))(?=[A-Za-z0-9._~+/=-]*[A-Z0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}[^\s"'<>]*/g,
];

// Basic <base64>: two capitals and a length that is a multiple of 4, so "Basic PostgreSQL" stays.
const BASIC = /\b[Bb][Aa][Ss][Ii][Cc][ \t]+((?=[A-Za-z0-9+/]*[A-Z][A-Za-z0-9+/]*[A-Z])[A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g;
// Userinfo in a database or queue DSN, up to the last `@` in the non-whitespace run: unencoded
// passwords there can hold `/`, `?`, `#` and `@` (postgres://u:ab/cd@h/db, postgres://u:p@ss@h). A `+driver`
// suffix counts too (mongodb+srv, postgresql+psycopg2, mysql+pymysql). Over-redacts a DSN with no userinfo
// followed by an `@` in the same run (postgres://h/db,ops@x).
const DSN_USERINFO = /\b((?:postgres(?:ql)?|mysql|rediss?|mongodb|amqp)(?:\+[a-z0-9]+)?:\/\/)\S*@/gi;
// Any other URL (http(s) included): userinfo up to the first `/`, `?`, `#` or `@`, so
// https://medium.com/@name stays.
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;
// Query parameters: the signed-URL and API-key names below, and any name isSecretName accepts. The
// value is a quoted string, or ends at `&`, `#` or whitespace. `key=` stays in on purpose: over-redaction is the
// safe side.
const QUERY = /([?&;]([A-Za-z0-9_.-]+)=)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^&#\s]+)/g;
const QUERY_NAMES = new Set(["x-amz-signature", "x-amz-credential", "sig", "signature", "apikey", "key"]);
// `name: value` / `"name": "value"` / `name = value`; the name is checked with isSecretName.
const ASSIGNMENT = /\b([A-Za-z0-9_][A-Za-z0-9_-]*)(["']?[ \t]*(?:=(?!=)|:(?!:))[ \t]*)/g;
const QUOTED = /(["'])(?:(?!\1)[^\\\r\n]|\\.)*\1/y;
// An opening quote with no closing quote on the line: redacted to the end of the line.
const OPEN_QUOTE = /(["'])[^\r\n]*/y;
// A YAML block scalar (`|`, `>-`, `|+`): the lines after it that are indented more than the key are
// the value; blank lines inside it count, a trailing `# comment` on the indicator line is kept, and the
// first non-blank line back at the key's indent is kept.
const BLOCK = /([|>][-+]?[0-9]?)[ \t]*(?:#[^\r\n]*)?(?=\r?\n)/y;
const BLOCK_LINE = /\r?\n([ \t]*)[^\r\n]*/y;
const NEXT_LINE = /(\r?\n[ \t]+)\S+(?=[ \t]*(?:\r?\n|$))/y;
const UNQUOTED = /(?:(?:bearer|basic|token|digest)[ \t]+)?\S+/iy;

const SECRET_SEGMENTS = new Set(["password", "passwd", "passphrase", "secret", "secrets", "apikey", "credential", "credentials", "authorization"]);
const KEY_QUALIFIERS = new Set(["api", "private", "secret", "access", "role", "signing", "encryption", "master", "auth"]);
const TOKENS_AFTER = new Set(["api", "access", "auth"]);
const TOKEN_NOT_SECRET = new Set(["count", "counts", "type", "types", "in", "out", "limit", "limits", "usage", "used", "total", "totals", "budget", "id", "ids", "index", "length", "size"]);

/**
 * True when a key or variable name names a secret. Matches whole segments (split on `_`, `-`,
 * other punctuation and camelCase): api_key, DB_PASSWORD, access_token, client_secret,
 * SUPABASE_SERVICE_ROLE_KEY, Authorization, GITHUB_TOKEN_RW, API_TOKENS, PRIVATE_KEY_PEM; not
 * brand_tokens, tokens_in, max_tokens, token_count, secretary.
 * @param {string} name
 */
export function isSecretName(name) {
  const segments = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // A suffix also counts, for names glued together (DBPASSWORD, MYSECRET, OPENAIAPIKEY).
  if (segments.some((s) => SECRET_SEGMENTS.has(s) || /(?:password|passwd|secret|apikey)$/.test(s))) return true;
  return segments.some((s, i) => {
    const prev = segments[i - 1] ?? "";
    const next = segments[i + 1];
    // `token` anywhere (GITHUB_TOKEN_RW, token_value, GITHUBTOKEN), unless a counting word
    // follows (token_count, token_type); `tokens` only after api, access or auth (API_TOKENS), so
    // brand_tokens, max_tokens, tokens_in and tokens_out stay.
    if (s.endsWith("token")) return next === undefined || !TOKEN_NOT_SECRET.has(next);
    if (s === "tokens") return TOKENS_AFTER.has(prev);
    // `key`/`keys` after a credential word, anywhere in the name (PRIVATE_KEY_PEM).
    return (s === "key" || s === "keys") && KEY_QUALIFIERS.has(prev);
  });
}

/**
 * A sticky regex's match at `index`, or null.
 * @param {RegExp} re
 * @param {string} text
 * @param {number} index
 */
function at(re, text, index) {
  re.lastIndex = index;
  return re.exec(text);
}

/**
 * A YAML block scalar at `start` (its key at `keyAt`): the text it spans, its indicator line (with any
 * comment) and the indent of its first line.
 * @param {string} text
 * @param {number} start
 * @param {number} keyAt
 */
function blockAt(text, start, keyAt) {
  const head = at(BLOCK, text, start);
  if (!head) return null;
  const lineStart = text.lastIndexOf("\n", keyAt - 1) + 1;
  const keyIndent = (/^[ \t]*/.exec(text.slice(lineStart, keyAt)) ?? [""])[0].length;
  let end = start + head[0].length;
  let indent = "";
  // Blank lines are part of the block only when a more-indented line follows them.
  let pos = end;
  for (let line = at(BLOCK_LINE, text, pos); line; line = at(BLOCK_LINE, text, pos)) {
    pos += line[0].length;
    if (line[0].trim() === "") continue;
    if ((line[1] ?? "").length <= keyIndent) break;
    if (!indent) indent = line[1] ?? "";
    end = pos;
  }
  return indent ? { value: text.slice(start, end), indicator: head[0], indent } : null;
}

/** @param {string} text */
function redactAssignments(text) {
  let out = "";
  let from = 0;
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m; m = ASSIGNMENT.exec(text)) {
    // A query parameter (`?name=`, `&name=`, `;name=`) was handled by QUERY, up to its `&`;
    // `&name:` is not a query parameter, so it is still checked here.
    if (/[?&;]/.test(text[m.index - 1] ?? "") && (m[2] ?? "").includes("=")) continue;
    if (!isSecretName(m[1] ?? "")) continue;
    const start = m.index + m[0].length;
    let value;
    let replacement;
    // Sticky regexes read from `start` without copying the rest of the text.
    const quoted = at(QUOTED, text, start);
    const open = quoted ? null : at(OPEN_QUOTE, text, start);
    const block = quoted || open ? null : blockAt(text, start, m.index);
    const nextLine = quoted || open || block ? null : at(NEXT_LINE, text, start);
    if (quoted) {
      value = quoted[0];
      replacement = `${quoted[1]}${REDACTED}${quoted[1]}`;
    } else if (open) {
      value = open[0];
      replacement = `${open[1]}${REDACTED}`;
    } else if (block) {
      value = block.value;
      replacement = `${block.indicator}\n${block.indent}${REDACTED}`;
    } else if (nextLine) {
      value = nextLine[0];
      replacement = nextLine[1] + REDACTED;
    } else {
      const unquoted = /[\r\n]/.test(text[start] ?? "") ? null : at(UNQUOTED, text, start);
      if (!unquoted) continue;
      value = unquoted[0];
      replacement = REDACTED;
    }
    out += text.slice(from, start) + replacement;
    from = start + value.length;
    ASSIGNMENT.lastIndex = from;
  }
  return out + text.slice(from);
}

/** @param {string} text */
export function redact(text) {
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, REDACTED);
  out = out.replace(BASIC, (m, b64) => (b64.length % 4 === 0 ? REDACTED : m));
  out = out.replace(DSN_USERINFO, `$1${REDACTED}@`).replace(URL_USERINFO, `$1${REDACTED}@`);
  out = out.replace(QUERY, (m, head, name) =>
    QUERY_NAMES.has(name.toLowerCase()) || isSecretName(name) ? head + REDACTED : m,
  );
  return redactAssignments(out);
}

/**
 * Redacts a JSON value (artifact meta): every string, every key, and the whole value of a key
 * that names a secret (object and array values included, without recursing into them).
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactJson(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redact(k), isSecretName(k) ? REDACTED : redactJson(v)]),
    );
  }
  return value;
}

/**
 * Redacted `text` cut to at most `max` characters (code points), ending in `suffix` when cut. The
 * cut is shortened until redacting it again changes nothing, so the server's own redaction can't
 * grow it past its limit (a cut through "[redacted]" or after `password = "` would).
 * @param {string} text already redacted
 * @param {number} max
 * @param {string} [suffix]
 */
export function cutRedacted(text, max, suffix = "") {
  const chars = Array.from(text);
  if (chars.length <= max && redact(text) === text) return text;
  for (let n = Math.min(chars.length, max - Array.from(suffix).length); n > 0; n--) {
    const out = chars.slice(0, n).join("").trimEnd() + suffix;
    if (redact(out) === out) return out;
  }
  return "";
}

/**
 * Redacts, then cuts to `max` characters (on a code point boundary), ending in "…" when cut.
 * @param {unknown} text
 * @param {number} max
 */
export function redactAndCut(text, max) {
  if (typeof text !== "string") return undefined;
  const clean = redact(text).trim();
  if (!clean) return undefined;
  return cutRedacted(clean, max, "…") || undefined;
}
