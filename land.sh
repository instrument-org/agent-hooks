#!/usr/bin/env bash
# Lands the worktree you are in on a branch, main unless told otherwise: brings
# the local branch up to its remote, rebases the worktree's branch onto it,
# checks what it changed, fast-forwards the branch in the checkout that has it,
# pushes it, then removes the worktree and its branch.
#
#   scripts/land.sh [--onto <branch>] [--alone] [--keep] [--no-push]
#
# Run from inside a linked worktree; a repo's scripts/land.sh starts this one.
# The checks are the repo's own scripts/land-checks.sh, run from the top of the
# worktree being landed over `git diff <target>...HEAD`:
#
#   scripts/land-checks.sh preview <target>  # printed before queuing, never enforced
#   scripts/land-checks.sh all <target>      # what CI would fail on for the change
#   scripts/land-checks.sh types <target>    # after the target moved on other files
#   scripts/land-checks.sh moved <target> <file>...
#                                            # after the target moved and changed these
#                                            # files the landing changes too
#   scripts/land-checks.sh ci <target>       # the repo's CI on the change, before queuing
#
# A repo whose land-checks.sh answers `modes` with a list naming `chosen` leaves
# the checks to whoever is landing: they run the ones their change needs
# beforehand, and the landing runs none. It holds the turn only to rebase,
# fast-forward and push, and joins no batch, since it has no checks to share.
#
# `moved` and `ci` are optional: a repo whose land-checks.sh answers `modes`
# with a list naming one gets it. Any other gets `all` in place of `moved`,
# and no `ci` step. A tree that passed
# `all` is recorded under the shared git dir, so a landing rerun on the same
# tree does not check it again.
#
# Landings take turns, one at a time across every worktree, the one that has
# waited longest first. A landing gives up only once the same landing has held
# the turn for 30 minutes (LAND_QUEUE_SECONDS). The one whose turn
# it is takes the branches waiting behind it into its own landing: it puts their
# commits on top of its own, checks them all as one change, and lands them
# together, so three agents finishing at once pay for one round of checks, not
# three. A waiting landing whose branch went in that way reports it and cleans
# up as if it had landed itself. When a batch fails its checks or conflicts
# with the target, every branch in it lands alone instead, each checked on its
# own, so a failure only ever stops the branch that caused it. A branch whose
# commits conflict with the batch's stays out of it and lands alone, as does one
# that changes the lockfile or holds a merge. --alone keeps this branch out of
# batches either way.
#
# When the target moves during the checks it rebases and checks again: the
# types alone when the target's new commits changed none of the files the
# landing changes, the files both changed when they did. It keeps doing so for
# up to 20 minutes (LAND_MOVE_SECONDS) while the checks pass. It also
# waits for another session's uncommitted edits to files the branch changes
# rather than touch them; those are that session's work, so never discard or
# stash them to get a landing through. The push takes every commit the local
# target holds, other sessions' included, and is never forced. --no-push lands
# locally without pushing. --keep leaves the worktree and branch in place after
# landing.
#
# A check still running after 25 minutes (LAND_CHECK_SECONDS) is taken for hung:
# the landing stops it, prints what was still running and gives up its turn, so
# the landings queued behind it go ahead.
#
# It never waits or refuses over CI on the target: fix a failure this branch
# touches before landing, and name the rest in your report. A repo whose
# land-checks.sh answers `modes` with `after-push` gets, after a push, the
# command that says what CI on it turned red, for the session to start in the
# background and fix what it names.
set -euo pipefail

keep=false
push=true
alone=false
target=main
while (($# > 0)); do
  case "$1" in
    --keep) keep=true ;;
    --no-push) push=false ;;
    --alone) alone=true ;;
    --onto)
      target=${2:-}
      [[ -n "$target" ]] || { echo "land: --onto needs a branch" >&2; exit 1; }
      shift
      ;;
    *)
      echo "usage: scripts/land.sh [--onto <branch>] [--alone] [--keep] [--no-push]" >&2
      exit 1
      ;;
  esac
  shift
done

fail() {
  echo "land: $1" >&2
  exit 1
}

