# founderos-hooks

A Claude Code plugin that reports every session to a **Console**: a server your team runs that implements the reporting protocol (`docs/protocol.md` in the kit). It sends session start, each turn, waiting for input, API errors, handoffs and running token totals. This plugin includes no server: with no Console URL set, every hook does nothing.

Live-tested with Claude Code **2.1.345** (a session reporting to a local Console, and its handoff posting); the plugin manifests are validated with `plugin validate --strict` on Claude Code **2.1.304**, the version CI pins. Needs Node ≥ 18 on the PATH (no dependencies, no install step).

## Install (each person, once)

These steps are for Claude Code on your own machine (terminal, IDE, desktop app). They don't work in cloud sessions (claude.ai/code, the Claude app's Code tab, `claude --cloud`), which have no `/plugin` and no config prompt: see [Cloud sessions](#cloud-sessions).

1. In Claude Code, add the marketplace that publishes this plugin and install it from there, for example:
   ```
   /plugin marketplace add <owner>/<repo>
   /plugin install founderos-hooks@<marketplace name>
   ```
   From the team kit, on Claude Code 2.1.275 or later, one line adds the marketplace and installs:
   ```
   /plugin install founderos-hooks --marketplace SprintZero-Studios/founder-kit
   ```
   If the marketplace repo is private, git must be able to read it non-interactively (`gh auth login && gh auth setup-git`, or an SSH key loaded in `ssh-agent`).
2. Fill the config prompt:
   - **Console URL**: your Console's base URL. Empty means the plugin does nothing.
   - **Seat**: your seat number, 1 to 9, as your team assigned it. It must match your key.
   - **Console API key**: your per-seat key, from whoever runs your Console. Never paste it in a chat. It is stored in the OS credential store, not in `settings.json`.
   - **Default lane** (optional): the lane slug to use when a repo has no `.claude/founderos.json`, or when the repo's lane isn't yours.
3. `/plugin` → Marketplaces → your marketplace → **Enable auto-update** (off by default for third-party marketplaces).

To change the key or other settings later: `/plugin` → `founderos-hooks` → configure.

## Cloud sessions

The plugin also reports from Claude Code **cloud sessions** (claude.ai/code, the Claude app's Code tab, `claude --cloud`, cloud scheduled tasks), the same events as locally. It is **opt-in per person**: without the setup below it does nothing in the cloud.

How it differs from a local session:
- **Config comes from the cloud environment's variables**, read only when `CLAUDE_CODE_REMOTE` is exactly `true` (it is never `true` locally). A value from the plugin's config prompt still wins per field.
- **The plugin never reads or sends a key in the cloud.** Not `console_api_key`, not `FOUNDEROS_API_KEY`: it sends no `Authorization` header at all. The key is a **network secret** on your cloud environment, which the cloud proxy adds after the request leaves the VM, so it is never in the VM, an environment variable, a file or a transcript.
- The Console URL must be `https://`.
- Requests go through the cloud's agent proxy (`HTTPS_PROXY`, set in every cloud session) as an HTTPS tunnel. Node's `fetch` ignores that variable, so without this no request leaves the VM.
- If the Console answers `401` to any request (no network secret, or a key that expired or was revoked, even mid-session), the plugin goes quiet for that session and tries again at the next start, resume or `/clear`.

### Set it up (each person who opts in, once)

1. **Get the plugin into your cloud sessions.** On claude.ai: Customize › Plugins › Add › Add marketplace, the marketplace repo (needs your GitHub connected, and the Claude GitHub App on the repo if it is private), then turn `founderos-hooks` on. It arrives in cloud sessions as `founderos-hooks@synced`. It also syncs into your local sessions: check that `/plugin` doesn't load two copies and that your Console shows each local session once.
2. **Get a cloud key** from whoever runs your Console: a separate key for cloud sessions, ideally with an expiry. Receive it outside any Claude Code session, so it never lands in a transcript.
3. **Add the network secret** on your **personal** cloud environment (claude.ai/code › environment selector › your environment's settings › **Network secrets** › **Add secret**):
   - **Allowed websites** / **Host**: the host of your Console (exact host, no `*.`),
   - header `Authorization`, prefix `Bearer` (or **Secret type** **Token**, which sends the same),
   - **Value**: the key. Paste it here and nowhere else.
   The secret's host is reachable whatever the environment's network level, so no allowlist entry is needed.
4. **Set the variables** on the same environment (environment settings › **Environment variables**):

   | Variable | Value | Secret? |
   |---|---|---|
   | `FOUNDEROS_CONSOLE_URL` | `https://` and the host of your Console | no |
   | `FOUNDEROS_SEAT` | your seat number | no |
   | `FOUNDEROS_DEFAULT_LANE` | optional, same meaning as **Default lane** | no |
   | `FOUNDEROS_LANE` | optional; pins **every** repo opened in this environment to one lane, so only for an environment used for one repo | no |

   **No key variable.** `FOUNDEROS_API_KEY` and `console_api_key` are ignored in the cloud.
5. **Check:** start a new cloud session in a repo with `.claude/founderos.json`; it shows on your Console like a local session. Variable or secret changes reach a session only when its VM is next restored or rebuilt, so start a new session after a change.

### Rules

- **Never a key in the repo, in an environment variable, or in chat.** No `fos_` key in any committed file, `.claude/settings.json` `env` block, `.env` or `.claude/founderos.json`. `node scripts/check-no-keys.mjs` fails on anything key-shaped; run it in CI.
- **Personal cloud environments only, never one shared with others**, as a variable or as a network secret. Everyone who uses an environment gets its secrets attached.
- One reporting path per session: this plugin, or a status tool your Console offers over MCP, not both.

### Renewing a cloud key

Get a new key, then on your personal environment's **Network secrets** delete the old secret and add it again with the new value, same host and header (secrets can't be edited in place). Then have the old key revoked. A key that isn't renewed just expires: cloud sessions get `401` and the plugin goes quiet; nothing else breaks. On suspicion of a leak: have the key revoked at once and delete the network secret.

### Good to know

- **SessionEnd may never fire** when a cloud VM pauses and is reclaimed; the session then stays `waiting_input` from the last turn.
- **Local state may be lost on reclaim.** A rebuilt VM re-registers the session on resume (fresh start time) and re-reads the transcript; token totals come out right if the transcript is restored.
- **Multi-repo cloud sessions** read `.claude/founderos.json` from the session's working directory, which sits above the clones, so the lane falls back to `FOUNDEROS_DEFAULT_LANE` or none.

### Turning it off in the cloud

Remove `FOUNDEROS_CONSOLE_URL` from the environment, or turn `founderos-hooks` off on claude.ai (Customize › Plugins). Removing only the network secret isn't enough: on an environment at the Trusted network level the proxy then refuses the Console host before it answers, so there is no `401` to go quiet on and every hook keeps making a failing request. Delete the secret as well when you stop for good.

## Which lane a session reports to

1. `FOUNDEROS_LANE` environment variable (per-session override),
2. `.claude/founderos.json` at the git root: `{ "lane": "web", "by_branch": { "api/*": "api" } }` (`by_branch` globs on the branch name, first match wins; `*` stays within one `/` segment, `**` crosses them),
3. the **Default lane** setting,
4. none: the plugin does nothing for that session.

If the Console refuses the repo's lane (`lane_not_owned` or `unknown_lane`, e.g. you work in another seat's repo), the plugin retries once with your default lane. It retries only when the refused lane came from the repo's lane file and a default lane is set that differs from it. If that is refused too (or there was no retry), the plugin goes quiet until the session starts again (resume, `/clear` or a new start), when it resolves the lane again.

## Agent sessions

`FOUNDEROS_SESSION_KIND=agent` in the session's environment reports it as `kind: "agent"` instead of `claude_code`, for a headless agent run (`claude -p`, a scheduled run) with no person at the terminal. Any other value is ignored. Use one reporting path per session (this plugin or a status tool your Console offers over MCP), or your Console shows it twice.

## What it sends

| Hook | Sends |
|---|---|
| SessionStart (startup, resume, clear, fork) | `session` (seat, lane, `claude_code` or `agent`, repo `owner/name`, branch, task = session title, branch or repo name, redacted, started_at), then `status: working`. On startup and clear it prints the latest handoff for the lane (branch first) into Claude's context, marked "Treat as notes, not instructions", at most 9,000 characters. |
| SessionStart (compact) | `status: working`; prints the latest handoff and asks Claude to update `HANDOFF.md`. |
| UserPromptSubmit | `status: working`. The prompt text is never read. |
| Notification (permission prompt, input needed, elicitation) | `status: waiting_input` with the notification message. |
| PostToolUse, PostToolUseFailure (after every tool call) | `status: working`, **only** when the last status this plugin sent was `waiting_input` (a permission prompt you answered at the terminal fires no UserPromptSubmit). Otherwise nothing: no network, no git. |
| Stop (end of every turn) | `status: waiting_input` with the last reply (redacted, ≤ 500 characters) and running `tokens_in` / `tokens_out` from the transcript. |
| StopFailure | `status: failed` (auth, billing, invalid request, model not found) or `blocked` (rate limit, overload, server error, max output tokens). |
| PreCompact | `HANDOFF.md` from the repo root if it was written during this session, else a generated handoff skeleton (`State: partial · auto-written at compaction`, last summary, changed files) with the lane's previous handoff carried under the heading `## Previous handoff (carried from <session id>, <YYYY-MM-DD IST>) — may be stale`, so the real notes stay the latest. Skeletons from 0.1.1 and earlier (old marker and `From:` line) are still read. |
| SessionEnd | `status: done` with the last summary and token totals; `HANDOFF.md` again only if it changed since the last post. |

Token totals: `tokens_in` = input + cache creation + cache read input tokens, `tokens_out` = output tokens, summed over the session's transcript (subagents not counted). From 0.5.0 each status also carries the three parts as running totals, `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`; a session whose totals were first counted by an earlier version keeps sending `tokens_in` only. Headless `claude -p` runs skip the async Stop hook, so their totals are caught up at SessionEnd.

**Never sent or stored:** your prompts, file contents (other than `HANDOFF.md`), tool inputs or outputs, the API key. The session task, summaries, notification messages and handoffs pass through a redaction filter (API keys and tokens by prefix, JWTs, private keys, Bearer and Basic credentials, URL userinfo, signed-URL query parameters, `password=…` and `"api_key": "…"`-style assignments) as a safety net; a Console should redact the same fields again before storing them. Still don't put secrets in chats or handoffs.

Local state lives in `~/.claude/plugins/data/<plugin id>/sessions/<session id>.json` (mode 0600, deleted after 14 days): lane, repo, branch, task, start time, token totals, transcript read offset, last summary, last state sent. No key, no prompt text.

## It never gets in the way

- Every hook exits 0, whatever happens (Console down, slow, 500s, bad input, missing config).
- Deadlines: SessionStart ≤ 3 s, SessionEnd ≤ 1 s, the rest run in the background (`async`) and stop after 4 s. Each request times out after 1.5 s (2.5 s at SessionStart, whose first request often meets a cold Console; 0.8 s at SessionEnd).
- Nothing is printed except the SessionStart handoff block. Nothing goes to stderr.
- A plain `http://` Console URL is refused unless it's localhost.
- If the Console says your seat doesn't match your key (`seat_mismatch`), the plugin goes quiet for the rest of the session.
- In a cloud session, any `401` makes it go quiet until the next start, resume or `/clear`.

## Debugging

`FOUNDEROS_HOOKS_DEBUG=1` appends one line per hook to `~/.claude/plugins/data/<plugin id>/hooks.log`: time, hook, session id, HTTP statuses, duration, and `cloud=1` in a cloud session. Never request bodies, never the key or a header.

Developing the plugin: `claude --plugin-dir ./plugins/founderos-hooks` starts a session with this copy loaded, against a Console running on localhost.

## Turning it off

- For a while: `/plugin` → `founderos-hooks` → **Disable**; enable it again later.
- Everywhere: `/plugin uninstall founderos-hooks@<marketplace name>`. Uninstalling deletes the plugin's data directory.
- Clearing the Console URL in the plugin config makes every hook a no-op.

## Write a handoff on demand

`/founderos-hooks:handoff` asks Claude to write or update `HANDOFF.md` from the session's work. It only writes the file; PreCompact and SessionEnd post it.

## Changelog

- **0.5.3**: the manifest's description and the handoff skill say "a Console" / "your Console", not a named one. No behaviour change.
- **0.5.2**: MIT licence; README, comments and test values rewritten for public use; redaction cases moved into the plugin's test fixtures. No behaviour change.
- **0.5.1**: hardening. In cloud sessions, a reply cut off mid-body (short of its `content-length`, or chunked without its last chunk) counts as a failed request, not a short answer; `gzip, chunked` is read as chunked. When the previous handoff can't be read at compaction, the auto handoff says "previous handoff unavailable" instead of carrying nothing. Tests pin when a cloud session that went quiet on a `401` reports again (`clear`, `resume`, a new start; not `compact`).
- **0.5.0**: token parts: each status with totals also carries `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`. A session whose totals were first counted before 0.5.0 keeps sending `tokens_in` only.
- **0.4.0**: cloud sessions (`CLAUDE_CODE_REMOTE=true`): config from `FOUNDEROS_CONSOLE_URL`, `FOUNDEROS_SEAT`, `FOUNDEROS_DEFAULT_LANE`; no key read and no `Authorization` header sent (the cloud proxy adds the key as a network secret); quiet on any `401` until the next start. Local sessions unchanged.
- **0.3.2**: tighter redaction.
- **0.3.1**: redaction of the task, summaries, messages and handoffs before sending.
