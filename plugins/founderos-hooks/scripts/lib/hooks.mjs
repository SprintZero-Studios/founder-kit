// @ts-check
// One function per hook subcommand (spec §2). Each returns the text to print on stdout
// (only session-start ever prints). Nothing here throws on Console or git failures; report.mjs
// still wraps everything and exits 0.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "./config.mjs";
import { changedFiles, gitInfo } from "./git.mjs";
import { findHandoff, injection, parseState, prepareContent, skeleton, withPrevious, withUnavailable } from "./handoff.mjs";
import { request } from "./http.mjs";
import { resolveLane } from "./lane.mjs";
import { cutRedacted, redact, redactAndCut } from "./redact.mjs";
import { loadState, pruneState, saveState, UUID_RE } from "./state.mjs";
import { readUsage, statusTokens, unreadBytes } from "./transcript.mjs";

/** @typedef {import("./config.mjs").Config} Config */
/** @typedef {import("./state.mjs").State} State */
/** @typedef {"working" | "waiting_input" | "blocked" | "done" | "failed"} SessionState */
/** A handoff row from GET /api/handoffs/latest, as injection() and withPrevious() read it. */
/** @typedef {{ lane: string, branch?: string | null, created_at?: string, session_id?: string, content: string }} Handoff */


const TASK_MAX = 200;

/**
 * The session task, redacted and cut to 200 characters so the server's second redaction can't push
 * it over.
 * @param {string} text
 */
export function taskTitle(text) {
  return cutRedacted(redact(text).trim(), TASK_MAX) || "claude session";
}

/** Watchdog per subcommand (spec §3.1); async hooks have no enforced hook timeout. */
export function deadlineFor(/** @type {string} */ sub) {
  if (sub === "session-start") return 3000;
  if (sub === "session-end") return 1000;
  return 4000;
}

/** Per-request timeout per subcommand (spec §3.1). session-start's first request often meets a
 * cold Console function, so it gets longer; the watchdog still caps every request. */
export function requestTimeoutFor(/** @type {string} */ sub) {
  if (sub === "session-start") return 2500;
  if (sub === "session-end") return 800;
  return 1500;
}

const SUMMARY_MAX = 500;
/** session-end reads the transcript only when this little is unread (a few ms). */
const SESSION_END_CATCH_UP_BYTES = 2 * 1024 * 1024;
/** pre-compact's look-up of the previous handoff (two GETs at most) before its own post. */
const PREVIOUS_LOOKUP_TIMEOUT = 800;
/** Time kept free before the watchdog, so a result that is ready can still be printed or saved. */
const DEADLINE_RESERVE = 150;
/** A request with less time than this left isn't sent: it couldn't finish, and the server might
 * commit a write the hook then reports as failed (and re-sends later). */
const MIN_REQUEST_MS = 300;

/**
 * Per-run context: config, session id, state and the HTTP statuses for the debug log.
 */
class Run {
  /**
   * @param {string} sub
   * @param {Config} cfg
   * @param {string} sessionId
   * @param {Record<string, any>} input
   * @param {Record<string, string | undefined>} env
   * @param {number} deadlineAt epoch ms when the watchdog exits the process
   * @param {number} startedAt epoch ms when the hook fired (process spawn); orders async hooks
   */
  constructor(sub, cfg, sessionId, input, env, deadlineAt, startedAt) {
    this.sub = sub;
    this.cfg = cfg;
    this.sessionId = sessionId;
    this.input = input;
    this.env = env;
    this.cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    this.timeout = requestTimeoutFor(sub);
    /** @type {number[]} */
    this.statuses = [];
    this.started = startedAt;
    this.deadlineAt = deadlineAt;
    /** @type {State} */
    this.state = loadState(cfg.dataDir, sessionId);
  }

  /** @param {State} patch */
  save(patch) {
    this.state = saveState(this.cfg.dataDir, this.sessionId, patch);
  }