worktree_root=$(git rev-parse --show-toplevel)
main_root=$(git worktree list --porcelain | sed -n '1s/^worktree //p')
# Where the target is checked out, which is the only place it can be
# fast-forwarded without leaving that checkout's files behind. A reader that
# stops early fails git, and under pipefail the script, on a long enough list,
# so here and below each reads to the end.
target_root=$(git worktree list --porcelain | awk -v ref="branch refs/heads/$target" '
  /^worktree /{root = substr($0, 10)} $0 == ref && !found {print root; found = 1}')
[[ "$worktree_root" != "$main_root" ]] ||
  fail "run this from a linked worktree, not the primary checkout"
# The checks below name files from the repo's top, wherever this was run from.
cd "$worktree_root"
checks="$worktree_root/scripts/land-checks.sh"
[[ -x "$checks" ]] || fail "this repo has no scripts/land-checks.sh to check a landing with"

# A worktree made with plain `git worktree add` has had no setup hook run.
if [[ ! -d "$worktree_root/node_modules" && -f "$main_root/.claude/hooks/worktree-setup.sh" ]]; then
  echo "land: setting up $worktree_root first"
  bash "$main_root/.claude/hooks/worktree-setup.sh" "$worktree_root" > /dev/null
fi

branch=$(git branch --show-current)
[[ -n "$branch" ]] || fail "the worktree is on a detached HEAD; commit on a branch first"
[[ "$branch" != "$target" ]] || fail "this worktree is on $target itself; commit on a branch to land"
[[ -n "$target_root" ]] || fail "no checkout is on $target; check it out somewhere first"
# Whether the repo leaves the checks to whoever is landing, by the target's own
# land-checks.sh, so a branch from before it said so lands the same way.
chosen=false
if "$target_root/scripts/land-checks.sh" modes 2> /dev/null | grep -qw chosen; then
  chosen=true
  alone=true
fi
# Untracked files count: removing the worktree once it lands deletes them.
uncommitted() {
  git -C "$worktree_root" status --porcelain --ignore-submodules=untracked
}
if [[ -n "$(uncommitted)" ]]; then
  echo "land: commit or drop the worktree's changes first, new files included:" >&2
  uncommitted >&2
  exit 1
fi
[[ -n "$(git diff --name-only "$target"...HEAD)" ]] ||
  fail "nothing on $branch that $target does not already have"

# What the branch's own changes touch, printed for its own agent before it
# joins the queue, since a branch that lands in another's batch runs no checks
# of its own.
"$checks" preview "$target" || true

# The repo's CI on the change, where its checks have a `ci` mode: only a change
# CI passed goes on to the queue, and the wait runs alongside other landings'
# rather than holding the queue. A branch taken into a batch later is not
# checked by CI together with it. --no-push lands locally, so it skips this.
if [[ "$push" == true ]] && "$checks" modes 2> /dev/null | grep -qw ci; then
  "$checks" ci "$target" || fail "CI failed on this change; fix what is printed above, then rerun"
fi

# Changes no batch takes: a lockfile needs an install the landing's worktree
# has not had, and a merge cannot be picked onto another branch.
batchable() {
  local tip=$1
  [[ "$alone" == false ]] &&
    ! git diff --name-only "$target...$tip" | grep -xE 'pnpm-lock\.yaml|pnpm-workspace\.yaml' > /dev/null &&
    [[ -z "$(git rev-list --merges "$target..$tip")" ]]
}

# The queue: one folder per waiting landing under the shared git dir, holding
# what another landing needs to take its branch into a batch. `claim` names the
# landing checking it in a batch, `result` what came of that, `holding` marks
# the landing whose turn it is, `alone` one that no batch may take, and
# `waiting` one that would take the turn now, touched at every look.
# The copy beside this script, which matches it.
source "$(dirname "${BASH_SOURCE[0]}")/check-slots.sh"
common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
queue="$common_dir/land-queue"

# Removes the folders earlier landings emptied (see finish) once the shell that
# ran each has had a minute to move on. One that is no longer empty was taken
# for something else and is left alone.
remove_emptied() {
  local list="$common_dir/land-emptied" folder
  mv "$list" "$list.$$" 2> /dev/null || return 0
  while read -r folder; do
    [[ -d "$folder" ]] || continue
    if [[ -n "$(find "$folder" -maxdepth 0 -empty -mmin -1)" ]]; then
      printf '%s\n' "$folder" >> "$list"
    else
      rmdir "$folder" 2> /dev/null || true
    fi
  done < "$list.$$"
  rm -f "$list.$$"
}
remove_emptied
mkdir -p "$queue"
entry="$queue/$(date +%s)-$$"
mkdir "$entry"
printf '%s\n' "$branch" > "$entry/branch"
printf '%s\n' "$target" > "$entry/target"
printf '%s\n' "$push" > "$entry/push"
git rev-parse HEAD > "$entry/tip"
batchable HEAD || touch "$entry/alone"
echo $$ > "$entry/pid"
# Every process under pid $1, itself included. By parent and not by process
# group, since pnpm and Turbo start what they run in groups of their own.
process_tree() {
  ps -Ao pid=,ppid= | awk -v root="$1" '
    { parent[$1] = $2 }
    END {
      for (pid in parent) {
        up = pid
        while (up != root && up > 1 && (up in parent)) up = parent[up]
        if (up == root) print pid
      }
    }'
}
# Ends the running check and everything it started. It waits for none of it to
# go: a process stuck in the kernel may not until what it waits on returns.
check_pid=
stop_check() {
  local pids
  [[ -n "$check_pid" ]] || return 0
  pids=$(process_tree "$check_pid")
  check_pid=
  # shellcheck disable=SC2086
  kill $pids 2> /dev/null || true
  sleep 2
  # shellcheck disable=SC2086
  kill -9 $pids 2> /dev/null || true
}
on_exit() {
  stop_check
  release_check_slot
  rm -rf "$entry"
}
trap on_exit EXIT
trap 'exit 143' TERM INT HUP

# Whether a live landing has the queue entry in its batch.
claimed() {
  local holder
  read -r holder _ 2> /dev/null < "$1/claim" || return 1
  [[ -n "$holder" ]] && kill -0 "$holder" 2> /dev/null
}
result() {
  cat "$entry/result" 2> /dev/null || true
}

# Whether a landing that queued earlier is waiting for the turn too. One that
# has not looked for a minute is stopped or hung, and is passed over.
outwaited() {
  local member pid
  for member in "$queue"/*/; do
    member=${member%/}
    [[ "$member" != "$entry" ]] || return 1
    [[ -n "$(find "$member/waiting" -mmin -1 2> /dev/null)" && ! -e "$member/result" ]] || continue
    pid=$(cat "$member/pid" 2> /dev/null) && kill -0 "$pid" 2> /dev/null || continue
    claimed "$member" || return 0
  done
  return 1
}

# Waits until either this landing's turn comes (returns holding the land slot)
# or another landing has taken this branch into its batch and finished
# (returns with a result). While a batch has it, the wait is that landing's.
wait_turn() {
  local waited=0 stalled=0 announced=false holder last_holder=
  while true; do
    [[ -n "$(result)" ]] && return 0
    touch "$entry/waiting"
    if ! claimed "$entry" && ! outwaited && try_check_slot land 1; then
      trap on_exit EXIT
      rm -f "$entry/waiting"
      # A batch may have taken or finished this branch between the look and
      # the take.
      if [[ -z "$(result)" ]] && ! claimed "$entry"; then
        check_slot_log "land took $waited"
        return 0
      fi
      release_check_slot
    fi
    if claimed "$entry"; then
      if [[ "$announced" != claimed ]]; then
        echo "land: $(cut -d' ' -f2 "$entry/claim" 2> /dev/null) is landing this branch in its batch"
        announced=claimed
      fi
    else
      holder=$(check_slot_holder "$(check_slot_root)/land.0")
      if [[ -n "$holder" && "$holder" != "$last_holder" ]]; then
        last_holder=$holder
        stalled=0
      fi
      if ((stalled >= ${LAND_QUEUE_SECONDS:-1800})); then
        check_slot_log "land gave-up $waited"
        fail "one landing (pid $last_holder) held the turn for ${stalled}s; rerun once it finishes"
      fi
      if [[ "$announced" == false ]]; then
        echo "land: waiting for the landing ahead (pid $(cat "$(check_slot_root)"/land.*/pid 2> /dev/null | paste -sd' ' -))"
        announced=true
      fi
      waited=$((waited + ${LAND_POLL_SECONDS:-3}))
      stalled=$((stalled + ${LAND_POLL_SECONDS:-3}))
    fi
    sleep "${LAND_POLL_SECONDS:-3}"
  done
}

