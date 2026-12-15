# <Project name>

Mission: <one or two sentences: what this repo is for and who it serves>.

## Read first
- `HANDOFF.md`: where the last session stopped.
- `specs/`: the build spec for the task you were given, if there is one.

## Stack
<Languages, frameworks, hosting, database. How to run it locally. How to run the tests.>

## Lane
This repo reports on lane `<lane>` (`.claude/founderos.json`). Branches that belong to another lane are mapped
there with `by_branch`.

## Gates

Some actions wait for a person's approval. Before a gated action, ask for approval (your Console's
`request_approval`, or the person in the chat if you have no Console) and do it only once the answer is
`approve`. No answer by the expiry (24 hours unless your team sets another) counts as `deny`.

| Gate | Examples | Who approves |
|---|---|---|
| `money` | Paid signups, plan upgrades, ad spend, pricing changes | <named approver> |
| `public_post` | Posts, public pages, emails, making a repo public | <named approver> |
| `prod_deploy` | Production deploys, production database migrations | <lane owner> |
| `secret` | Creating or rotating keys, sharing credentials | <named approver> |
| `destructive` | Deletes, data migrations that drop or rewrite | <lane owner> |
| `scope` | Changing what a product is, killing a feature | <named approver> |

Three approval tiers:
1. **Nobody:** everyday work inside the task (code, tests, docs, branches, pull requests).
2. **Lane owner:** `prod_deploy` and `destructive`, including the owner's own sessions.
3. **A named approver:** `money`, `public_post`, `secret` and `scope`, including the approver's own requests.

## How work moves

1. **Spec:** a short build spec in `specs/<name>.md`, agreed before the build.
2. **Build:** one branch and one pull request per task. Deliberate departures from the spec are written into
   the spec in the same pull request.
3. **Review:** a fresh session (or another person) reviews the pull request before merge.
4. **Merge:** by the lane owner, after green CI; a merge that deploys to production is `prod_deploy`.
5. **Status:** the session reports `done`, `blocked` or `waiting_input`, and updates `HANDOFF.md`.

## Session rules

- Git hooks are never skipped (no `--no-verify`). If a hook is broken, say so; don't route around it.
- One task per session.
- Write `HANDOFF.md` before compaction and at the end of every session.
- No secrets in chats, prompts, commits, handoffs or status summaries. Test values that look like keys are
  built at run time.
- Ask before any gated action; never treat a request as approved until the answer says `approve`.
