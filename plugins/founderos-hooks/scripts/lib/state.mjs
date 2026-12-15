// @ts-check
// Per-session state in $CLAUDE_PLUGIN_DATA/sessions/<session_id>.json (spec §3.2). Written
// atomically (temp file + rename), mode 0600. Never holds the key or prompt text.
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @typedef {{
 *   seat?: number, lane?: string, repo?: string, branch?: string, task?: string, started_at?: string,
 *   root?: string, tokens_in?: number, tokens_out?: number, transcript_offset?: number,
 *   input_tokens?: number, cache_creation_input_tokens?: number, cache_read_input_tokens?: number, split?: boolean,
 *   seen_message_ids_tail?: string[], last_summary?: string, handoff_posted_mtime?: number,
 *   last_prompt_at?: number, quiet?: boolean, lane_source?: "env" | "repo" | "default",
 *   handoff_start_hash?: string, quiet_reason?: "seat" | "lane" | "auth",
 *   last_state?: "working" | "waiting_input" | "blocked" | "done" | "failed", last_tool_at?: number
 * }} State
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** @param {string | null} dataDir */
function sessionsDir(dataDir) {
  return dataDir ? join(dataDir, "sessions") : null;
}

/**
 * @param {string | null} dataDir
 * @param {string} sessionId must match UUID_RE (callers check), so it is safe as a file name
 */
function statePath(dataDir, sessionId) {
  const dir = sessionsDir(dataDir);
  return dir && UUID_RE.test(sessionId) ? join(dir, `${sessionId}.json`) : null;
}

/**
 * @param {string | null} dataDir
 * @param {string} sessionId
 * @returns {State}
 */
export function loadState(dataDir, sessionId) {
  const path = statePath(dataDir, sessionId);
  if (!path) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Merges `patch` into the state on disk (re-read just before writing, so concurrent async
 * hooks don't drop each other's fields) and writes it atomically.
 * @param {string | null} dataDir
 * @param {string} sessionId
 * @param {State} patch
 * @returns {State}
 */
export function saveState(dataDir, sessionId, patch) {
  const path = statePath(dataDir, sessionId);
  const merged = { ...loadState(dataDir, sessionId), ...patch };
  if (!path) return merged;
  try {
    mkdirSync(/** @type {string} */ (sessionsDir(dataDir)), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // State is best effort: the hook still exits 0.
  }
  return merged;
}

/**
 * Deletes state files (and stray temp files) older than 14 days.
 * @param {string | null} dataDir
 * @param {number} [now]
 */
export function pruneState(dataDir, now = Date.now()) {
  const dir = sessionsDir(dataDir);
  if (!dir) return;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > MAX_AGE_MS) unlinkSync(path);
      } catch {
        // Ignore files that vanish or can't be read.
      }
    }
  } catch {
    // No directory yet.
  }
}