# Removes the worktree and its branch once its commits are on the target.
finish() {
  # A worktree Claude Code made for a subagent stays locked while the subagent
  # runs, and the harness removes it once the subagent is done.
  if [[ "$keep" == false ]] &&
    git worktree list --porcelain | grep -A5 -Fx "worktree $worktree_root" | grep '^locked' > /dev/null; then
    echo "land: $worktree_root is locked by the harness, which removes it later"
    keep=true
  fi

  # Files written while the checks ran are on no branch.
  if [[ "$keep" == false && -n "$(uncommitted)" ]]; then
    echo "land: kept $worktree_root, which has changes no commit holds:" >&2
    uncommitted >&2
    keep=true
  fi

  if [[ "$keep" == false ]]; then
    # The shell that started this is still in the worktree, and a shell whose
    # folder is gone fails its next `pwd` (an agent harness tracking the
    # shell's folder reports the landing as failed). So this empties the
    # worktree and unregisters it the way `git worktree remove --force` would,
    # but keeps its folder, which the next landing removes once nothing is in it.
    local worktree_git_dir
    worktree_git_dir=$(git rev-parse --absolute-git-dir)
    [[ "$worktree_git_dir" == "$common_dir/worktrees/"* ]] ||
      fail "landed, but $worktree_root's git dir is $worktree_git_dir, which is no linked worktree's; remove it by hand"
    cd "$main_root"
    find "$worktree_root" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    rm -rf "$worktree_git_dir"
    printf '%s\n' "$worktree_root" >> "$common_dir/land-emptied"
    git branch --quiet -D "$branch"
    echo "land: removed $worktree_root and $branch"
  fi
  exit 0
}

