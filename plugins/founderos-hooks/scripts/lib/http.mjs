// @ts-check
// Console requests with per-request timeouts. Never logs bodies or the key. In a cloud session
// (cfg.cloud) no Authorization header is sent: the cloud proxy adds the seat's key itself.
//
// Cloud sessions reach the internet only through the agent proxy named in HTTPS_PROXY (it also
// resolves DNS), and Node's fetch ignores that variable unless node starts with
// --use-env-proxy / NODE_USE_ENV_PROXY (Node 22.21+, not available on the Node >= 18 this plugin
// supports). So in a cloud session with HTTPS_PROXY set, requests go through an HTTP CONNECT
// tunnel to the proxy, built from node:http and node:tls (no dependencies). TLS runs end to end
// through the tunnel; the cloud VM trusts the proxy's CA through NODE_EXTRA_CA_CERTS. Local
// sessions keep using fetch, unchanged.
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

/** @typedef {import("./config.mjs").Config} Config */
/** @typedef {{ status: number, code: string | null, body: any }} Reply */

/**
 * Sends one request. Network errors and timeouts return status 0; this never throws.
 * @param {Config} cfg
 * @param {"GET" | "POST"} method
 * @param {string} path
 * @param {unknown} body
 * @param {number} timeoutMs
 * @returns {Promise<Reply>}
 */
export async function request(cfg, method, path, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    /** @type {Record<string, string>} */
    const headers = { accept: "application/json" };
    if (!cfg.cloud && cfg.key) headers.authorization = `Bearer ${cfg.key}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const proxy = cfg.cloud ? proxyFor(new URL(cfg.url + path), process.env) : null;
    /** @type {{ status: number, text: string }} */
    let res;
    if (proxy) {
      res = await viaConnect(proxy, new URL(cfg.url + path), method, headers, payload, controller.signal);
    } else {
      const r = await fetch(cfg.url + path, { method, headers, body: payload, signal: controller.signal, redirect: "error" });
      res = { status: r.status, text: await r.text() };
    }
    /** @type {any} */
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      json = null;
    }
    const code = json && typeof json === "object" && json.error && typeof json.error.code === "string" ? json.error.code : null;
    return { status: res.status, code, body: json };
  } catch {
    return { status: 0, code: null, body: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The proxy URL a cloud request to `target` must use: HTTPS_PROXY (or https_proxy), unless the
 * host is listed in NO_PROXY / no_proxy (exact host, `.domain` or `domain` suffix, or `*`).
 * @param {URL} target
 * @param {Record<string, string | undefined>} env
 * @returns {URL | null}
 */
export function proxyFor(target, env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || "";
  if (!raw) return null;
  const host = target.hostname.toLowerCase();
  const skip = (env.NO_PROXY || env.no_proxy || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const e of skip) {
    if (e === "*") return null;
    const d = e.replace(/^\*?\./, "");
    if (host === d || host.endsWith(`.${d}`)) return null;
  }
  try {
    const u = new URL(raw);
    return u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/**
 * One HTTPS request through an HTTP CONNECT tunnel. Resolves `{ status, text }`; rejects on any
 * network, tunnel or TLS error (the caller turns that into status 0). Redirects are not followed
 * and count as a failure, as fetch's `redirect: "error"` does.
 * @param {URL} proxy
 * @param {URL} target
 * @param {string} method
 * @param {Record<string, string>} headers
 * @param {string | undefined} payload
 * @param {AbortSignal} signal
 * @returns {Promise<{ status: number, text: string }>}
 */
function viaConnect(proxy, target, method, headers, payload, signal) {
  return new Promise((resolve, reject) => {
    // A destroyed socket emits only "close", so every way out (abort, close without a clean end)
    // must settle the promise itself; otherwise request() never returns and the hook waits for
    // the watchdog. Settling twice is a no-op.
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const port = Number(target.port || 443);
    const authority = `${target.hostname}:${port}`;
    /** @type {Record<string, string>} */
    const connectHeaders = { host: authority };
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      connectHeaders["proxy-authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
    }
    const connect = httpRequest({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: "CONNECT",
      path: authority,
      headers: connectHeaders,
      signal,
    });
    connect.on("error", reject);
    connect.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT ${res.statusCode}`));
        return;
      }
      // host drives the certificate check; SNI (servername) may not be an IP address.
      const tls = tlsConnect({
        socket,
        host: target.hostname,
        ...(isIP(target.hostname) ? {} : { servername: target.hostname }),
        ALPNProtocols: ["http/1.1"],
      });
      tls.on("error", reject);
      tls.on("close", () => reject(new Error("connection closed before the response ended")));
      const onAbort = () => {
        tls.destroy();
        reject(new Error("aborted"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      tls.on("secureConnect", () => {
        /** @type {Record<string, string>} */
        const h = { ...headers, host: target.host, connection: "close" };
        if (payload !== undefined) h["content-length"] = String(Buffer.byteLength(payload));
        const lines = [`${method} ${target.pathname}${target.search} HTTP/1.1`, ...Object.entries(h).map(([k, v]) => `${k}: ${v}`)];
        // write, not end: a half-closed TLS stream makes some servers drop the request. The
        // server closes the connection after answering (Connection: close).
        tls.write(lines.join("\r\n") + "\r\n\r\n" + (payload ?? ""));
      });
      /** @type {Buffer[]} */
      const chunks = [];
      tls.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      tls.on("end", () => {
        try {
          resolve(parseResponse(Buffer.concat(chunks)));
        } catch (err) {
          reject(err);
        }
      });
    });
    connect.end();
  });
}

