# founder-kit

A Claude Code team kit: a plugin that reports every session to your team's server, approval gates, handoffs
between sessions, and lane files that say which repo and branch belong to which stream of work.

- **Works alone:** the handoff skill (`/founderos-hooks:handoff` writes `HANDOFF.md`), the lane file format,
  the templates, and the key guard (`scripts/check-no-keys.mjs`).
- **Needs a server:** live session reporting, token totals, stored handoffs and approvals need a server (a
  **Console**) that implements [`docs/protocol.md`](docs/protocol.md). **This kit includes no server.** With
  no Console URL set, every hook does nothing.

## Needs

- Claude Code. The live test (a session reporting to a Console, and its handoff posting) ran on 2.1.345;
  CI validates the plugin manifests with `plugin validate --strict` on 2.1.304.
- Node 18 or later on the PATH to run the plugin. Running its tests needs Node 22.12 or later.

## Install

In Claude Code:

```
/plugin marketplace add SprintZero-Studios/founder-kit
/plugin install founderos-hooks@founder-kit
```

## Configure

The install asks for four settings (change them later with `/plugin` → `founderos-hooks` → configure):

- **Console URL**: your Console's base URL. Empty means the plugin does nothing.
- **Seat**: your seat number, 1 to 9, as your team assigned it.
- **Console API key**: your per-seat key, from whoever runs your Console. It is stored in your operating
  system's credential store, not in `settings.json`. Never paste it in a chat or commit it.
- **Default lane** (optional): the lane to report on when a repo has no lane file.

Cloud sessions (claude.ai/code) take the URL and seat from environment variables and the key from a network
secret: see the plugin's [README](plugins/founderos-hooks/README.md#cloud-sessions).

## Add a lane file

Copy [`templates/founderos.json`](templates/founderos.json) to `.claude/founderos.json` in your repo and set
your lane slugs. `lane` is the repo's lane; `by_branch` sends matching branches to another lane.

## Gates

Six gates mark actions that wait for a person: `money`, `public_post`, `prod_deploy`, `secret`, `destructive`
and `scope`. "Ask before the gated action" means: the session files an approval request, polls for the
decision, and does the action only once the answer is `approve`. No answer by the expiry counts as `deny`.
Who approves each gate is your team's call. Shapes and endpoints: [`docs/protocol.md`](docs/protocol.md).

[`templates/CLAUDE.md`](templates/CLAUDE.md) is a starting `CLAUDE.md` with the gate table and session rules;
[`templates/settings.json`](templates/settings.json) lets five Console tools run without asking: `whoami`,
`read_handoff` and `get_approval` only read, while `report_status` and `write_handoff` write to your server
(a status, a stored handoff). It asks before `request_approval`. Those permissions apply only if your server
offers MCP tools under those names.

## Handoffs

`/founderos-hooks:handoff` asks Claude to write or update `HANDOFF.md` from the session's work, in the format
of [`templates/HANDOFF.md`](templates/HANDOFF.md). At compaction the plugin posts `HANDOFF.md` if the session
wrote one, or an auto-written skeleton that carries the lane's previous handoff; the next session starts with
the latest handoff in its context.

## What it sends

Session start, state changes, a redacted one-line summary of the last reply, running token totals and
`HANDOFF.md`. Never your prompts, file contents, tool inputs or outputs, or the key. Details:
[plugin README](plugins/founderos-hooks/README.md#what-it-sends).

## Turning it off

`/plugin` → `founderos-hooks` → **Disable**, or clear the Console URL. To remove it:
`/plugin uninstall founderos-hooks@founder-kit`.

## Licence

MIT, see [`LICENSE`](LICENSE). Not affiliated with Anthropic.