# The command that says what CI on the pushed `$1` turned red, where the
# target's land-checks.sh has it.
after_push() {
  local checks_at="$target_root/scripts/land-checks.sh"
  "$checks_at" modes 2> /dev/null | grep -qw after-push || return 0
  echo "land: start this in the background, and fix what it says the push turned red: (cd \"$target_root\" && scripts/land-checks.sh after-push $target $1)"
}

# Another landing took this branch into its batch and landed it.
landed_in_batch() {
  local kind sha holder
  read -r kind sha holder <<< "$(result)"
  [[ "$kind" == alone ]] && return 1
  # The batch put this branch's commits on the target under new hashes. One
  # picked beside another change to the same lines has a new patch id too,
  # which `git cherry` reads as missing, so those are looked for by what a pick
  # keeps: when, by whom and under what subject each was written.
  local tip mark commit written='%aI %ae %s' on_target
  tip=$(cat "$entry/tip")
  on_target=$(git log --format="$written" "$tip..$sha")
  while read -r mark commit; do
    [[ "$mark" == + ]] || continue
    grep -qxF -- "$(git log -1 --format="$written" "$commit")" <<< "$on_target" ||
      fail "$holder reported landing this branch, but $target lacks some of its commits; rerun"
  done < <(git cherry "$target" "$tip")
  [[ "$kind" == landed ]] ||
    fail "landed on local $target in $holder's batch, but its push failed and the worktree was kept; fix what it printed, then run: git -C \"$target_root\" push origin $target"
  echo "land: landed in $holder's batch; $target is at $(git log -1 --format='%h %s' "$sha")"
  [[ "$push" == true ]] && after_push "$sha"
  if [[ "$(git rev-parse HEAD)" != "$tip" ]]; then
    echo "land: kept $worktree_root: $branch has commits made after it queued, which did not land; run this again to land them"
    keep=true
  fi
  finish
}

wait_turn
if [[ -n "$(result)" ]]; then
  if ! landed_in_batch; then
    echo "land: the batch this branch was in failed; landing it alone"
    rm -f "$entry/result"
    wait_turn
  fi
fi
touch "$entry/holding"

# Moves the local target up to its remote. Two that each hold commits the other
# lacks are left for a person to merge.
sync_target() {
  git ls-remote --exit-code --heads origin "refs/heads/$target" > /dev/null || {
    (($? == 2)) && return 0
    fail "could not reach origin to check $target; --no-push lands locally"
  }
  git fetch --quiet origin "+refs/heads/$target:refs/remotes/origin/$target"
  git merge-base --is-ancestor "origin/$target" "$target" && return 0
  git merge-base --is-ancestor "$target" "origin/$target" ||
    fail "local $target and origin/$target have diverged; merge origin/$target in $target_root, then rerun"
  git -C "$target_root" merge --ff-only --quiet "origin/$target" ||
    fail "could not fast-forward $target to origin in $target_root; uncommitted edits there are another session's work, so never discard them"
  echo "land: brought local $target up to origin"
}
if [[ "$push" == true ]]; then
  sync_target
