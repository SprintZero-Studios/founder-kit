// @ts-check
// Plugin configuration: userConfig, environment variables and cloud sessions.
// Locally the API key comes from userConfig (or the loopback-only test fallback) and is only ever
// placed in the Authorization header (see http.mjs). In a cloud session the plugin never reads a
// key from any source: the cloud proxy adds it as a network secret, after the request leaves the
// VM, so the plugin never sees it.

/** @typedef {{ url: string, seat: number, key: string | null, cloud: boolean, kind: "claude_code" | "agent", defaultLane: string | null, dataDir: string | null, debug: boolean }} Config */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** @param {string} hostname */
export function isLoopback(hostname) {
  return LOOPBACK.has(hostname) || /^127(\.\d{1,3}){3}$/.test(hostname);
}

export const LANE_RE = /^[a-z0-9-]{2,40}$/;

/**
 * A Claude Code cloud session: `CLAUDE_CODE_REMOTE` is exactly "true" there and never locally.
 * @param {Record<string, string | undefined>} env
 */
export function isCloud(env) {
  return env.CLAUDE_CODE_REMOTE === "true";
}

/**
 * A userConfig value, else (cloud sessions only) the matching FOUNDEROS_* variable, trimmed; "" for none.
 * @param {Record<string, string | undefined>} env
 * @param {boolean} cloud
 * @param {string} option `CLAUDE_PLUGIN_OPTION_*` name
 * @param {string} variable `FOUNDEROS_*` name
 */
function setting(env, cloud, option, variable) {
  return (env[option] || (cloud ? env[variable] : "") || "").trim();
}

/**
 * Returns the config, or null when the plugin must do nothing: no URL, a bad URL, plain
 * http to a non-loopback host (any http in a cloud session), no key (local only), or no valid seat.
 * `FOUNDEROS_CONSOLE_URL`, `FOUNDEROS_SEAT` and `FOUNDEROS_DEFAULT_LANE` are read only in a cloud
 * session, after the matching userConfig value.
 * @param {Record<string, string | undefined>} env
 * @returns {Config | null}
 */
export function loadConfig(env) {
  const cloud = isCloud(env);
  const raw = setting(env, cloud, "CLAUDE_PLUGIN_OPTION_CONSOLE_URL", "FOUNDEROS_CONSOLE_URL");
  if (!raw) return null;

  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = isLoopback(url.hostname);
  if (cloud) {
    if (url.protocol !== "https:") return null;
  } else if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return null;
  }

  /** @type {string | null} */
  let key = null;
  if (!cloud) {
    // FOUNDEROS_API_KEY is a test-only fallback, honoured only for a loopback Console.
    const local = env.CLAUDE_PLUGIN_OPTION_CONSOLE_API_KEY || (loopback ? env.FOUNDEROS_API_KEY : "") || "";
    if (!local.trim()) return null;
    key = local.trim();
  }

  const seatRaw = setting(env, cloud, "CLAUDE_PLUGIN_OPTION_SEAT", "FOUNDEROS_SEAT");
  const seat = seatRaw ? Number(seatRaw) : NaN;
  if (!Number.isInteger(seat) || seat < 1 || seat > 9) return null;

  const defaultLane = setting(env, cloud, "CLAUDE_PLUGIN_OPTION_DEFAULT_LANE", "FOUNDEROS_DEFAULT_LANE");

  return {
    url: url.origin + url.pathname.replace(/\/+$/, ""),
    seat,
    key,
    cloud,
    kind: sessionKind(env),
    defaultLane: LANE_RE.test(defaultLane) ? defaultLane : null,
    dataDir: env.CLAUDE_PLUGIN_DATA || null,
    debug: env.FOUNDEROS_HOOKS_DEBUG === "1",
  };
}

/**
 * The session kind on the `session` event: `FOUNDEROS_SESSION_KIND=agent` marks a headless agent
 * session (no person at the terminal); any other value, or none, is claude_code.
 * @param {Record<string, string | undefined>} env
 * @returns {"claude_code" | "agent"}
 */
export function sessionKind(env) {
  return env.FOUNDEROS_SESSION_KIND === "agent" ? "agent" : "claude_code";
}