  /**
   * @param {"GET" | "POST"} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {number} [timeout]
   */
  async call(method, path, body, timeout = this.timeout) {
    // Every request ends before the watchdog (minus a reserve), however many retries a path
    // takes, so what a hook already has (an injection, a state update) isn't lost to the exit.
    // A cloud 401 earlier in this same run silences the rest of it too, not only later hooks.
    if (this.state.quiet && this.state.quiet_reason === "auth") {
      this.statuses.push(0);
      return { status: 0, code: null, body: null };
    }
    const left = this.deadlineAt - Date.now() - DEADLINE_RESERVE;
    if (left < MIN_REQUEST_MS) {
      this.statuses.push(0);
      return { status: 0, code: null, body: null };
    }
    const reply = await request(this.cfg, method, path, body, Math.min(timeout, left));
    this.statuses.push(reply.status);
    if (reply.code === "seat_mismatch") this.save({ quiet: true, quiet_reason: "seat" });
    this.checkAuth(reply);
    return reply;
  }

  /**
   * Cloud sessions (hooks-cloud-sessions §3.3 rule 4, amended): the key comes only from the cloud
   * proxy's network secret. Any 401 (on any request, at any point in the session) means the seat
   * has no secret, or its key expired or was revoked; neither recovers mid-session, so go quiet
   * for the rest of the session instead of retrying on every hook. The next startup/resume/clear
   * tries again.
   * @param {import("./http.mjs").Reply} reply
   */
  checkAuth(reply) {
    if (!this.cfg.cloud) return; // local sessions: unchanged
    if (reply.status === 401) this.save({ quiet: true, quiet_reason: "auth" });
  }

  /**
   * Fills lane, repo, branch, task, started_at (and root) from git and the repo file. Used on
   * session start, and later when the state is missing (plugin enabled mid-session).
   * Returns false when no lane resolves.
   * @param {{ refresh: boolean }} opts
   */
  async resolve({ refresh }) {
    if (!refresh && this.state.lane) return true;
    const git = await gitInfo(this.cwd);
    const choice = resolveLane({ env: this.env, root: git.root, branch: git.branch, defaultLane: this.cfg.defaultLane });
    if (!choice) return false;
    const title = typeof this.input.session_title === "string" ? this.input.session_title.trim() : "";
    const name = git.repo ? git.repo.split("/")[1] : basename(git.root ?? this.cwd);
    const task = (title || (this.state.task && !refresh ? this.state.task : "") || git.branch || `${name || "claude"} session`)
      .replace(/\s+/g, " ")
      .trim();
    this.save({
      seat: this.cfg.seat,
      lane: choice.lane,
      lane_source: choice.source,
      repo: git.repo ?? undefined,
      branch: git.branch ?? undefined,
      root: git.root ?? undefined,
      task: taskTitle(task),
      started_at: this.state.started_at ?? new Date().toISOString(),
    });
    return true;
  }

  /** The contract-1 session event from state. */
  sessionEvent() {
    const s = this.state;
    return {
      type: "session",
      session_id: this.sessionId,
      seat: this.cfg.seat,
      lane: s.lane,
      kind: this.cfg.kind,
      ...(s.repo ? { repo: s.repo } : {}),
      ...(s.branch ? { branch: s.branch } : {}),
      task: s.task || "Claude Code session",
      started_at: s.started_at ?? new Date().toISOString(),
    };
  }

  /**
   * Sends the session event. If the repo file's lane is refused (lane_not_owned /
   * unknown_lane), retries once with default_lane (spec §1.4).
   */
  async sendSession() {
    let reply = await this.call("POST", "/api/events", this.sessionEvent());
    const fallback = this.cfg.defaultLane;
    if (
      (reply.code === "lane_not_owned" || reply.code === "unknown_lane") &&
      this.state.lane_source === "repo" &&
      fallback &&
      fallback !== this.state.lane
    ) {
      this.save({ lane: fallback, lane_source: "default" });
      reply = await this.call("POST", "/api/events", this.sessionEvent());
    }
    // A lane the Console refuses stays refused for the session: go quiet instead of re-sending
    // the session event from every later hook.
    // The next session start (resume, clear, a new startup) tries again.
    if (reply.code === "lane_not_owned" || reply.code === "unknown_lane") this.save({ quiet: true, quiet_reason: "lane" });
    return reply;
  }

