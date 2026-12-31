// Runs land.sh for real, several landings at once, in throwaway repositories:
// a bare origin, a primary checkout on main and one worktree per branch. The
// repo's checks are a stub that records each run and fails on cue, so what is
// tested is the queue and the batches.
//
//   node --test test/*.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const landScript = path.join(import.meta.dirname, "..", "land.sh");
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// Runs once per check; `broken*` files fail any check, `ci-red*` files only
// `ci`, and clash-a with clash-b fails only the two together.
// LAND_TEST_MODES is what it answers `modes` with; unset, it answers as a
// repo's checks from before `moved` do.
const stubChecks = `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == preview ]] && exit 0
if [[ "$1" == modes ]]; then
  [[ -n "\${LAND_TEST_MODES:-}" ]] || exit 1
  echo "$LAND_TEST_MODES"
  exit 0
fi
changed=$(git diff --name-only "$2"...HEAD | tr '\\n' ' ')
echo "$1 $(git branch --show-current): $changed\${3:+| \${*:3}}" >> "$LAND_TEST_LOG"
sleep "\${LAND_TEST_CHECK_SECONDS:-0}"
if grep -q 'broken' <<< "$changed"; then echo "stub: broken" >&2; exit 1; fi
if [[ "$1" == ci ]] && grep -q 'ci-red' <<< "$changed"; then echo "stub: ci red" >&2; exit 1; fi
if [[ -f clash-a && -f clash-b ]]; then echo "stub: clash" >&2; exit 1; fi
`;

