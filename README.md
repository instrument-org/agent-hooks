# @instrument-org/agent-hooks

Shared agent hook scripts for Instrument repos, consumed via GitHub dep. `agent-reference.json` declares every consuming repo, so `agent-reference status` lists what a change here has to be rolled out to; add a repo there when it starts depending on this package.

## Usage

In `.claude/settings.json` and `.codex/hooks.json`, point hook commands at:

```
d=$(git -C "${CLAUDE_PROJECT_DIR:-.}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0; node "$(dirname "$d")/node_modules/@instrument-org/agent-hooks/format.mjs"
```

It asks from the project's folder rather than the one the session is in, which may be a stranger's: a repository unpacked inside the project would otherwise have its own `node_modules/@instrument-org/agent-hooks/format.mjs` run as the hook. Codex sets no `CLAUDE_PROJECT_DIR`, so there it asks from the session's folder. The same goes for any other hook a repo finds this way.

The guard skips the hook when the session's folder is no longer a checkout, most often a worktree removed while a session was still in it; without it every hook after that fails on `/node_modules/...`. The common dir finds the primary checkout's `node_modules` from a worktree that has none of its own. Codex reads a hook's stdout as JSON, so there the skip is `|| { printf '{}'; exit 0; }`.

Claude Code runs it on `PreToolUse` (`Bash`), `PostToolUse` (`Edit|Write|Bash`), `UserPromptSubmit`, `Stop` and `SubagentStop`; `docs/architecture/format-hook.md` says what each does.

## Landing

`land.sh` lands a linked worktree on its target branch: rebase, check, fast-forward, push, remove the worktree. Landings take turns through a queue under the shared git dir, the longest waiting first, and the one whose turn it is takes the branches waiting behind it into a batch it checks once; a batch that fails lands each branch alone. Its header has the details and options.

A consuming repo provides `scripts/land-checks.sh` (`preview|all|types <target>`, checking `git diff <target>...HEAD`) and a `scripts/land.sh` that starts this one from the worktree's own `node_modules`, falling back to the primary checkout's:

```sh
#!/usr/bin/env bash
for root in "$(git rev-parse --show-toplevel)" "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"; do
  [[ -f "$root/node_modules/@instrument-org/agent-hooks/land.sh" ]] && exec bash "$root/node_modules/@instrument-org/agent-hooks/land.sh" "$@"
done
echo "land: agent-hooks is not installed; run pnpm install" >&2
exit 1
```

A repo whose `land-checks.sh` answers `modes` with a list naming `chosen` leaves the checks to whoever is landing. They run the ones their change needs beforehand, and `land.sh` runs none: it holds the turn only to rebase, fast-forward and push.

`check-slots.sh` is what bounds landings, and any other heavy check a repo's hooks run, to a number at once across every checkout; source it and see its header.

`check-slot.mjs` runs one command under such a limit, shared by every repo on the computer, for a check that sessions start themselves: `node check-slot.mjs types 2 tsc --noEmit`. Commands of every name also share one total, a place for every four cores, so tests, type checks and builds together stay within what the computer can run; a landing's checks are left out of it. A package script reaches it through a script of the consuming repo's own (`scripts/tsc.ts`) that looks in the checkout's `node_modules`, then the primary checkout's, and runs the command alone when neither has it, so a worktree that has not installed since still checks its types.

## Updating

1. Edit, verify with the scripts below, push, tag
2. In each consuming repo `agent-reference.json` lists: `pnpm update @instrument-org/agent-hooks`
3. Commit the lockfile bump

## Verifying a change

Both scripts run against a real consuming repo (one with `node_modules` installed) and confine their fixtures to a temp directory inside it, removed on exit. Neither touches anything else, apart from what `smoke.mjs` leaves in the repo's git folder (two temporary entries in its list of worktrees, and two commits on no branch), which matters because a consuming repo usually has work in progress.

```sh
# land.sh's queue and batches, in throwaway repositories, check-slot.mjs's slots,
# and which checkouts format.mjs acts in
node --test test/*.test.mjs

# 73 behavioural assertions: what formats when, what is left alone,
# the parallel-agent scoping guarantee, nested worktrees, blocking,
# related tests and their deadline, shell edits, package rules, notes,
# and degenerate input
node scripts/smoke.mjs <path-to-consuming-repo>

# turn and shell command cost, cold and warm, optionally compared against any git ref
node scripts/bench.mjs <path-to-consuming-repo> --packages 3 --baseline HEAD~1
```

Read `docs/findings/hook-performance.md` before taking a timing by hand. A cold first run inflates results, and there are a few other traps that produce confidently wrong numbers.

## Docs

- `docs/architecture/format-hook.md` — events, the session ledger, pipeline order, and why each piece is shaped the way it is
- `docs/findings/hook-performance.md` — where the time goes, how to measure it, and what is not worth trying