  /**
   * Sends a status event. On 404 unknown_session, re-sends the session event once, then the
   * status once (spec §3.1).
   * @param {{ state: SessionState, summary?: string } & ReturnType<typeof statusTokens>} fields
   */
  async sendStatus(fields) {
    const build = () => ({ type: "status", session_id: this.sessionId, lane: this.state.lane, ...fields });
    // Recorded before sending, so a post-tool hook that starts while this request is in flight
    // already sees it (spec PR 3 §6). Restored if the Console never took it, so a later
    // post-tool still sends the `working` a failed one missed.
    const previous = this.state.last_state;
    this.save({ last_state: fields.state });
    let reply = await this.call("POST", "/api/events", build());
    if (reply.code === "unknown_session" && !this.state.quiet) {
      const session = await this.sendSession();
      if (session.status === 200 || session.status === 201) reply = await this.call("POST", "/api/events", build());
    }
    if (reply.status !== 200 && loadState(this.cfg.dataDir, this.sessionId).last_state === fields.state) {
      this.save({ last_state: previous });
    }
    return reply;
  }

  /**
   * Posts a handoff. On 404 unknown_session, sends the session event once and retries.
   * @param {{ state: string, content: string }} handoff
   * @param {{ retry: boolean }} opts
   */
  async postHandoff(handoff, { retry }) {
    const build = () => ({
      session_id: this.sessionId,
      lane: this.state.lane,
      ...(this.state.repo ? { repo: this.state.repo } : {}),
      ...(this.state.branch ? { branch: this.state.branch } : {}),
      ...handoff,
    });
    let reply = await this.call("POST", "/api/handoffs", build());
    if (retry && reply.code === "unknown_session" && !this.state.quiet) {
      const session = await this.sendSession();
      if (session.status === 200 || session.status === 201) reply = await this.call("POST", "/api/handoffs", build());
    }
    return reply;
  }

  /**
   * HANDOFF.md written this session, or null: mtime ≥ started_at, and content different from
   * what the file held when the session started (a checkout or pull also bumps the mtime).
   */
  freshHandoff() {
    const file = findHandoff(this.state.root, this.cwd);
    const since = Date.parse(this.state.started_at ?? "");
    if (!file || !Number.isFinite(since) || file.mtimeMs < since) return null;
    if (this.state.handoff_start_hash === hashContent(file.content)) return null;
    return file;
  }

  /** Remembers HANDOFF.md's content hash at the session's first start ("" = no file). */
  recordStartHandoff() {
    if (this.state.handoff_start_hash !== undefined) return;
    const file = findHandoff(this.state.root, this.cwd);
    this.save({ handoff_start_hash: file ? hashContent(file.content) : "" });
  }

  log() {
    if (!this.cfg.debug || !this.cfg.dataDir) return;
    try {
      mkdirSync(this.cfg.dataDir, { recursive: true, mode: 0o700 });
      const line = [new Date().toISOString(), this.sub, this.sessionId, this.statuses.join(",") || "-", `${Date.now() - this.started}ms`];
      if (this.cfg.cloud) line.push("cloud=1");
      appendFileSync(join(this.cfg.dataDir, "hooks.log"), line.join(" ") + "\n", { mode: 0o600 });
    } catch {
      // ignore
    }
  }
}

/**
 * Runs one subcommand. Returns stdout text ("" for none).
 * @param {string} sub
 * @param {string | undefined} arg
 * @param {unknown} input parsed hook stdin
 * @param {Record<string, string | undefined>} env
 * @param {number} [deadlineAt] epoch ms when the watchdog exits the process
 * @param {number} [startedAt] epoch ms when the hook fired (report.mjs: process start)
 * @returns {Promise<string>}
 */
export async function runHook(sub, arg, input, env, deadlineAt = Date.now() + deadlineFor(sub), startedAt = Date.now()) {
  const handler = Object.hasOwn(HANDLERS, sub) ? HANDLERS[sub] : undefined;
  if (!handler) return "";
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "";
  const hook = /** @type {Record<string, any>} */ (input);
  // Subagent contexts (and compaction's own summarizer) carry agent_id: not this session's turns.
  if (hook.agent_id !== undefined && hook.agent_id !== null) return "";
  const sessionId = typeof hook.session_id === "string" ? hook.session_id : "";
  if (!UUID_RE.test(sessionId)) return "";

  const cfg = loadConfig(env);
  if (!cfg) return "";

  const run = new Run(sub, cfg, sessionId, hook, env, deadlineAt, startedAt);
  // A refused lane (or, in a cloud session, a refused key) silences the session until it starts
  // again; the lane may resolve differently (or be granted, or the network secret be added) by
  // then. A seat mismatch stays silent.
  const retryable = run.state.quiet_reason === "lane" || run.state.quiet_reason === "auth";
  if (run.state.quiet && retryable && sub === "session-start" && hook.source !== "compact") {
    run.save({ quiet: false, quiet_reason: undefined });
  }
  if (run.state.quiet) return "";
  try {
    return await handler(run, arg);
  } finally {
    run.log();
  }
}

