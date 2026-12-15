# Console protocol

What a server (a **Console**) must do for the `founderos-hooks` plugin 0.5.3 to report to it, and the shapes a
team uses for approval gates and handoffs. This kit includes no server; this file describes what one answers.

All bodies are JSON (`content-type: application/json`), UTF-8.

## 1. Authentication

- Each seat has its own API key. A local session sends it as `Authorization: Bearer <key>`.
- A cloud session sends **no** `Authorization` header: the cloud environment's network secret adds it after
  the request leaves the VM. The server can't tell the two apart and needn't.
- The server works out the seat from the key. A request whose body names a different seat is refused with
  `seat_mismatch` (§5).
- Store keys hashed, never in clear text. The plugin refuses a plain `http://` Console URL unless the host is
  localhost.

## 2. Events: `POST /api/events`

One event per request. Two types come from the plugin.

```jsonc
// session: once at start (and again on resume, /clear, or when the server says unknown_session)
{ "type": "session", "session_id": "uuid", "seat": 3, "lane": "web",
  "kind": "claude_code | chat | agent", "repo": "owner/name", "branch": "feat/x",
  "task": "short task title", "started_at": "ISO-8601" }

// status: any time; at least on start, waiting, done and failed
{ "type": "status", "session_id": "uuid", "lane": "web",
  "state": "working | waiting_input | blocked | done | failed",
  "summary": "one or two sentences", "task_ref": "optional ticket or PR",
  "tokens_in": 0, "tokens_out": 0,
  "input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0 }
```

- `repo`, `branch`, `summary`, `task_ref` and the three token parts are optional. `kind` is `agent` for a
  headless run with no person at the terminal.
- Lane slugs are lowercase letters, digits and `-`, 2 to 40 characters. Which lanes exist and which seat owns
  which is the team's choice, kept on the server.
- Answers: `201` when a session is new, `200` when it was known, `200` for a status.

### Token counting

Every reporter counts the same way, so costs compare across lanes:
- `tokens_in` = input + cache-creation + cache-read input tokens; `tokens_out` = output tokens.
- They are **running totals for the session**: the latest value wins; never add them up.
- The three parts, named as the Claude API returns them (`input_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`), are optional running totals too. When present, `tokens_in` equals their sum. A
  reporter that can't split sends only `tokens_in`. Store the parts separately if you price them: cache reads
  cost much less than input.

### Claude Code hook mapping

| Hook | Event |
|---|---|
| `SessionStart` | `session`, then `status: working` |
| `UserPromptSubmit` | `status: working` |
| `Notification` (permission prompt, input needed) | `status: waiting_input` |
| `PostToolUse`, `PostToolUseFailure` | `status: working`, sent only right after a `waiting_input` (a permission prompt answered at the terminal) |
| `Stop` (the end of every turn) | `status: waiting_input`, with running token totals |
| `StopFailure` (the turn ended on an API error) | `status: failed` or `blocked` |
| `PreCompact` | write and post `HANDOFF.md` (§4) |
| `SessionEnd` | `status: done`, with the last summary and token totals |

## 3. Approvals

A session asks before a gated action and goes ahead only on `approve`. The request blocks the work that needs
it, not the whole session.

```jsonc
// approval request (requester → server)
{ "type": "approval_request", "id": "uuid", "session_id": "uuid", "lane": "web",
  "gate": "money | public_post | prod_deploy | secret | destructive | scope",
  "title": "Deploy the scheduler to production",
  "detail": "what, why, risk, how to roll back",
  "options": ["approve", "deny"], "on_timeout": "deny",
  "expires_at": "ISO-8601 (optional)" }

// approval decision (server → requester)
{ "type": "approval_decision", "id": "uuid", "decision": "approve | deny",
  "by": "approver", "note": "optional", "at": "ISO-8601" }
```

### Gates