/**
 * Parses a complete HTTP/1.1 response (Connection: close): status line, headers, then the body.
 * The body ends where the headers say (RFC 9112 §6.3), and a reply cut off before that throws, so
 * a dropped connection becomes status 0, never a short body read as an answer:
 * - Transfer-Encoding whose last coding is `chunked` (also `gzip, chunked`): chunks up to the
 *   0-size chunk, each complete (all its bytes and its CRLF). Wins over Content-Length.
 * - Content-Length: exactly that many bytes; fewer throws "truncated", more are ignored.
 * - Neither: read to the close, which is how HTTP/1.1 ends such a body.
 * 3xx is refused like fetch's redirect: "error". Content codings are not decoded (none is asked
 * for); a coded body simply fails JSON.parse upstream.
 * @param {Buffer} raw
 * @returns {{ status: number, text: string }}
 */
export function parseResponse(raw) {
  const split = raw.indexOf("\r\n\r\n");
  if (split < 0) throw new Error("bad response");
  const head = raw.subarray(0, split).toString("latin1").split("\r\n");
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(head[0] ?? "");
  if (!m) throw new Error("bad status line");
  const status = Number(m[1]);
  if (status >= 300 && status < 400) throw new Error("redirect");
  /** @param {string} name */
  const values = (name) =>
    head
      .slice(1)
      .map((l) => /^([^:]+):(.*)$/.exec(l))
      .filter((x) => x !== null && x[1]?.trim().toLowerCase() === name)
      .map((x) => (x?.[2] ?? "").trim());
  // Several Transfer-Encoding lines are one comma list, in order.
  const codings = values("transfer-encoding").join(",").split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  let body = raw.subarray(split + 4);
  if (codings.at(-1) === "chunked") return { status, text: dechunk(body).toString("utf8") };
  const lengths = values("content-length").flatMap((v) => v.split(",")).map((v) => v.trim());
  if (codings.length === 0 && lengths.length > 0) {
    if (!lengths.every((v) => /^\d+$/.test(v) && v === lengths[0])) throw new Error("bad content-length");
    const length = Number(lengths[0]);
    if (!Number.isSafeInteger(length)) throw new Error("bad content-length");
    if (body.length < length) throw new Error("truncated");
    body = body.subarray(0, length);
  }
  return { status, text: body.toString("utf8") };
}

/**
 * The payload of a chunked body. Throws unless every chunk is complete and the 0-size chunk is
 * reached; trailers after it are ignored.
 * @param {Buffer} body
 * @returns {Buffer}
 */
function dechunk(body) {
  /** @type {Buffer[]} */
  const parts = [];
  let at = 0;
  for (;;) {
    const nl = body.indexOf("\r\n", at);
    if (nl < 0) throw new Error("truncated: no chunk size line");
    // A size, optionally followed by chunk extensions after ";".
    const sizeText = body.subarray(at, nl).toString("latin1").split(";")[0]?.trim() ?? "";
    if (!/^[0-9a-f]{1,12}$/i.test(sizeText)) throw new Error("bad chunk size");
    const size = parseInt(sizeText, 16);
    if (size === 0) return Buffer.concat(parts);
    const start = nl + 2;
    const end = start + size;
    if (body.length < end + 2) throw new Error("truncated: chunk shorter than its size");
    if (body[end] !== 0x0d || body[end + 1] !== 0x0a) throw new Error("bad chunk end");
    parts.push(body.subarray(start, end));
    at = end + 2;
  }
}