/** @type {Record<string, (run: Run, arg: string | undefined) => Promise<string>>} */
const HANDLERS = {
  async "session-start"(run) {
    pruneState(run.cfg.dataDir);
    const source = typeof run.input.source === "string" ? run.input.source : "startup";
    const compact = source === "compact";
    if (!(await run.resolve({ refresh: !compact }))) return "";
    run.recordStartHandoff();

    const wantInject = source === "startup" || source === "clear" || compact;
    const lane = run.state.lane;
    // The fetch runs beside the session event. If that event fell back to default_lane, the
    // fetch for the lane the session actually reports to starts at once, beside the status.
    /** @type {Promise<string> | null} */
    let refetch = null;
    const laneChanged = () => {
      if (wantInject && !refetch && run.state.lane !== lane && !run.state.quiet) refetch = fetchInjection(run, compact);
    };
    const report = async () => {
      if (compact) {
        // A status can re-send the session (unknown_session) and fall back to default_lane too.
        await run.sendStatus({ state: "working" });
        laneChanged();
        return;
      }
      const session = await run.sendSession();
      laneChanged();
      if (session.status === 200 || session.status === 201) await run.sendStatus({ state: "working" });
    };
    const [, first] = await Promise.all([report(), wantInject ? fetchInjection(run, compact) : Promise.resolve("")]);
    if (run.state.quiet) return ""; // seat_mismatch, a refused lane or a cloud 401 silences the session
    return refetch ? refetch : first;
  },

  async prompt(run) {
    run.save({ last_prompt_at: Date.now() });
    if (!(await run.resolve({ refresh: false }))) return "";
    await run.sendStatus({ state: "working" });
    return "";
  },

  async notification(run) {
    if (!(await run.resolve({ refresh: false }))) return "";
    // Async hooks race: if a tool finished after this prompt appeared (answered at once), its
    // post-tool may already have run and found nothing to undo. The prompt is over: send nothing.
    if ((loadState(run.cfg.dataDir, run.sessionId).last_tool_at ?? 0) > run.started) return "";
    await run.sendStatus({ state: "waiting_input", summary: redactAndCut(run.input.message, SUMMARY_MAX) });
    return "";
  },

  // PostToolUse / PostToolUseFailure, after every tool call: a permission prompt answered at
  // the terminal fires no UserPromptSubmit, so the first tool that finishes after a
  // `waiting_input` reports `working` again (spec PR 3 §6). Any other time: no network, no git
  // (one small state write).
  async "post-tool"(run) {
    // Recorded first, so a Notification hook still starting up sees that a tool already finished.
    run.save({ last_tool_at: run.started });
    if (run.state.last_state !== "waiting_input") return "";
    if (!(await run.resolve({ refresh: false }))) return "";
    await run.sendStatus({ state: "working" });
    return "";
  },

  async stop(run) {
    if (!(await run.resolve({ refresh: false }))) return "";
    let usage = readUsage(run.input.transcript_path, run.state);
    const summary = redactAndCut(run.input.last_assistant_message, SUMMARY_MAX);
    const disk = loadState(run.cfg.dataDir, run.sessionId);
    // Async hooks can finish out of order: if the next prompt has already started, report
    // `working` (with the totals) rather than overwrite it with `waiting_input`.
    const nextTurn = (disk.last_prompt_at ?? 0) > run.started;
    // A later Stop that already read further wins: never move the totals or offset backwards.
    if ((disk.transcript_offset ?? 0) > usage.transcript_offset) {
      usage = readUsage(undefined, disk);
      run.save(summary && !nextTurn ? { last_summary: summary } : {});
    } else {
      run.save({ ...usage, ...(summary ? { last_summary: summary } : {}) });
    }
    await run.sendStatus({
      state: nextTurn ? "working" : "waiting_input",
      ...(summary ? { summary } : {}),
      ...statusTokens(usage),
    });
    return "";
  },

  async "stop-failure"(run, arg) {
    if (!(await run.resolve({ refresh: false }))) return "";
    const type = typeof run.input.error === "string" && /^[a-z_]{1,40}$/.test(run.input.error) ? run.input.error : "see session";
    await run.sendStatus({ state: arg === "failed" ? "failed" : "blocked", summary: `Turn ended on an API error: ${type}` });
    return "";
  },

  async "pre-compact"(run) {
    if (!(await run.resolve({ refresh: false }))) return "";
    const file = run.freshHandoff();
    if (file && file.mtimeMs === run.state.handoff_posted_mtime) return ""; // already posted, unchanged
    if (file) {
      const reply = await run.postHandoff({ state: parseState(file.content), content: prepareContent(file.content) }, { retry: true });
      if (reply.status === 201) run.save({ handoff_posted_mtime: file.mtimeMs });
      return "";
    }
    // Short timeouts on the look-up keep the post inside the 4 s watchdog; without it the
    // skeleton goes up alone.
    const [files, previous] = await Promise.all([
      changedFiles(run.state.root ?? run.cwd, 50),
      fetchLatest(run, PREVIOUS_LOOKUP_TIMEOUT),
    ]);
    const base = skeleton({
      lane: /** @type {string} */ (run.state.lane),
      task: run.state.task ?? "session",
      sessionId: run.sessionId,
      branch: run.state.branch,
      lastSummary: run.state.last_summary,
      files,
    });
    // A failed look-up says so (hooks-hardening-1 §3.1) rather than posting a bare skeleton that
    // reads as if the lane had no earlier handoff.
    const content = previous.error ? withUnavailable(base) : withPrevious(base, previous.handoff);
    await run.postHandoff({ state: "partial", content: prepareContent(content) }, { retry: true });
    return "";
  },

  async "session-end"(run) {
    // State only (no git), to stay inside SessionEnd's 1.5 s budget. One exception: a headless
    // `claude -p` process exits before its async Stop hook runs, so the last turn's tokens are
    // caught up here when the unread part of the transcript is small.
    if (!run.state.lane) return "";
    const unread = unreadBytes(run.input.transcript_path, run.state.transcript_offset);
    if (unread !== null && unread > 0 && unread <= SESSION_END_CATCH_UP_BYTES) {
      run.save(readUsage(run.input.transcript_path, run.state));
    }
    const s = run.state;
    const status = run.sendStatus({
      state: "done",
      ...(s.last_summary ? { summary: s.last_summary } : {}),
      ...statusTokens(s),
    });
    const file = run.freshHandoff();
    const handoff =
      file && file.mtimeMs !== s.handoff_posted_mtime
        ? run.postHandoff({ state: parseState(file.content), content: prepareContent(file.content) }, { retry: false }).then((reply) => {
            if (reply.status === 201) run.save({ handoff_posted_mtime: file.mtimeMs });
          })
        : Promise.resolve();
    await Promise.all([status, handoff]);
    return "";
  },
};

