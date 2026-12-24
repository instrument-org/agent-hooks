# Format hook

`format.mjs` is a single executable that every consuming repo wires into its agent runtime. It reads one JSON payload on stdin, does its work, and writes one JSON object on stdout. It never exits non-zero: a hook that fails loudly on an unrelated problem would block every turn, so all errors are caught, logged to stderr, and swallowed.

## Why it exists

The repos enforce a few mechanical rules: formatting, Tailwind class order, and whatever else oxlint can autofix. An agent writing code cannot reliably satisfy those while also solving the actual problem, and asking it to would burn a fix-lint-fix cycle on every file. The hook applies them instead, so the agent instruction can be "don't hand-format, expect files to change after you write them". What it cannot fix it hands back in the same turn, so the agent never has to run lint by hand to find it.

That instruction is only true because the hook runs. If the hook stops working, the guidance in the consuming repos becomes actively wrong.

## Events

| Event                           | Source      | Work                                                                               |
| ------------------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `PostToolUse` (`Edit`, `Write`) | Claude Code | oxfmt the one file, record it                                                      |
| `UserPromptSubmit`              | Claude Code | tell the agent which related tests did not finish                                  |
| `PreToolUse` (`Bash`)           | Claude Code | the same, and note the checkout's dirty files and their mtimes                     |
| `PostToolUse` (`Bash`)          | Claude Code | oxfmt and record each dirty file the command changed                               |
| `PostToolUse` (`apply_patch`)   | Codex       | oxfmt each patched file, record them                                               |
| `afterFileEdit`                 | Cursor      | oxfmt the one file, record it                                                      |
| `Stop` / `stop`                 | all         | format + lint-fix the turn's edits, report what remains, what knip finds unused, related tests that fail, and the repo's own `scripts/turn-end.ts` |
| `SubagentStop`                  | Claude Code | the same as `Stop`, for the subagent's own edits                                    |

Cursor sends camelCase event names and Claude Code sends PascalCase; `normalizeEventName` folds them together. The blocking report is gated on the raw `hook_event_name === "Stop"` rather than the normalized value, because only Claude Code honours the block contract.

## The session ledger

Every recorded edit is appended to `<tmp>/instrument-agent-hooks/<session>.txt`. The ledger is the hook's answer to two problems:

**Parallel agents.** More than one agent may work in the same checkout. Acting on the repo's dirty set would mean rewriting files another agent is midway through editing. Everything at `Stop` is therefore scoped to what _this_ session edited.

**Repeated work.** `Stop` consumes the ledger by renaming it aside before reading, so each turn end processes only the edits made since the previous one instead of replaying the whole session. Edits arriving while a turn runs land in a fresh file and are picked up next time. The renamed file (`.pending`) goes once the checks are over, so a `Stop` the person interrupts leaves its edits for the next one, which checks them with its own.

**Subagents.** A subagent's hook payloads carry its parent's `session_id` and its own `agent_id`, so its edits go to `<session>.<agent>.txt` and are checked at its `SubagentStop`, which blocks the subagent the same way `Stop` blocks a turn. A shared ledger would have the parent's turn end, which an orchestrating session reaches each time a background task reports, check files a subagent is still writing, and the subagent would never hear about its own lint. The caller is handed only a subagent's last message, so the block also asks for the full report again; without that, a reply about the lint fix is all the caller sees.

Files older than a week are pruned on each `Stop`.

**Scratch.** `Stop` leaves out every file git ignores, such as a probe script in `.tmp/` or a `*.local/` note, since the turn made it for itself and it never lands. A tracked file under an ignored folder is still checked. Vitest reads no `.gitignore`, so `vitest related` is also given each package's gitignored folders as excludes: a probe test left in `.tmp/` imports the code it probes, and would otherwise run, and fail, for every session that edits that code.

## Shell edits

An agent writes files from Bash as well as through Edit and Write: a heredoc, `sed -i`, a script. Nothing in a Bash event names those files, and before this they reached neither the immediate format nor the Stop sweep. So `PreToolUse` on Bash notes every changed or untracked file with its mtime, in the session's checkout and in each checkout of the same repository the command `cd`s or `pushd`es into (with `~` and `$VAR` expanded), so a session in the primary checkout that edits its worktree from Bash is covered, (`git status`, about 25ms), and `PostToolUse` records each one whose mtime moved, or that became dirty, during the command, formatting it like an Edit. The two together add about 160ms to a Bash call, almost all of it Node starting twice.