function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "land-test-"));
  roots.push(root);
  const emptyConfig = path.join(root, "gitconfig");
  writeFileSync(emptyConfig, "");
  const log = path.join(root, "checks.log");
  writeFileSync(log, "");
  // The developer's own git config (signing, hooks) stays out.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    LAND_TEST_LOG: log,
    LAND_POLL_SECONDS: "1",
  };
  const main = path.join(root, "main");
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

  git(root, "init", "--quiet", "--bare", "-b", "main", "origin.git");
  git(root, "init", "--quiet", "-b", "main", "main");
  git(main, "config", "user.name", "test");
  git(main, "config", "user.email", "test@example.com");
  git(main, "remote", "add", "origin", path.join(root, "origin.git"));
  mkdirSync(path.join(main, "scripts"));
  writeFileSync(path.join(main, "scripts/land-checks.sh"), stubChecks, { mode: 0o755 });
  writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
  writeFileSync(path.join(main, "README"), "one\ntwo\nthree\n");
  git(main, "add", ".");
  git(main, "commit", "--quiet", "-m", "start");
  git(main, "push", "--quiet", "-u", "origin", "main");

  const commit = (cwd, files) => {
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(path.join(cwd, file), text);
    }
    git(cwd, "add", ...Object.keys(files));
    git(cwd, "commit", "--quiet", "-m", `add ${Object.keys(files).join(" ")}`);
  };

  const branch = (name, files) => {
    const tree = path.join(root, name);
    git(main, "worktree", "add", "--quiet", "-b", name, tree, "main");
    mkdirSync(path.join(tree, "node_modules"));
    commit(tree, files);
  };

  // `then` runs after land.sh in the same shell, as the shell an agent ran it
  // from does.
  const land = (name, { args = [], checkSeconds = 0, extraEnv = {}, then } = {}) =>
    new Promise((resolve) => {
      const command = then ? ["-c", `bash "$0" "$@" && ${then}`, landScript] : [landScript];
      const child = spawn("bash", [...command, ...args], {
        cwd: path.join(root, name),
        env: { ...env, LAND_TEST_CHECK_SECONDS: String(checkSeconds), ...extraEnv },
      });
      let out = "";
      child.stdout.on("data", (data) => (out += data));
      child.stderr.on("data", (data) => (out += data));
      child.on("close", (code) => resolve({ name, code, out }));
    });

  const checks = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);

  // Waits until a landing is in its checks, so the ones started next queue.
  const checking = async (name) => {
    for (let i = 0; i < 200; i++) {
      if (checks().some((line) => line.includes(` ${name}:`))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${name} never started its checks`);
  };

  const onMain = (file) => git(main, "ls-tree", "--name-only", "main", "--", file) === file;

  const queueLeft = () => {
    const queue = path.join(main, ".git/land-queue");
    return existsSync(queue) ? readdirSync(queue) : [];
  };

  return { root, main, log, git, commit, branch, land, checks, checking, onMain, queueLeft };
}

const landed = ({ name, code, out }) => assert.equal(code, 0, `${name}:\n${out}`);

test("landing queue and batches", { concurrency: 4, timeout: 120_000 }, (t) => {
  t.test("lands the branches waiting behind a landing as one batch", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    for (const name of ["b", "c", "d", "solo"]) {
      repo.branch(name, { [`${name}.txt`]: name });
    }

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const rest = await Promise.all([
      repo.land("b"),
      repo.land("c"),
      repo.land("d"),
      repo.land("solo", { args: ["--alone"] }),
    ]);
    const results = [await first, ...rest];

    for (const result of results) {
      landed(result);
      assert.ok(repo.onMain(`${result.name}.txt`));
    }
    // first alone, solo alone, and b, c and d together.
    const runs = repo.checks();
    assert.equal(runs.length, 3, runs.join("\n"));
    assert.equal(runs.filter((line) => /b\.txt c\.txt d\.txt/.test(line)).length, 1);
    assert.equal(results.filter(({ out }) => out.includes("batch; main is at")).length, 2);
    // Checks that list no after-push mode get no CI command.
    assert.ok(results.every(({ out }) => !out.includes("after-push")));
    assert.equal(
      repo.git(repo.main, "rev-parse", "origin/main"),
      repo.git(repo.main, "rev-parse", "main"),
    );
    assert.equal(repo.git(repo.main, "worktree", "list").split("\n").length, 1);
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("hands every pushed landing, a batch's included, the after-push command for its push", async () => {
    const repo = makeRepo();
    for (const name of ["first", "b", "c"]) {
      repo.branch(name, { [`${name}.txt`]: name });
    }
    const extraEnv = { LAND_TEST_MODES: "preview all types moved after-push" };

    const first = repo.land("first", { checkSeconds: 3, extraEnv });
    await repo.checking("first");
    const rest = await Promise.all([repo.land("b", { extraEnv }), repo.land("c", { extraEnv })]);
    const results = [await first, ...rest];

    const pushed = repo.git(repo.main, "rev-parse", "main");
    for (const result of results) {
      landed(result);
      assert.match(result.out, /scripts\/land-checks\.sh after-push main [0-9a-f]{40}\)/);
    }
    // b and c went in as one push, the last.
    for (const result of rest) {
      assert.ok(result.out.includes(`after-push main ${pushed})`), result.out);
    }
  });

  t.test("runs no checks and takes no batch where the repo leaves the checks to the landing", async () => {
    const repo = makeRepo();
    const names = ["broken-a", "b", "c", "d"];
    for (const name of names) repo.branch(name, { [`${name}.txt`]: name });
    const extraEnv = { LAND_TEST_MODES: "preview all types chosen after-push" };

    const results = await Promise.all(names.map((name) => repo.land(name, { extraEnv })));

    for (const result of results) {
      landed(result);
      assert.ok(repo.onMain(`${result.name}.txt`));
      assert.match(result.out, /after-push main [0-9a-f]{40}\)/);
      assert.ok(!result.out.includes("batch"), result.out);
    }
    assert.deepEqual(repo.checks(), []);
    assert.equal(
      repo.git(repo.main, "rev-parse", "origin/main"),
      repo.git(repo.main, "rev-parse", "main"),
    );
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("stops on a conflict with the target where the repo leaves the checks to the landing", async () => {
    const repo = makeRepo();
    repo.branch("a", { README: "a\n" });
    repo.branch("b", { README: "b\n" });
    const extraEnv = { LAND_TEST_MODES: "chosen" };

    landed(await repo.land("a", { extraEnv }));
    const { code, out } = await repo.land("b", { extraEnv });

    assert.equal(code, 1, out);
    assert.match(out, /stopped on a conflict/);
    assert.equal(repo.git(repo.main, "show", "main:README"), "a");
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("keeps a branch that gained a commit after a batch took it", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("b", { "b.txt": "b" });
    repo.branch("c", { "c.txt": "c" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const rest = ["b", "c"].map((name) => repo.land(name, { checkSeconds: 3 }));
    // Whichever of the two takes the other checks both together.
    let holder;
    for (let i = 0; i < 200 && !holder; i++) {
      holder = repo.checks().find((line) => /b\.txt c\.txt/.test(line))?.match(/^all (\w+):/)?.[1];
      await new Promise((r) => setTimeout(r, 50));
    }
    const member = holder === "b" ? "c" : "b";
    repo.commit(path.join(repo.root, member), { "late.txt": "late" });
    const results = [await first, ...(await Promise.all(rest))];

    for (const result of results) landed(result);
    assert.ok(repo.onMain(`${member}.txt`));
    assert.ok(!repo.onMain("late.txt"));
    assert.equal(repo.git(repo.main, "show", `${member}:late.txt`), "late");
    assert.match(results.find(({ name }) => name === member).out, /commits made after/);
  });

  t.test("knows a batch landed a commit whose surrounding lines another changed", async () => {
    const repo = makeRepo();
    const lines = (changes) =>
      Array.from({ length: 12 }, (_, i) => changes[i] ?? `line ${i}`).join("\n") + "\n";
    repo.commit(repo.main, { shared: lines({}) });
    repo.git(repo.main, "push", "--quiet");
    // Two lines apart: the picks merge cleanly, and each is in the other's context.
    repo.branch("first", { "first.txt": "1" });
    repo.branch("b", { shared: lines({ 4: "b" }) });
    repo.branch("c", { shared: lines({ 7: "c" }) });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const results = [await first, ...(await Promise.all([repo.land("b"), repo.land("c")]))];

    for (const result of results) landed(result);
    assert.equal(repo.checks().length, 2, repo.checks().join("\n"));
    assert.equal(repo.git(repo.main, "show", "main:shared"), lines({ 4: "b", 7: "c" }).trim());
  });

  // A pre-push hook that pushes `commit` first, as another session does
  // between this push reading origin's main and changing it.
  const raceThePush = (repo, commit) =>
    writeFileSync(
      path.join(repo.main, ".git/hooks/pre-push"),
      `#!/usr/bin/env bash
once="$(git rev-parse --path-format=absolute --git-common-dir)/raced"
[[ -e "$once" ]] && exit 0
touch "$once"
git push --quiet --no-verify origin ${commit}:refs/heads/main
`,
      { mode: 0o755 },
    );

  for (const [what, commit] of [
    ["carried its commits", "main"],
    ["left some of its commits", "main~1"],
  ]) {
    t.test(`lands when another push ${what} at the same moment`, async () => {
      const repo = makeRepo();
      repo.branch("raced", { "one.txt": "1" });
      repo.commit(path.join(repo.root, "raced"), { "two.txt": "2" });
      raceThePush(repo, commit);
      landed(await repo.land("raced"));
      assert.equal(
        repo.git(repo.root, "--git-dir", "origin.git", "rev-parse", "main"),
        repo.git(repo.main, "rev-parse", "main"),
      );
    });
  }

  t.test("reports a push origin refuses, after one try", async () => {
    const repo = makeRepo();
    const tries = path.join(repo.root, "tries");
    writeFileSync(
      path.join(repo.root, "origin.git/hooks/update"),
      `#!/usr/bin/env bash\necho try >> "${tries}"\necho "commits must be signed" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    repo.branch("refused", { "refused.txt": "1" });
    const { code, out } = await repo.land("refused");
    assert.equal(code, 1, out);
    assert.match(out, /commits must be signed/);
    assert.match(out, /landed on local main, but the push failed/);
    assert.equal(readFileSync(tries, "utf8"), "try\n");
  });

  t.test("a batch that fails its checks lands each branch alone", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("good", { "good.txt": "g" });
    repo.branch("bad", { "broken.txt": "x" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const [good, bad] = await Promise.all([repo.land("good"), repo.land("bad")]);
    landed(await first);

    landed(good);
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /the checks failed/);
    assert.ok(repo.onMain("good.txt"));
    assert.ok(!repo.onMain("broken.txt"));
    // first, the batch, then good and bad each alone.
    assert.equal(repo.checks().length, 4);
    assert.ok(existsSync(path.join(repo.root, "bad")));
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("keeps a commit made while the batch it was made beside fails", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("a", { "broken-a": "a" });
    repo.branch("b", { "broken-b": "b" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const rest = ["a", "b"].map((name) => repo.land(name, { checkSeconds: 3 }));
    let holder;
    for (let i = 0; i < 200 && !holder; i++) {
      holder = repo.checks().find((line) => /broken-a broken-b/.test(line))?.match(/^all (\w+):/)?.[1];
      await new Promise((r) => setTimeout(r, 50));
    }
    repo.commit(path.join(repo.root, holder), { "late.txt": "late" });
    landed(await first);
    await Promise.all(rest);

    assert.equal(repo.git(repo.main, "show", `${holder}:late.txt`), "late");
    // Its own commit and the late one, and none of the other branch's.
    assert.equal(repo.git(repo.main, "rev-list", "--count", `main..${holder}`), "2");
  });

  t.test("two branches that only fail together land one of them", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("a", { "clash-a": "a" });
    repo.branch("b", { "clash-b": "b" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const results = await Promise.all([repo.land("a"), repo.land("b")]);
    landed(await first);

    assert.deepEqual(results.map(({ code }) => code === 0).sort(), [false, true]);
    assert.notEqual(repo.onMain("clash-a"), repo.onMain("clash-b"));
  });

  t.test("a branch whose commits conflict with the batch lands alone", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("left", { README: "one\nleft\nthree\n" });
    repo.branch("right", { README: "one\nright\nthree\n" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    const results = await Promise.all([repo.land("left"), repo.land("right")]);
    landed(await first);

    const [ok, refused] = results[0].code === 0 ? results : [results[1], results[0]];
    landed(ok);
    assert.notEqual(refused.code, 0);
    assert.match(ok.out, new RegExp(`left ${refused.name} out of the batch`));
    assert.match(refused.out, /stopped on a conflict/);
  });

  t.test("main moving during the checks is rebased onto and checked again", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });

    const first = repo.land("first", { checkSeconds: 3 });
    await repo.checking("first");
    repo.commit(repo.main, { "elsewhere.txt": "e" });
    const result = await first;

    landed(result);
    assert.match(result.out, /main moved; checking types again/);
    assert.ok(repo.onMain("elsewhere.txt") && repo.onMain("first.txt"));
    assert.deepEqual(
      repo.checks().map((line) => line.split(" ")[0]),
      ["all", "types"],
    );
  });

  for (const [modes, recheck] of [
    ["preview all types moved", "moved"],
    [undefined, "all"],
  ]) {
    t.test(`main changing the landing's own files rechecks with ${recheck}`, async () => {
      const repo = makeRepo();
      repo.commit(repo.main, { notes: "a\nb\nc\nd\ne\n" });
      repo.git(repo.main, "push", "--quiet", "origin", "main");
      repo.branch("first", { notes: "A\nb\nc\nd\ne\n", "first.txt": "1" });

      const extraEnv = modes ? { LAND_TEST_MODES: modes } : {};
      const first = repo.land("first", { checkSeconds: 3, extraEnv });
      await repo.checking("first");
      repo.commit(repo.main, { notes: "a\nb\nc\nd\nE\n" });
      const result = await first;

      landed(result);
      const runs = repo.checks();
      assert.deepEqual(
        runs.map((line) => line.split(" ")[0]),
        ["all", recheck],
      );
      if (recheck === "moved") assert.match(runs[1], /\| notes$/);
    });
  }

  t.test("installs a lockfile main changed before the checks, and only then", async () => {
    const repo = makeRepo();
    const bin = path.join(repo.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "pnpm"),
      '#!/usr/bin/env bash\necho "pnpm $* in $(basename "$PWD")" >> "$LAND_TEST_LOG"\n',
      { mode: 0o755 },
    );
    const extraEnv = { PATH: `${bin}:${process.env.PATH}` };
    repo.branch("a", { "a.txt": "a\n" });
    repo.branch("b", { "b.txt": "b\n" });
    repo.commit(repo.main, { "pnpm-lock.yaml": "one\n" });

    const a = await repo.land("a", { extraEnv });
    assert.equal(a.code, 0, a.out);
    const [first, second] = repo.checks();
    assert.equal(first, "pnpm install --frozen-lockfile --reporter=silent in a");
    assert.match(second, /^all a:/);

    repo.git(path.join(repo.root, "b"), "rebase", "--quiet", "main");
    repo.commit(repo.main, { "c.txt": "c\n" });
    const b = await repo.land("b", { extraEnv });
    assert.equal(b.code, 0, b.out);
    assert.equal(repo.checks().filter((line) => line.startsWith("pnpm")).length, 1);
  });

  t.test("runs the repo's CI before queuing and stops a change it fails", async () => {
    const repo = makeRepo();
    repo.branch("green", { "green.txt": "g" });
    repo.branch("red", { "ci-red.txt": "r" });
    repo.branch("local", { "ci-red-local.txt": "l" });
    const extraEnv = { LAND_TEST_MODES: "preview all types ci" };

    landed(await repo.land("green", { extraEnv }));
    const red = await repo.land("red", { extraEnv });
    // A landing that does not push runs no CI.
    landed(await repo.land("local", { args: ["--no-push"], extraEnv }));

    assert.notEqual(red.code, 0);
    assert.match(red.out, /CI failed on this change/);
    assert.ok(repo.onMain("green.txt") && !repo.onMain("ci-red.txt"));
    assert.deepEqual(
      repo.checks().map((line) => line.split(":")[0]),
      ["ci green", "all green", "ci red", "all local"],
    );
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("a rerun on a tree that passed its checks skips them", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    // Another session's edit to the same file in the primary checkout holds
    // the fast-forward until the wait gives up.
    writeFileSync(path.join(repo.main, "first.txt"), "theirs");
    const held = await repo.land("first", {
      args: ["--no-push"],
      extraEnv: { LAND_WAIT_SECONDS: "0" },
    });
    assert.notEqual(held.code, 0);
    rmSync(path.join(repo.main, "first.txt"));

    const result = await repo.land("first", { args: ["--no-push"] });
    landed(result);
    assert.match(result.out, /passed the checks before/);
    assert.equal(repo.checks().length, 1);
  });

  t.test("leaves the shell that ran it a folder to stand in, removed by a later landing", async () => {
    const repo = makeRepo();
    repo.branch("first", { "first.txt": "1" });
    repo.branch("second", { "second.txt": "2" });
    const folder = path.join(repo.root, "first");

    const first = await repo.land("first", { then: "pwd -P" });
    landed(first);
    assert.deepEqual(readdirSync(folder), []);
    assert.equal(repo.git(repo.main, "worktree", "list").split("\n").length, 2);

    // Older than the minute a landing leaves the shell that ran it.
    const old = new Date(Date.now() - 120_000);
    utimesSync(folder, old, old);
    landed(await repo.land("second"));
    assert.ok(!existsSync(folder));
    assert.deepEqual(readdirSync(path.join(repo.root, "second")), []);
  });

  t.test("lands where git is still listing worktrees after the target's", async () => {
    const repo = makeRepo();
    repo.branch("long-list", { "long.txt": "1" });
    const bin = path.join(repo.root, "bin");
    mkdirSync(bin);
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(
      path.join(bin, "git"),
      `#!/usr/bin/env bash
if [[ "$*" == "worktree list --porcelain" ]]; then
  "${git}" "$@" && sleep 0.3 && printf 'worktree /elsewhere\\nbranch refs/heads/other\\n\\n'
  exit
fi
exec "${git}" "$@"
`,
      { mode: 0o755 },
    );
    landed(await repo.land("long-list", { extraEnv: { PATH: `${bin}:${process.env.PATH}` } }));
    assert.ok(repo.onMain("long.txt"));
  });

  // The stub's check starts a process in a group of its own, as pnpm does, and
  // both outlast the limit.
  const hangingChecks = `#!/usr/bin/env bash
[[ "$1" == preview || "$1" == modes ]] && exit 0
echo "$1 $(git branch --show-current): " >> "$LAND_TEST_LOG"
[[ "$(git branch --show-current)" == hangs ]] || exit 0
set -m
sleep 300 &
echo $! > "$LAND_TEST_LOG.child"
wait
`;
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const makeHangingRepo = () => {
    const repo = makeRepo();
    writeFileSync(path.join(repo.main, "scripts/land-checks.sh"), hangingChecks);
    repo.git(repo.main, "commit", "--quiet", "-am", "hang");
    repo.branch("hangs", { "hangs.txt": "1" });
    const child = () => Number(readFileSync(`${repo.log}.child`, "utf8"));
    return { ...repo, child };
  };

  t.test("stops a hung check and hands the turn to the landing behind it", async () => {
    const repo = makeHangingRepo();
    repo.branch("waits", { "waits.txt": "1" });
    const hangs = repo.land("hangs", { extraEnv: { LAND_CHECK_SECONDS: "3" } });
    await repo.checking("hangs");
    landed(await repo.land("waits"));
    const result = await hangs;

    assert.notEqual(result.code, 0);
    assert.match(result.out, /sleep 300[^]*the checks hung/);
    assert.ok(!alive(repo.child()));
    assert.ok(!repo.onMain("hangs.txt"));
    assert.deepEqual(repo.queueLeft(), []);
  });

  // --alone keeps them out of a batch, so each has to wait for its own turn. The
  // last waits longer than LAND_QUEUE_SECONDS, but never that long for one.
  t.test(
    "gives the turn to the landing that has waited longest, however long that is",
    async () => {
      const repo = makeRepo();
      const names = ["first", "b", "c", "d", "e"];
      for (const name of names) repo.branch(name, { [`${name}.txt`]: name });
      const landings = [repo.land("first", { args: ["--alone"], checkSeconds: 7 })];
      await repo.checking("first");
      for (const name of names.slice(1)) {
        landings.push(
          repo.land(name, {
            args: ["--alone"],
            checkSeconds: 4,
            extraEnv: { LAND_QUEUE_SECONDS: "14" },
          }),
        );
        // An entry's name starts with the second it queued.
        await new Promise((r) => setTimeout(r, 1100));
      }

      for (const result of await Promise.all(landings)) landed(result);
      const order = repo.checks().map((line) => line.match(/^all (\w+):/)?.[1]);
      assert.deepEqual(order.filter(Boolean), names);
    },
  );

  t.test("passes over a waiting landing that has stopped running", async () => {
    const repo = makeRepo();
    for (const name of ["first", "frozen", "waits"]) repo.branch(name, { [`${name}.txt`]: name });
    const first = repo.land("first", { args: ["--alone"], checkSeconds: 4 });
    await repo.checking("first");
    const queue = path.join(repo.main, ".git/land-queue");
    const [ahead] = repo.queueLeft();
    const frozen = repo.land("frozen", { args: ["--alone"] });
    let entry;
    while (!entry || !existsSync(path.join(queue, entry, "waiting"))) {
      await new Promise((r) => setTimeout(r, 50));
      entry = repo.queueLeft().find((name) => name !== ahead);
    }
    const pid = Number(readFileSync(path.join(queue, entry, "pid"), "utf8"));
    process.kill(pid, "SIGSTOP");
    const longAgo = new Date(Date.now() - 120_000);
    utimesSync(path.join(queue, entry, "waiting"), longAgo, longAgo);
    await new Promise((r) => setTimeout(r, 1100));
    landed(await repo.land("waits", { args: ["--alone"] }));
    process.kill(pid, "SIGCONT");

    landed(await first);
    landed(await frozen);
  });

  t.test("gives up on one landing that keeps the turn", async () => {
    const repo = makeRepo();
    for (const name of ["holds", "waits"]) repo.branch(name, { [`${name}.txt`]: name });
    const holds = repo.land("holds", { args: ["--alone"], checkSeconds: 8 });
    await repo.checking("holds");
    const waits = await repo.land("waits", {
      args: ["--alone"],
      extraEnv: { LAND_QUEUE_SECONDS: "2" },
    });
    assert.notEqual(waits.code, 0);
    assert.match(waits.out, /one landing \(pid \d+\) held the turn for 2s/);
    landed(await holds);
  });

  t.test("stops its check when it is told to stop", async () => {
    const repo = makeHangingRepo();
    const hangs = repo.land("hangs");
    await repo.checking("hangs");
    const [entry] = repo.queueLeft();
    const pid = readFileSync(path.join(repo.main, ".git/land-queue", entry, "pid"), "utf8");
    process.kill(Number(pid));
    const result = await hangs;

    assert.equal(result.code, 143);
    assert.ok(!alive(repo.child()));
    assert.deepEqual(repo.queueLeft(), []);
  });

  t.test("refuses a repo with no checks to land with", async () => {
    const repo = makeRepo();
    repo.git(repo.main, "rm", "--quiet", "scripts/land-checks.sh");
    repo.git(repo.main, "commit", "--quiet", "-m", "drop checks");
    repo.branch("first", { "first.txt": "1" });
    const result = await repo.land("first");

    assert.notEqual(result.code, 0);
    assert.match(result.out, /no scripts\/land-checks.sh/);
  });
});