/**
 * The latest handoff for lane + branch, else for the lane. `handoff` is null when there is none
 * (a real 404 not_found); `error` is true when the look-up failed (status 0 from a timeout, a
 * dropped or cut-off reply, a skipped request; a 401, a 5xx, or a 200 without usable content), so
 * a failure never reads as "no handoff".
 * @param {Run} run
 * @param {number} [timeout]
 * @returns {Promise<{ handoff: Handoff | null, error: boolean }>}
 */
async function fetchLatest(run, timeout) {
  const lane = /** @type {string} */ (run.state.lane);
  const branch = run.state.branch;
  const get = (/** @type {Record<string, string>} */ q) =>
    run.call("GET", `/api/handoffs/latest?${new URLSearchParams(q)}`, undefined, timeout);
  const none = (/** @type {{ status: number, code: string | null }} */ r) => r.status === 404 && r.code === "not_found";
  let reply = branch ? await get({ lane, branch }) : { status: 404, code: "not_found", body: null };
  if (none(reply)) reply = await get({ lane });
  if (none(reply)) return { handoff: null, error: false };
  const body = reply.body;
  if (reply.status !== 200 || !body || typeof body.content !== "string" || !body.content) return { handoff: null, error: true };
  return { handoff: body, error: false };
}

/**
 * The SessionStart injection block for the latest handoff, or "" (none, or the look-up failed).
 * @param {Run} run
 * @param {boolean} compact
 */
async function fetchInjection(run, compact) {
  const { handoff } = await fetchLatest(run);
  return handoff ? injection(handoff, compact) : "";
}

/** @param {string} content */
function hashContent(content) {
  return createHash("sha256").update(content).digest("hex");
}