A file counts only when the command's text spells its path as seen from a directory the command runs in (the session's, or one it `cd`s into), or absolutely, so a bare name counts only in the folder that holds the file. A name alone was not enough: an agent writing `routes/location.ts` was handed a parallel agent's `permissions/location.ts`. Without that, a parallel agent that saved a file in the same checkout during a long command was taken for this session's work and handed back to it to fix, which happened within the first hour. A heredoc, `sed -i` and a script written inline all name what they write; a generator or a script file that writes paths it never names is missed, as is a command that reaches another checkout without a `cd` (`git -C`, an absolute path).

## Pipeline order

At `Stop`, for the files this turn edited:

1. the checkout's own `scripts/turn-end.ts --regenerate`, when it has one
2. `typos --write-changes` over every edited file, whatever its type
3. `oxfmt` over everything formattable
4. `oxlint --fix` over the lintable subset, plus `--type-aware --quiet` when reporting
5. `oxfmt` again, but only over files a fixer actually rewrote
6. `knip`, when reporting and the turn edited code or a `package.json`
7. `vitest related`, when reporting, alongside knip
8. the checkout's own `scripts/turn-end.ts`, when reporting

A repo's own checks live in that repo, so they change with its code and a checkout runs the version it has: `scripts/turn-end.ts`, given the turn's edited files in the checkout relative to its root, prints what is left to fix and nothing when that is nothing. With `--regenerate` it rewrites a file a test holds equal to an edited source, first, so that no test below reads the stale file; without it, last, it runs the checks the repo keeps for edits `vitest related` cannot trace. What either prints joins the report, and only a reporting Stop shows it. A checkout without the script skips both.

Each Stop appends one line per checkout to `stop-timings.log` in that checkout's shared git dir: the time, the ledger id, the event, how many files, each step's milliseconds (`regenerate`, `typos`, `oxfmt`, `oxlint`, `knip`, `tests`, `turn-end`), and the total, with `cut=1` when the related tests ran into their deadline `narrowed=<n>` when that many test files were related, too many to run them all, and `timed-out=<n>` for tests that ran past their own time limit. Knip and the tests run side by side, so their times overlap. The hook records only its own steps; a wait for a slot in a repo's wrapper script happens before it starts.

The order matters. typos runs first so everything after it formats corrected text. The trailing oxfmt exists because lint fixes change layout, and it is filtered by an mtime comparison so an unchanged file does not pay for a second pass.

The spelling pass goes through the consuming repo's own `scripts/typos.ts`, which vendors the pinned checksum-verified binary, so a repo without that script skips the pass. It passes `--force-exclude`, without which typos would ignore `typos.toml`'s `extend-exclude` for the paths handed to it: the files excluded there are excluded because their misspellings are the content, and correcting one erases what it documents.

oxlint fixes and reports in one spawn from the repo root, where it resolves each file's nearest `.oxlintrc.json`, so a turn that touched three packages still costs one process. What `--fix` leaves behind is exactly what `check:lint` would report. The report includes type-aware rules, which cost about 1.5s for a turn's worth of files, and leaves out warnings, which are advice rather than something to block a turn on. `--no-error-on-unmatched-pattern` keeps a batch made only of ignored files quiet instead of reporting "no files found" as a problem.

knip runs last because a lint fix can be what leaves something unused: dropping an unused import can orphan the export it named. It analyzes the whole project, about 1.4s in the monorepo, and the hook keeps two kinds of finding: anything in a file the turn edited, and dependency findings in the `package.json` of any workspace the turn edited a file in. The second is wider than the ledger because a dependency goes unused when its last import is deleted somewhere else, and is added by `pnpm add`, neither of which reaches the manifest through a recorded edit. An export left unused in a file the turn never edited is not reported, since a parallel agent's half-finished work produces exactly that; CI's `check:unused` still catches it. knip exits non-zero whenever it finds anything, so only output that parses as its JSON report counts, and a config error or crash is dropped rather than handed to the agent. A repo without `node_modules/.bin/knip` skips the pass.