fi

# The queue entries this landing took into its batch, the tip of its own
# commits without them, and the tip with them.
batch=()
own_tip=
batch_tip=

# Leaves every branch in the batch to land alone, and goes back to this
# branch's own commits on the target and checks them alone, in full.
dissolve_batch() {
  local member
  echo "land: $1; landing each branch alone, starting with $branch"
  for member in "${batch[@]}"; do
    (touch "$member/alone" && rm -f "$member/claim" && echo alone > "$member/result") 2> /dev/null || true
  done
  batch=()
  # Takes the batch's commits off and keeps any made here since.
  git rebase --quiet --onto "$own_tip" "$batch_tip" ||
    fail "could not take the batch's commits off $branch; its own end at $own_tip"
  rebase_onto_target
  check all
}

# The target may have moved since the worktree started; commits it already holds
# under other hashes drop out of the rebase. checked_base is the target commit
# the landing's checks run on.
rebase_onto_target() {
  local lockfile
  lockfile=$(git rev-parse --quiet --verify HEAD:pnpm-lock.yaml || true)
  checked_base=$(git rev-parse "$target")
  if ! git rebase --quiet "$checked_base"; then
    if ((${#batch[@]} > 0)); then
      git rebase --abort
      dissolve_batch "the batch conflicts with $target"
      return
    fi
    fail "rebasing $branch onto $target stopped on a conflict; resolve it in $worktree_root, git rebase --continue, then rerun"
  fi
  # A rebase moves a submodule's pin without checking it out, which would leave
  # the worktree reading as changed and refuse the next run.
  git submodule update --quiet --init
  # Nor does it install what the target's new lockfile adds, and the checks
  # would fail on the missing packages. A worktree with no node_modules of its
  # own uses the primary checkout's.
  if [[ "$chosen" == false && -d "$worktree_root/node_modules" &&
    "$(git rev-parse --quiet --verify HEAD:pnpm-lock.yaml || true)" != "$lockfile" ]]; then
    (cd "$worktree_root" && pnpm install --frozen-lockfile --reporter=silent) ||
      fail "$target changed the lockfile, and pnpm install failed in $worktree_root; fix that, then rerun"
    echo "land: installed $target's new lockfile in $worktree_root"
  fi
  batch_tip=$(git rev-parse HEAD)
}
rebase_onto_target
own_tip=$(git rev-parse HEAD)
[[ -n "$(git diff --name-only "$target"...HEAD)" ]] ||
  fail "nothing on $branch that $target does not already have"
echo "land: $(git rev-list --count "$target"..HEAD) commit(s) on $branch"

# Takes the landings waiting in the queue into this one, oldest first, by
# picking their commits onto this branch.
take_batch() {
  local member pid tip picks names=
  [[ ! -e "$entry/alone" ]] || return 0
  for member in "$queue"/*/; do
    member=${member%/}
    ((${#batch[@]} < ${LAND_BATCH_MAX:-4})) || break
    [[ "$member" != "$entry" ]] || continue
    pid=$(cat "$member/pid" 2> /dev/null) || continue
    if ! kill -0 "$pid" 2> /dev/null; then
      rm -rf "$member"
      continue
    fi
    [[ ! -e "$member/alone" && ! -e "$member/holding" && ! -e "$member/result" ]] || continue
    ! claimed "$member" || continue
    [[ "$(cat "$member/target" 2> /dev/null)" == "$target" && "$(cat "$member/push" 2> /dev/null)" == "$push" ]] || continue
    tip=$(cat "$member/tip" 2> /dev/null) || continue
    batchable "$tip" || continue
    picks=$(git rev-list --reverse --right-only --cherry-pick --no-merges "HEAD...$tip")
    [[ -n "$picks" ]] || continue
    (echo "$$ $branch" > "$member/claim") 2> /dev/null || continue
    # shellcheck disable=SC2086
    if git cherry-pick --empty=drop $picks > /dev/null 2>&1; then
      batch+=("$member")
      names+=" $(cat "$member/branch")"
    else
      git cherry-pick --abort || true
      rm -f "$member/claim"
      echo "land: left $(cat "$member/branch") out of the batch; its commits conflict with it"
    fi
  done
  if ((${#batch[@]} > 0)); then
    echo "land: checking $branch together with:$names"
  fi
  batch_tip=$(git rev-parse HEAD)
}
take_batch

# Trees that passed `all`, by their hash: the same tree passes the same checks,
# so a rerun after a landing gave up checks it again only if the target moved.
passed=$(git rev-parse --path-format=absolute --git-common-dir)/land-pass
mkdir -p "$passed"
find "$passed" -type f -mtime +1 -delete 2> /dev/null || true

# Runs a command, for at most LAND_CHECK_SECONDS. In the background, so a signal
# to this script ends the command too instead of waiting for it.
run_check() {
  local waited=0 limit=${LAND_CHECK_SECONDS:-1500} status=0
  "$@" &
  check_pid=$!
  while kill -0 "$check_pid" 2> /dev/null; do
    if ((waited >= limit)); then
      echo "land: still running after ${limit}s:" >&2
      ps -o pid=,etime=,time=,stat=,command= -p "$(process_tree "$check_pid" | paste -sd, -)" |
        cut -c1-200 >&2 || true
      check_slot_log "land-checks hung $((${#batch[@]} + 1))"
      stop_check
      fail "the checks hung, so this landing stopped them (listed above with their CPU time) and gave up its turn. Nothing landed and your commits are safe on $branch; rerun"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$check_pid" || status=$?
  check_pid=
  return "$status"
}

# Runs one of land-checks.sh's checks over everything the landing holds, with
# any files the check takes after the target. A batch that fails is dissolved
# and this branch checked alone, in full.
check() {
  local size=$((${#batch[@]} + 1)) tree
  [[ "$chosen" == false ]] || return 0
  tree=$(git rev-parse 'HEAD^{tree}')
  if [[ "$1" == all && -e "$passed/$tree" ]]; then
    echo "land: this tree passed the checks before; not checking it again"
    check_slot_log "land-checks skip $size"
    return 0
  fi
  # Every other landing waits on this one, so its checks take no place among
  # the heavy work check-slot.mjs counts.
  if run_check env CHECK_SLOT_COUNTED=1 "$checks" "$1" "$target" "${@:2}"; then
    check_slot_log "land-checks pass $size"
    [[ "$1" != all ]] || touch "$passed/$tree"
    return 0
  fi
  check_slot_log "land-checks fail $size"
  ((size > 1)) || fail "the checks failed; fix what is printed above, then rerun"
  dissolve_batch "the batch failed its checks"
}
check all
changed=$(git diff --name-only "$target"...HEAD)

# Fast-forwarding refuses to update a file with uncommitted changes in the
# target checkout. Those are another session's edits, so wait for it to commit
# them; discarding or stashing them would throw its work away. The one
# exception is a file that differs from its commit only by oxfmt's output: a
# format hook that ran after the commit left it, and putting the commit back
# loses nothing. The wait gives up the land slot, so the landings queued
# behind this one go ahead meanwhile.
format_only() {
  local file=$1 formatted
  [[ -x "$target_root/node_modules/.bin/oxfmt" ]] || return 1
  formatted=$(git -C "$target_root" show "HEAD:$file" 2> /dev/null |
    (cd "$target_root" && node_modules/.bin/oxfmt --stdin-filepath "$file") 2> /dev/null) || return 1
  [[ "$formatted" == "$(cat "$target_root/$file")" ]]
}
wait_for_target() {
  local waited=0 updates blocking file left
  while true; do
    updates=$(git diff --name-only "$target" HEAD)
    [[ -n "$updates" ]] || break
    # shellcheck disable=SC2086
    blocking=$({
      git -C "$target_root" diff --name-only HEAD -- $updates
      git -C "$target_root" ls-files --others --exclude-standard -- $updates
    } | sort -u)
    left=
    while read -r file; do
      [[ -n "$file" ]] || continue
      if format_only "$file"; then
        git -C "$target_root" checkout --quiet HEAD -- "$file"
        echo "land: put back $file in $target_root, which differed from its commit only by formatting"
      else
        left+="$file"$'\n'
      fi
    done <<< "$blocking"
    [[ -z "$left" ]] && break
    if ((waited >= ${LAND_WAIT_SECONDS:-600})); then
      fail "another session still has uncommitted edits to files this branch changes, so $target was left alone. They are its work: never discard or stash them. Rerun once it commits them:
$left"
    fi
    if ((waited == 0)); then
      release_check_slot
      echo "land: waiting for another session to commit its edits in $target_root to:"
      sed '/^$/d; s/^/  /' <<< "$left"
    fi
    sleep 15
    waited=$((waited + 15))
  done
  if [[ -z "$check_slot_dir" ]]; then
    wait_turn
  fi
}

# Whether the repo's checks take `moved`, rechecking only the files the target
# and the landing both changed.
checks_moved=false
if "$checks" modes 2> /dev/null | grep -qw moved; then
  checks_moved=true
fi

# The target keeps moving while the checks run, so rebase onto wherever it went and
# check again before fast-forwarding, for as long as LAND_MOVE_SECONDS allows.
move_budget=${LAND_MOVE_SECONDS:-1200}
move_started=$SECONDS
while true; do
  wait_for_target
  if [[ "$push" == true ]]; then
    sync_target
  fi
  git -C "$target_root" merge --ff-only --quiet "$branch" 2> /dev/null && break
  ((SECONDS - move_started < move_budget)) ||
    fail "$target kept moving under the landing for ${move_budget}s; rerun"
  if [[ "$(git rev-parse "$target")" == "$checked_base" ]]; then
    sleep "${LAND_POLL_SECONDS:-3}"
    continue
  fi
  moved=$(git diff --name-only "$checked_base" "$target")
  size=${#batch[@]}
  rebase_onto_target
  changed=$(git diff --name-only "$target"...HEAD)
  [[ -n "$changed" ]] || fail "$target already has everything on $branch"
  both=$(comm -12 <(sort <<< "$moved") <(sort <<< "$changed"))
  if ((${#batch[@]} < size)); then
    # Dissolving the batch checked this branch alone already.
    continue
  elif [[ "$chosen" == true ]]; then
    echo "land: $target moved; rebased onto it"
  elif [[ -n "$both" && "$checks_moved" == true ]]; then
    echo "land: $target moved and changed files this landing changes; checking those again"
    # shellcheck disable=SC2086
    check moved $both
  elif [[ -n "$both" ]]; then
    echo "land: $target moved and changed files this landing changes; checking again"
    check all
  else
    echo "land: $target moved; checking types again"
    check types
  fi
done
landed=$(git rev-parse "$target")
echo "land: $target is at $(git -C "$target_root" log -1 --format='%h %s')"

# Fast-forwarding moves the target checkout's lockfile, not its node_modules.
if grep -qx 'pnpm-lock.yaml' <<< "$changed"; then
  (cd "$target_root" && pnpm install --frozen-lockfile --reporter=silent)
  echo "land: installed the new lockfile in $target_root"
fi

# Tells each landing in the batch what came of it.
report_batch() {
  local member
  for member in "${batch[@]}"; do
    (echo "$1 $landed $branch" > "$member/result") 2> /dev/null || true
  done
}
# Pushes the target. Another session's push reaching origin in the same moment
# makes git refuse this one; it often carried these commits too, and where it
# did not, pushing again does.
push_target() {
  local refused tries=0
  until refused=$(git -C "$target_root" push --quiet origin "refs/heads/$target:refs/heads/$target" 2>&1); do
    if git -C "$target_root" fetch --quiet origin "$target" &&
      git merge-base --is-ancestor "$landed" "$(git -C "$target_root" rev-parse FETCH_HEAD)"; then
      return 0
    fi
    if ((++tries == 3)) || ! grep -q 'cannot lock ref' <<< "$refused"; then
      printf '%s\n' "$refused" >&2
      return 1
    fi
  done
}
if [[ "$push" == true ]]; then
  if ! push_target; then
    report_batch unpushed
    fail "landed on local $target, but the push failed and the worktree was kept; fix what it printed, then run: git -C \"$target_root\" push origin $target"
  fi
  echo "land: pushed $target"
  after_push "$(git -C "$target_root" rev-parse "$target")"
fi
report_batch landed
release_check_slot
finish
