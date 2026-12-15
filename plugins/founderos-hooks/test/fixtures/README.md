# Fixtures

Captured from Claude Code **2.1.304** on 2026-10-20 with a throwaway capture plugin (`claude -p … --plugin-dir`, not committed). Paths, the session id, prompt text and assistant text are scrubbed; every other field is as captured.

| File | Source |
|---|---|
| `session-start.startup.json`, `user-prompt-submit.json`, `stop.json`, `session-end.json` | real |
| `session-start.resume.json`, `pre-compact.json`, `session-start.compact.json`, `post-compact.json`, `subagent-stop.json` | real (`--resume` + `/compact`) |
| `transcript.jsonl` | real, one session: a turn with text + two parallel tool calls, then a final answer. Content scrubbed, `usage` kept. |
| `post-tool-use.json`, `post-tool-use-failure.json` | real, captured 2026-10-22 from 2.1.304 (`claude -p` with an allowed `Bash(echo:*)` and `Bash(false)`, async capture hooks). Tool input/output scrubbed. |
| `notification.json` | **hand-written** from the hooks reference (not reproducible headless) |
| `stop-failure.json` | **hand-written** from the hooks reference (an unknown `--model` fails before any API call, so no StopFailure fired) |
| `redaction-cases.json`, `redaction-cases.ts` | **hand-written** redaction cases and their loader; every value is fake, and key-shaped values are built at run time from `{{S*N}}` |

Findings that shaped the parsers:
- `SessionStart` has no `session_title` in 2.1.304 (startup, resume or compact); `task` falls back to the branch.
- `SessionEnd` from `claude -p` reports `reason: "other"`.
- Compaction runs as a subagent: a `SubagentStop` with `agent_id` fires. Events with `agent_id` are ignored.
- One API message is written as several transcript lines (one per content block) that share `message.id` and repeat the same `usage`. Dedupe by `message.id` is required.
- Transcript usage fields match spec §3.3: `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`. Synthetic assistant lines (e.g. API errors) carry zero usage and a non-`msg_` id.
- Expected totals for `transcript.jsonl`: `tokens_in` 72,878, `tokens_out` 248.
- `PostToolUse` (2.1.304) carries the common fields plus `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `duration_ms`; `PostToolUseFailure` has `error`, `is_interrupt` instead of `tool_response`. Both fire with `async: true`. `PostToolUse` fires only after a tool **succeeds**; a tool that fails after a permission prompt fires `PostToolUseFailure` instead, so the plugin hooks both (PR 3 §6).