The tests that import the turn's code edits run last, beside knip, since both only read. Each edit runs in the package that owns it, and only when that package has its own `node_modules/.bin/vitest` and a `vitest.config.*`: a root that only hoists the binary would crawl every test in the tree without the aliases each package's config sets up. The projects named by `--project` in the package's `test:ci` are the ones run, so a browser project CI leaves out stays out. Packages run one at a time with `--maxWorkers=40%` and `CI=true`, matching CI, because other agents usually share the checkout. The whole pass shares a 60s deadline (`RELATED_TESTS_DEADLINE_SECONDS`), and a package still running then is stopped along with every process it started. An edit that more than 100 test files import (`RELATED_TESTS_MAX_FILES`) would mostly run into that deadline, so the same reporter ends the run once Vitest has found them, before a worker starts, and only the test files named after an edited file run: `chat.test.ts` and `chat-order.test.ts` for `chat.ts`. With 7 workers on a busy 18-core Mac, 166 of Studio's files took 52s and 197 of workspace's took 110s; finding them takes one to three seconds. Vitest writes its JSON report only when a run ends, so `finished-failures-reporter.mjs` runs beside it and records each failure as its test or file finishes; a stopped run reports those the way a complete run would. A test still running or waiting on a retry at the deadline is never recorded, so the stop itself cannot fail one. Whatever the Stop reports then also names the packages that were stopped or narrowed, so that silence about them is not read as a pass. A test or hook that ran past its own time limit is treated the same way, named but never blocking: on a busy computer that is usually the load, and a test that does hang still fails at landing and in CI. When there is nothing else to report the note goes out as `systemMessage`, which the person sees and the agent does not: anything a Stop hook says to the agent, `additionalContext` included, starts another turn. The packages and tests wait in `<session>.stopped-tests` beside the ledger instead, and reach the agent once, as `additionalContext` on its next prompt or shell command. A subagent's stopped tests go to the session that started it, even when the subagent was blocked and read about them itself, since that session is the one that lands or pushes the work. A run that leaves no JSON report for any other reason, such as a crash on its own config, reports nothing. A typical studio edit pulls in 40 to 70 test files and adds about 10s to the turn. The report asks the agent to say so and move on when a failure comes from code it never touched, since that can be another agent's work in progress. A test in one package that imports a file from another is not found: the run is scoped to the edit's own package, and CI still catches it.

## Which files get formatted when

`OXFMT_EXT` is everything oxfmt handles. `IMMEDIATE_FORMAT_EXT` is the subset formatted the moment it is written, and it deliberately excludes prose and stylesheets: a turn often makes several edits to one document against remembered content, and reformatting between them invalidates the text the next edit is anchored to. Those file types wait for `Stop`. Code earns the immediate pass because the lint fixes at `Stop` build on already-formatted input.

`registry/` and `node_modules/` are skipped everywhere.

## Process pool

Cost is dominated by process spawns and, for the report, by tsgolint building each touched package's TypeScript program. Batches are dispatched concurrently through a pool bounded at `min(8, cores)`. The pool is the only place concurrency is limited, so callers can use `Promise.all` freely.

Batches are capped at 40 files to keep argv under `ARG_MAX`.

## Multi-root workspaces

`getStopRoots` decides whether this session's Stop runs at all. When a workspace has several roots, only the alphabetically-first root's session does the work, so parallel sessions do not each repeat it. A root only qualifies if its `package.json` name is one of the known Instrument roots, it has a `.git` entry, and it is a checkout of the hook's own repository.

## Checkout roots

Each edited file is formatted and linted from its own checkout, the nearest directory with a `.git` entry (`getCheckoutRoot`), not from the session's working directory. A linked worktree nested in a checkout (`.claude/worktrees/<name>`) is a checkout of its own, and its root `.oxlintrc.json` sets options only a root config may (`options.typeAware`). Run from the outer checkout, oxlint reads that file as a nested config and refuses it, so a session that edited a worktree and then left it before Stop got a config error back as lint to fix. The same resolution keeps the PostToolUse oxfmt pass on the edited file's own tools.

## Only the hook's own repository

The hook acts only in the checkouts `git worktree list` names for the repository the hook is installed in: its primary checkout and its linked worktrees. An edit in any other folder, another Instrument repo included, is neither formatted nor checked, and nothing is run there.

A folder's own contents can't be trusted to say what it is. An agent changes into an unpacked archive or a downloaded problem report, and a plain `git status` there runs the command its `.git/config` names for `core.fsmonitor`, before the person has approved the agent's command. One with our `package.json` name would also have its `scripts/turn-end.ts` run at `Stop`. So the list comes from our repository, and git is never started in a folder that isn't on it. A forged `.git` that points at our repository isn't on it either.

In our own checkouts, the git commands that read the index run with `core.fsmonitor` and `core.hooksPath` turned off, and `git status` with every configured filter off too, since a branch can add the files those name. A file a filter would normalize can then show as changed when it isn't, which costs nothing here: only a file whose mtime moved during a command that names it is recorded.

## Verifying changes

`scripts/smoke.mjs` asserts the behaviours above against a real consuming repo. `scripts/bench.mjs` measures turn cost and can compare against any git ref. Both confine their fixtures to a temp directory inside the target repo and remove them on exit. See `docs/findings/hook-performance.md` before trusting any timing you take by hand.
