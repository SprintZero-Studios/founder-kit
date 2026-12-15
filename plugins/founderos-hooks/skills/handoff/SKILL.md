---
name: handoff
description: Write or update HANDOFF.md in the repo root in the FounderOS contract-3 format from this session's work. Use before compaction, at the end of a session, or when asked for a handoff.
---

# Write HANDOFF.md (contract 3)

Write `HANDOFF.md` at the git root (create it, or replace the previous session's content). The next session starts by reading it. The plugin posts it to your Console at compaction and at session end; this skill only writes the file.

Use exactly these headings:

```markdown
# Handoff — <lane> — <task>
Session: <session id or short description> · Branch: <branch> · State: done | partial | blocked

## Done
- ...
## Next (in order)
1. ...
## Open questions / decisions needed
- ... (gate: scope | money | prod_deploy | secret | destructive | public_post)
## Files touched
- path — why
## How to verify
- command / URL / test that proves it works
```

Rules:
- `<lane>` is the lane slug from `.claude/founderos.json` (or the one you were told). `State:` is one word: `done`, `partial` or `blocked`.
- Facts only, from this session: what changed, what is left, what someone must decide. Name the approval gate for each decision.
- Never write secrets, API keys, tokens, passwords or private URLs with credentials. Refer to where a secret lives instead.
- Keep it under about 300 lines.
- Don't commit or post it unless the user asks.