| Gate | Examples | Who approves |
|---|---|---|
| `money` | Paid signups, plan upgrades, ad spend, pricing changes | your team decides |
| `public_post` | Posts, public pages, emails | your team decides |
| `prod_deploy` | Production deploys, production database migrations | your team decides |
| `secret` | Creating or rotating keys, sharing credentials | your team decides |
| `destructive` | Deletes, data migrations that drop or rewrite | your team decides |
| `scope` | Changing what a product is, killing a feature | your team decides |

### Expiry and decisions

- A request may carry `expires_at`. Without one, it expires 24 hours after it was created (a server setting).
  **Unanswered at expiry counts as `deny`.**
- The requester polls `GET /api/approvals/:id`, which returns `pending | approve | deny | expired` and the
  decision fields. Push or webhook delivery can come later without changing this.
- If the approver is also the requester (a person approving their own session's request), record the decision
  with `"self": true` so it can be reviewed later.

The plugin itself sends no approval requests; sessions ask through an MCP tool your server may offer
(`request_approval`, polled with `get_approval`).

## 4. Handoffs

### Endpoints

Same key as `POST /api/events`.

- `POST /api/handoffs` stores one:
  `{ "session_id": "uuid", "lane": "web", "repo": "owner/name", "branch": "feat/x", "state": "done | partial | blocked", "content": "<HANDOFF.md>" }`
  (`repo` and `branch` optional). Answer `201` when stored. `content` is at most 100,000 characters.
- `GET /api/handoffs/latest?lane=&branch=` returns the newest one for the lane and branch:
  `{ "lane": "web", "branch": "feat/x", "created_at": "ISO-8601", "session_id": "uuid", "content": "…" }`.
  `branch` is optional. With no match, answer `404` with code `not_found`; the plugin then asks again with the
  lane alone.

### `HANDOFF.md` format

Written at the end of every session, or before compaction. The next session starts by reading it.

```markdown
# Handoff — <lane> — <task>
Session: <id> · Branch: <branch> · State: done | partial | blocked

## Done
- ...
## Next (in order)
1. ...
## Open questions / decisions needed
- ... (gate: scope | money | ...)
## Files touched
- path — why
## How to verify
- command / URL / test that proves it works
```

### Compaction

When a session compacts without having written `HANDOFF.md`, an auto-written handoff is posted instead. Its
header line ends `State: partial · auto-written at compaction`. If it carries the lane's previous handoff,
that goes under the heading "Previous handoff (carried from <session>, <date>) — may be stale".

## 5. Errors the plugin acts on

An error answer is `{ "error": { "code": "<code>", "message": "…" } }`. The plugin reads `error.code`:

| Answer | Plugin does |
|---|---|
| `401` (any code) | In a cloud session: goes quiet until the next start, resume or `/clear`. |
| `seat_mismatch` | The key's seat isn't the seat sent: goes quiet for the rest of the session. |
| `lane_not_owned` | The seat may not report on that lane. If the lane came from the repo's lane file and a default lane is set that differs from it, retries once with the default lane; otherwise, or if that is refused too, goes quiet until the next start. |
| `unknown_lane` | No such lane: same as `lane_not_owned`. |
| `404` `unknown_session` | On a status or handoff: sends the `session` event once, then the request again. |
| `404` `not_found` | On `GET /api/handoffs/latest`: no handoff for that lane (and branch). |

Anything else (a timeout, a `5xx`, a redirect) is a failed request: the plugin drops it and carries on. Every
hook exits 0 whatever the server answers.

## 6. The lane file

`.claude/founderos.json` at a repo's git root says which lane the repo reports on:

```json
{ "lane": "web", "by_branch": { "api/*": "api", "docs/**": "docs" } }
```

- `by_branch` globs on the branch name; the first match wins. `*` matches within one `/` segment, `**` across
  segments, `?` one character; everything else is literal.
- With no `by_branch` match, `lane` applies.
- Order of choice: the `FOUNDEROS_LANE` environment variable, then this file, then the plugin's default lane
  setting, then none (the plugin does nothing for that session).
