import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const OXFMT_EXT =
  /\.(?:ts|tsx|mjs|cjs|js|jsx|json|jsonc|css|md|mdx|yaml|yml|html)$/i;
const LINT_EXT = /\.(?:ts|tsx|mjs|cjs|js|jsx)$/i;

// Formatted the moment they are written. Prose and stylesheets are deliberately
// absent and wait for Stop: a turn often makes several edits to one document
// against remembered content, and reformatting between them invalidates the
// text the next edit is anchored to. Code earns the immediate pass because the
// lint fixes at Stop build on already-formatted input.
const IMMEDIATE_FORMAT_EXT =
  /\.(?:ts|tsx|mjs|cjs|js|jsx|json|jsonc|yaml|yml|html)$/i;

const INSTRUMENT_ROOT_NAMES = new Set([
  "@instrument-org/monorepo",
  "@instrument-org/skills",
  "@instrument/internal",
]);

const MAX_BUFFER = 50 * 1024 * 1024;
// Keep argv well under ARG_MAX when a turn touches a lot of files.
const BATCH_SIZE = 40;

// -------------------------------------------------------------------------
// Process pool
//
// Every pass below costs one tool spawn, and spawn overhead (not linting) is
// what the hook actually spends its time on. Batches are therefore dispatched
// concurrently; this pool is the single place that
// bounds how many run at once, so callers can use Promise.all freely.
// -------------------------------------------------------------------------

const MAX_CONCURRENT_PROCESSES = Math.max(
  2,
  Math.min(8, os.availableParallelism?.() ?? 4),
);
let activeProcesses = 0;
const waitingForSlot = [];

async function withProcessSlot(run) {
  if (activeProcesses >= MAX_CONCURRENT_PROCESSES) {
    await new Promise((resolve) => waitingForSlot.push(resolve));
  }
  activeProcesses += 1;
  try {
    return await run();
  } finally {
    activeProcesses -= 1;
    waitingForSlot.shift()?.();
  }
}

// Tools signal findings with a non-zero exit, so a failure is expected rather
// than exceptional: return the captured stdout instead of throwing.
async function execTool(file, arguments_, options, onStart) {
  return withProcessSlot(async () => {
    try {
      const run = execFileAsync(file, arguments_, {
        encoding: "utf8",
        maxBuffer: MAX_BUFFER,
        ...options,
      });
      onStart?.(run.child);
      const { stdout } = await run;
      return { ok: true, stdout: stdout ?? "" };
    } catch (error) {
      return {
        ok: false,
        stdout: typeof error.stdout === "string" ? error.stdout : "",
      };
    }
  });
}

// Every process below `pid`, which is none where there is no `ps`.
async function listDescendants(pid) {
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid="], {
      timeout: 2000,
    }));
  } catch {
    return [];
  }
  const children = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const descendants = [pid];
  for (const parent of descendants) {
    descendants.push(...(children.get(parent) ?? []));
  }
  return descendants.slice(1);
}

// Runs a tool until `timeout`, then stops it and every process it started,
// and returns whether it was stopped. Vitest 4's workers outlive a vitest that
// is killed. They are ended only once it has exited, so that it never sees a
// worker die and reports that as a failure.
async function execToolUntil(file, arguments_, { timeout, ...options }) {
  let descendants = [];
  let stopped = false;
  let timer;
  await execTool(file, arguments_, options, (child) => {
    timer = setTimeout(async () => {
      descendants = await listDescendants(child.pid);
      stopped = child.kill();
      // A process holding these pipes open would keep the run from settling.
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeout);
  });
  clearTimeout(timer);
  if (stopped) {
    for (const pid of descendants) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  return stopped;
}

// -------------------------------------------------------------------------
// Stop timings
//
// Each Stop appends one line per checkout to stop-timings.log in that
// checkout's shared git dir: how long each step took, in milliseconds, so a
// slow turn end says where its time went. `cut` marks related tests stopped
// at their deadline, and `narrowed` how many there were when that was too many
// to run them all. Knip and the related tests run side by side, so their
// times overlap and add up to more than the total.
// -------------------------------------------------------------------------

async function timed(times, step, run) {
  const start = performance.now();
  try {
    return await run();
  } finally {
    times[step] = (times[step] ?? 0) + Math.round(performance.now() - start);
  }
}

async function logStopTimings(repoRoot, line) {
  const { ok, stdout } = await execTool(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: repoRoot },
  );
  if (!ok) {
    return;
  }
  try {
    fs.appendFileSync(path.join(stdout.trim(), "stop-timings.log"), `${line}\n`);
  } catch {
    // Best effort: a missing line costs only this turn's timing.
  }
}

async function runBatched(repoRoot, files, run) {
  if (files.length === 0) {
    return "";
  }
  const batches = [];
  for (let index = 0; index < files.length; index += BATCH_SIZE) {
    batches.push(files.slice(index, index + BATCH_SIZE));
  }
  const outputs = await Promise.all(
    batches.map((batch) => run(repoRoot, batch)),
  );
  return outputs.filter((output) => typeof output === "string").join("");
}

// -------------------------------------------------------------------------
// Paths and repo detection
// -------------------------------------------------------------------------

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function shouldSkipRelative(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  return (
    normalized.startsWith("registry/") ||
    normalized.startsWith("node_modules/") ||
    normalized.includes("/node_modules/")
  );
}

function getSafeRelativePath({ filePath, repoRoot }) {
  const relativePath = path.relative(repoRoot, filePath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return;
  }
  if (shouldSkipRelative(relativePath)) {
    return;
  }
  return relativePath;
}

const checkoutRootCache = new Map();

// The checkout a file belongs to: the nearest directory holding a `.git`
// entry, which is a directory in a main checkout and a file in a linked
// worktree or a submodule. A worktree nested inside another checkout (the
// usual `.claude/worktrees/<name>`) is its own root, so its files are
// formatted and linted with its own tools and its own root config. Taken from
// the session's working directory instead, oxlint run from the outer checkout
// reads the worktree's root `.oxlintrc.json` as a nested config and refuses
// the options only a root config may set.
function getCheckoutRoot(filePath) {
  const visited = [];
  let directory = path.dirname(filePath);
  let root;
  for (;;) {
    const cached = checkoutRootCache.get(directory);
    if (cached !== undefined) {
      root = cached;
      break;
    }
    visited.push(directory);
    if (fs.existsSync(path.join(directory, ".git"))) {
      root = directory;
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      root = null;
      break;
    }
    directory = parent;
  }
  for (const entry of visited) {
    checkoutRootCache.set(entry, root);
  }
  return root ?? undefined;
}

// -------------------------------------------------------------------------
// Own checkouts
//
// Git runs programs a repository's config names (core.fsmonitor, a filter, a
// hook) for a plain `git status`, and the passes below run tools and scripts
// out of the checkout they are given. A command can change into a folder
// whose contents a stranger chose, an unpacked archive or a downloaded report,
// so the hook acts only in the checkouts of the repository it is installed in.
// Git lists those from that repository, and nothing is run or asked in any
// other folder, whose own files could claim to be one of ours.
// -------------------------------------------------------------------------

let ownCheckouts = new Set();

// One spelling per folder, past symlinks and, where the disk ignores it, case.
function realPath(directory) {
  try {
    return fs.realpathSync.native(directory);
  } catch {
    return path.resolve(directory);
  }
}

async function listOwnCheckouts() {
  // The path the hook was started by. import.meta's is past the package's
  // symlink, which may lead out of the repository.
  const installedIn = getCheckoutRoot(process.argv[1]);
  if (!installedIn) {
    return new Set();
  }
  const { stdout } = await execTool(
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd: installedIn },
  );
  return new Set(
    stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => realPath(line.slice("worktree ".length))),
  );
}

function isOwnCheckout(repoRoot) {
  return ownCheckouts.has(realPath(repoRoot));
}

// Git arguments that keep a command which reads the index from starting the
// checkout's fsmonitor or one of its hooks, which may be files a branch adds.
const NO_HOOKS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

// Environment that turns off every filter git's config defines, which
// `git status` would run on a changed file.
async function withoutFilters(repoRoot) {
  const { stdout } = await execTool(
    "git",
    ["config", "--name-only", "-z", "--get-regexp", String.raw`^filter\.`],
    { cwd: repoRoot },
  );
  const names = [...new Set(stdout.split("\0").filter(Boolean))];
  const overrides = names.flatMap((name, index) => [
    [`GIT_CONFIG_KEY_${index}`, name],
    [
      `GIT_CONFIG_VALUE_${index}`,
      name.toLowerCase().endsWith(".required") ? "false" : "",
    ],
  ]);
  return {
    ...process.env,
    ...Object.fromEntries(overrides),
    GIT_CONFIG_COUNT: String(names.length),
  };
}

// Group session-edit absolute paths by the checkout each belongs to, as paths
// relative to it, dropping anything outside this repository's checkouts or
// since deleted.
function groupByCheckout(paths) {
  const groups = new Map();
  for (const filePath of paths) {
    const repoRoot = getCheckoutRoot(filePath);
    if (!repoRoot || !isInstrumentRepoRoot(repoRoot)) {
      continue;
    }
    const relativePath = getSafeRelativePath({ filePath, repoRoot });
    if (!relativePath || !fileExists(filePath)) {
      continue;
    }
    const group = groups.get(repoRoot) ?? new Set();
    group.add(relativePath);
    groups.set(repoRoot, group);
  }
  return [...groups].map(([repoRoot, relativePaths]) => ({
    relativePaths: [...relativePaths],
    repoRoot,
  }));
}

const instrumentRepoRootCache = new Map();

function isInstrumentRepoRoot(repoRoot) {
  const cached = instrumentRepoRootCache.get(repoRoot);
  if (cached !== undefined) {
    return cached;
  }

  let isRoot = false;
  try {
    const package_ = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
    isRoot =
      INSTRUMENT_ROOT_NAMES.has(package_.name) &&
      fs.existsSync(path.join(repoRoot, ".git")) &&
      isOwnCheckout(repoRoot);
  } catch {
    isRoot = false;
  }

  instrumentRepoRootCache.set(repoRoot, isRoot);
  return isRoot;
}

async function getRepoRoot(cwd) {
  const { stdout } = await execTool("git", ["rev-parse", "--show-toplevel"], {
    cwd,
  });
  return stdout.trim() || cwd;
}

function getStopRoots({ data, repoRoot }) {
  const workspaceRoots = Array.isArray(data.workspace_roots)
    ? data.workspace_roots
        .filter((root) => typeof root === "string" && root.length > 0)
        .map((root) => path.resolve(root))
    : [];
  const roots = workspaceRoots.length > 0 ? workspaceRoots : [repoRoot];
  const instrumentRoots = roots.filter((root) => isInstrumentRepoRoot(root));
  if (instrumentRoots.length === 0) {
    return [];
  }

  // Only the alphabetically-first root's session runs the sweep, so parallel
  // sessions in a multi-root workspace do not each repeat it.
  const primaryRoot = [...instrumentRoots].sort()[0];
  if (path.resolve(repoRoot) !== primaryRoot) {
    return [];
  }
  return instrumentRoots;
}

// -------------------------------------------------------------------------
// Session edit ledger
//
// Records what THIS session edited, so both the format sweep and the lint
// report act only on the agent's own work -- never on files a parallel agent
// left dirty in the same checkout. Stored outside the repo, keyed by session.
//
// Stop consumes the ledger by rotating it, so each turn end processes only the
// edits made since the previous one rather than replaying the whole session.
// The rotated file goes only once the checks are over, so a Stop the person
// interrupts, or one that is killed, leaves its edits for the next Stop.
// -------------------------------------------------------------------------

// A subagent's hook payloads carry its parent's session_id plus its own
// agent_id. Its edits get a ledger of their own, checked when it stops, so a
// parent's turn end never reports a subagent's unfinished work and the
// subagent hears about its own.
function ledgerId(data) {
  if (!data.session_id) {
    return undefined;
  }
  return typeof data.agent_id === "string" && data.agent_id.length > 0
    ? `${data.session_id}.${data.agent_id}`
    : data.session_id;
}

function sessionEditsFile(sessionId) {
  return path.join(os.tmpdir(), "instrument-agent-hooks", `${sessionId}.txt`);
}

function recordSessionEdit(sessionId, absolutePath) {
  if (!sessionId || !absolutePath) {
    return;
  }
  try {
    const file = sessionEditsFile(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${absolutePath}\n`);
  } catch {
    // Best effort -- a missing record just means no scoped report this turn.
  }
}

// The edits to check, an interrupted Stop's among them, and `done`, which
// forgets them.
function takeSessionEdits(sessionId) {
  if (!sessionId) {
    return { done: () => {}, editedPaths: [] };
  }
  const { done, lines } = rotateLines(sessionEditsFile(sessionId));
  return { done, editedPaths: lines };
}

// Reads a file's distinct lines and removes it.
function takeLines(active) {
  const { done, lines } = rotateLines(active);
  done();
  return lines;
}

// Moves a file's lines aside and reads them, after any an earlier read left
// there; `done` removes them. Lines arriving meanwhile land in a fresh file.
function rotateLines(active) {
  const pending = `${active}.pending`;
  const left = readLines(pending);
  try {
    fs.renameSync(active, pending);
    if (left.length > 0) {
      fs.appendFileSync(pending, `${left.join("\n")}\n`);
    }
  } catch {
    // Nothing new since the last read.
  }
  return {
    done: () => fs.rmSync(pending, { force: true }),
    lines: [...new Set([...left, ...readLines(pending)])],
  };
}

function readLines(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// -------------------------------------------------------------------------
// Shell edits
//
// An agent writes files from Bash too (a heredoc, sed -i, a script), and no
// Edit or Write event says which. PreToolUse on Bash notes the checkout's
// dirty files and their mtimes; PostToolUse records each one that changed
// during the command, and whose name the command contains, as this session's
// edit, formatted like an Edit. A file a parallel agent saves in the same
// checkout during those seconds is not named by this command, so it stays
// out of the ledger; a script that writes files it never names is missed.
// The checkouts looked at are the session's and each one of the same
// repository the command `cd`s into, so a session in one checkout that edits a
// worktree from Bash still formats and records what it wrote there.
// -------------------------------------------------------------------------

function shellSnapshotFile(sessionId, toolUseId) {
  return path.join(
    os.tmpdir(),
    "instrument-agent-hooks",
    `${sessionId}.bash-${toolUseId ?? "call"}.json`,
  );
}

// Every changed or untracked file in a checkout, by absolute path, with its
// mtime; undefined when git cannot say.
async function dirtyFiles(repoRoot) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      [
        ...NO_HOOKS,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        // Reading a submodule would run a git of its own there.
        "--ignore-submodules=all",
      ],
      {
        cwd: repoRoot,
        env: await withoutFilters(repoRoot),
        maxBuffer: MAX_BUFFER,
      },
    ));
  } catch {
    return undefined;
  }
  const files = {};
  const entries = stdout.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) {
      continue;
    }
    // A rename names its source next, which is not a file to record.
    if (entry[0] === "R" || entry[0] === "C") {
      index += 1;
    }
    const absolutePath = path.join(repoRoot, entry.slice(3));
    try {
      files[absolutePath] = fs.statSync(absolutePath).mtimeMs;
    } catch {
      // Deleted: nothing to format.
    }
  }
  return files;
}

// A `cd` or `pushd` target, with `~`, `$VAR` and `${VAR}` expanded the way
// the shell would; a single-quoted target is taken literally.
function expandShellWord(word) {
  if (word.startsWith("'")) {
    return word.slice(1, -1);
  }
  const unquoted = word.startsWith('"') ? word.slice(1, -1) : word;
  const tilde =
    unquoted === "~" || unquoted.startsWith("~/")
      ? os.homedir() + unquoted.slice(1)
      : unquoted;
  return tilde.replaceAll(
    /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (_, braced, bare) => process.env[braced ?? bare] ?? "",
  );
}

// The session's directory and every directory the command changes into, in
// order, each resolved against the one before it.
function shellDirectories(command, cwd) {
  const directories = [cwd];
  let current = cwd;
  const cdPattern =
    /(?:^|[;&|(\n])\s*(?:cd|pushd)\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/g;
  for (const match of command.matchAll(cdPattern)) {
    const target = expandShellWord(match[1]);
    if (target === "" || target === "-") {
      continue;
    }
    current = path.resolve(current, target);
    directories.push(current);
  }
  return directories;
}

// Dirty files across every checkout of ours the command may write in, each
// checkout read once.
async function shellDirtyFiles({ cwd, data }) {
  const command =
    typeof data.tool_input?.command === "string" ? data.tool_input.command : "";
  const roots = new Set();
  for (const directory of shellDirectories(command, data.cwd ?? cwd)) {
    // From inside the directory, since the lookup starts at a path's parent.
    const root = getCheckoutRoot(path.join(directory, "_"));
    if (root && isOwnCheckout(root)) {
      roots.add(root);
    }
  }
  if (roots.size === 0) {
    return undefined;
  }
  const results = await Promise.all([...roots].map((root) => dirtyFiles(root)));
  return Object.assign({}, ...results.filter(Boolean));
}

async function snapshotBeforeShell({ cwd, data }) {
  const files = await shellDirtyFiles({ cwd, data });
  if (!files || !data.session_id) {
    return;
  }
  try {
    const file = shellSnapshotFile(data.session_id, data.tool_use_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(files));
  } catch {
    // Best effort -- without a snapshot this command's writes go unrecorded.
  }
}

// Whether the command spells the file's path as seen from one of the
// directories it runs in, or absolutely. A bare file name counts only from the
// directory that holds the file: a parallel agent's `permissions/location.ts`
// saved during a command that writes `routes/location.ts` is not this one's.
function commandNamesFile(command, directories, filePath) {
  const spellings = new Set([filePath]);
  for (const directory of directories) {
    const relativePath = path.relative(directory, filePath);
    if (!relativePath.startsWith("..") && !path.isAbsolute(relativePath)) {
      spellings.add(relativePath);
    }
  }
  return [...spellings].some((spelling) => {
    const slashed = spelling.replaceAll("\\", "/");
    // Not the tail of a longer path or name.
    const escaped = slashed.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\w./-])(?:\\./)?${escaped}(?![\\w])`).test(
      command.replaceAll("\\", "/"),
    );
  });
}

async function recordShellEdits({ cwd, data }) {
  if (!data.session_id) {
    return;
  }
  const snapshot = shellSnapshotFile(data.session_id, data.tool_use_id);
  let before;
  try {
    before = JSON.parse(fs.readFileSync(snapshot, "utf8"));
    fs.unlinkSync(snapshot);
  } catch {
    return;
  }
  const after = await shellDirtyFiles({ cwd, data });
  if (!after) {
    return;
  }
  // Only a file the command names: a heredoc, sed -i and a script written
  // inline all name what they write, and a parallel agent's file saved
  // during a long command never appears in this one's text.
  const command =
    typeof data.tool_input?.command === "string" ? data.tool_input.command : "";
  const directories = shellDirectories(command, data.cwd ?? cwd);
  const changed = Object.entries(after)
    .filter(([filePath, mtime]) => before[filePath] !== mtime)
    .filter(([filePath]) => commandNamesFile(command, directories, filePath))
    .map(([filePath]) => filePath)
    .filter((filePath) => {
      const repoRoot = getCheckoutRoot(filePath);
      return (
        repoRoot !== undefined &&
        getSafeRelativePath({ filePath, repoRoot }) !== undefined
      );
    });
  await Promise.all(changed.map((filePath) => formatEditedFile({ filePath })));
  for (const filePath of changed) {
    recordSessionEdit(ledgerId(data), filePath);
  }
}

// -------------------------------------------------------------------------
// Tests that did not finish
//
// A package's run stopped at the deadline, or a test that ran into its own time
// limit, which on a busy computer is usually the load. Everything a Stop hook
// can say to the agent, additionalContext included, starts another turn, which
// neither is worth. They wait in a file keyed by session instead, one package
// or `<file> > <test>` a line, and reach the agent with its next prompt or
// shell command, whichever comes first. A subagent's go to the session that
// started it, which is the one that lands or pushes the work.
// -------------------------------------------------------------------------

function stoppedTestsFile(sessionId) {
  return path.join(
    os.tmpdir(),
    "instrument-agent-hooks",
    `${sessionId}.stopped-tests`,
  );
}

function recordStoppedTests(sessionId, { cut, timedOut }) {
  const lines = [...cut, ...timedOut];
  if (!sessionId || lines.length === 0) {
    return;
  }
  try {
    const file = stoppedTestsFile(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${lines.join("\n")}\n`);
  } catch {
    // Best effort: the person still sees the note on screen.
  }
}

// The hook output that tells the agent, or "{}" when nothing is waiting.
function takeStoppedTestsNote(data) {
  if (!data.session_id || data.agent_id) {
    return "{}";
  }
  const lines = takeLines(stoppedTestsFile(data.session_id));
  if (lines.length === 0) {
    return "{}";
  }
  const unfinished = describeUnfinished({
    cut: lines.filter((line) => !line.includes(" > ")),
    timedOut: lines.filter((line) => line.includes(" > ")),
  });
  return JSON.stringify({
    hookSpecificOutput: {
      additionalContext: `From the checks when you or a subagent of yours last finished: ${unfinished} A landing script runs them again; before pushing to main any other way, run the ones your change affects.`,
      hookEventName: data.hook_event_name,
    },
  });
}

// Delete session-edit files older than a week so /tmp does not accumulate.
function pruneSessionEdits() {
  try {
    const directory = path.join(os.tmpdir(), "instrument-agent-hooks");
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      try {
        if (now - fs.statSync(file).mtimeMs > weekMs) {
          fs.unlinkSync(file);
        }
      } catch {
        // Ignore files that vanish or cannot be stat-ed.
      }
    }
  } catch {
    // Directory may not exist yet -- nothing to prune.
  }
}

// -------------------------------------------------------------------------
// Tool runners
// -------------------------------------------------------------------------

async function runOxfmt(repoRoot, files) {
  if (files.length === 0) {
    return "";
  }
  const oxfmtPath = path.join(repoRoot, "node_modules/.bin/oxfmt");
  if (!fileExists(oxfmtPath)) {
    return "";
  }
  // oxfmt writes in place by default.
  await execTool(oxfmtPath, [...files], { cwd: repoRoot });
  return "";
}

// Fixing and reporting are one pass. Run from repoRoot, oxlint resolves each
// file's nearest .oxlintrc.json, so one spawn covers every package a turn
// touched, and what --fix leaves behind is exactly what `check:lint` would
// report. Only the reporting pass asks for type information and silences
// warnings: a type-aware run is the slow part, and a warning is advice rather
// than something to block a turn on.
async function runOxlint(repoRoot, files, { report = false } = {}) {
  if (files.length === 0) {
    return "";
  }
  const oxlintPath = path.join(repoRoot, "node_modules/.bin/oxlint");
  if (!fileExists(oxlintPath)) {
    return "";
  }
  // A config's ignores are part of what it says, and naming a file on the
  // command line is not a reason to overrule them: a repo that ignores vendored
  // or generated code means the agent editing one should hear nothing about
  // it, the same silence `check:lint` gives. Without
  // --no-error-on-unmatched-pattern, oxlint answers a batch made only of
  // ignored files with an error, which the report would hand back as work.
  const { ok, stdout } = await execTool(
    oxlintPath,
    [
      "--fix",
      "--no-error-on-unmatched-pattern",
      ...(report ? ["--type-aware", "--quiet"] : []),
      ...files,
    ],
    { cwd: repoRoot },
  );
  return report && !ok && stdout.trim() ? stdout : "";
}

// The consuming repo's scripts/typos.ts vendors a pinned, checksum-verified
// binary into node_modules/.cache and forwards arguments to it. Going back
// through that script costs ~65ms of node startup per spawn, so prefer the
// binary it already cached and keep the script as the cold path that puts it
// there. Newest directory wins: a TYPOS_VERSION bump leaves the previous
// version's directory behind, and running the stale one would spell-check
// against an outdated corrections corpus.
function findTyposBinary(repoRoot) {
  const cacheDirectory = path.join(repoRoot, "node_modules/.cache/typos");
  const binaryName = process.platform === "win32" ? "typos.exe" : "typos";
  let newest;
  let newestMtime = -1;
  let entries = [];
  try {
    entries = fs.readdirSync(cacheDirectory);
  } catch {
    return;
  }
  for (const entry of entries) {
    const candidate = path.join(cacheDirectory, entry, binaryName);
    if (!fileExists(candidate)) {
      continue;
    }
    const { mtimeMs } = fs.statSync(candidate);
    if (mtimeMs > newestMtime) {
      newest = candidate;
      newestMtime = mtimeMs;
    }
  }
  return newest;
}

async function runTypos(repoRoot, files) {
  if (files.length === 0) {
    return "";
  }
  // Repos without the runner skip the pass, like every other tool above.
  const runnerPath = path.join(repoRoot, "scripts/typos.ts");
  if (!fileExists(runnerPath)) {
    return "";
  }
  const binary = findTyposBinary(repoRoot);
  // --force-exclude is load-bearing. typos applies a slash-anchored
  // extend-exclude only while walking a directory itself, never to a path
  // handed to it, and the files excluded that way are excluded because their
  // misspellings ARE the content -- a British-English eval fixture, a document
  // quoting the spellings it is about. Without this flag a turn that edits one
  // silently corrects the thing it is demonstrating. What typos cannot correct
  // unambiguously it leaves alone, and that surfaces in the CI spelling step.
  await execTool(
    binary ?? process.execPath,
    [
      ...(binary ? [] : [runnerPath]),
      "--write-changes",
      "--force-exclude",
      ...files,
    ],
    { cwd: repoRoot },
  );
  return "";
}

// The package.json a file belongs to: the nearest one at or below repoRoot.
function owningManifest(repoRoot, relativePath) {
  let directory = path.dirname(relativePath);
  for (;;) {
    const manifest = path.join(directory, "package.json");
    if (fileExists(path.join(repoRoot, manifest))) {
      return path.normalize(manifest);
    }
    if (directory === "." || directory === "") {
      return;
    }
    directory = path.dirname(directory);
  }
}

// What knip says is unused, kept to what this turn could have caused: findings
// in a file it edited, and dependency findings in the package.json of any
// workspace it edited a file in. The second is wider than the edits on purpose,
// since a dependency goes unused when its last import is deleted somewhere else
// and is added by `pnpm add`, neither of which touches the manifest through an
// edit the ledger sees. An export left unused in a file the turn never opened
// is not reported here; CI's `check:unused` still is.
async function runKnip(repoRoot, relativePaths) {
  const knipPath = path.join(repoRoot, "node_modules/.bin/knip");
  // Prose and styles cannot leave code unused, so a turn that only touched
  // those skips the pass, and they bring no workspace's manifest into scope.
  const code = relativePaths.filter(
    (file) => LINT_EXT.test(file) || path.basename(file) === "package.json",
  );
  if (!fileExists(knipPath) || code.length === 0) {
    return "";
  }
  const edited = new Set(relativePaths.map((file) => path.normalize(file)));
  const manifests = new Set(
    code.map((file) => owningManifest(repoRoot, file)).filter(Boolean),
  );

  // knip exits 1 when it finds anything, so the exit code says nothing here
  // and only JSON that parses counts as an answer. A config error or a crash
  // prints something else and is not the agent's to fix.
  const { stdout } = await execTool(
    knipPath,
    ["--reporter", "json", "--no-progress", "--no-config-hints"],
    { cwd: repoRoot },
  );
  let rows = [];
  try {
    rows = JSON.parse(stdout).issues ?? [];
  } catch {
    return "";
  }

  const lines = [];
  for (const row of rows) {
    const file = path.normalize(row.file);
    const isManifest = path.basename(file) === "package.json";
    if (!edited.has(file) && !(isManifest && manifests.has(file))) {
      continue;
    }
    for (const [kind, issues] of Object.entries(row)) {
      if (!Array.isArray(issues) || kind === "owners") {
        continue;
      }
      for (const issue of issues.flat()) {
        const where = issue.line ? `:${issue.line}:${issue.col ?? 1}` : "";
        lines.push(
          kind === "files"
            ? `${row.file}  unused file`
            : `${row.file}${where}  ${kind}  ${issue.name}`,
        );
      }
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

// The tests that import what this turn edited, run in the package each edit
// belongs to, so a break surfaces before the work lands instead of in CI. A
// package takes part when it has its own vitest and vitest config: a root
// that only hoists the binary would crawl every test in the tree without the
// aliases each package's config sets up; the projects its `test:ci`
// names are the ones run, so a browser project kept out of CI stays out here.
// The whole pass shares one deadline, since a hook that stalls a turn on a slow
// suite costs more than CI catching the break. A package stopped there reports
// the failures it had finished and is named in `cut`, as is one that never got
// to start. An edit that more than RELATED_TESTS_MAX_FILES test files import
// would run into the deadline with most of its work wasted, so there only the
// test files named after an edited file run, and `cut` says so. Workers are
// capped the way CI caps them, since other agents are usually working in the
// same checkout.
const RELATED_TESTS_DEADLINE_SECONDS = Number(
  process.env.RELATED_TESTS_DEADLINE_SECONDS ?? 60,
);
const RELATED_TESTS_MAX_FILES = Number(
  process.env.RELATED_TESTS_MAX_FILES ?? 100,
);
const STOPPED = `stopped at the ${RELATED_TESTS_DEADLINE_SECONDS}s deadline`;
const FINISHED_FAILURES_REPORTER = path.join(
  import.meta.dirname,
  "finished-failures-reporter.mjs",
);
const VITEST_CONFIGS = ["ts", "mts", "js", "mjs"].map(
  (extension) => `vitest.config.${extension}`,
);
const MAX_FAILURES_REPORTED = 10;

function packageTestProjects(packageDirectory) {
  try {
    const { scripts } = JSON.parse(
      fs.readFileSync(path.join(packageDirectory, "package.json"), "utf8"),
    );
    const testCi =
      typeof scripts?.["test:ci"] === "string" ? scripts["test:ci"] : "";
    return [...testCi.matchAll(/--project[= ](\S+)/g)].flatMap((match) => [
      "--project",
      match[1],
    ]);
  } catch {
    return [];
  }
}

// The package's gitignored folders, as vitest excludes. Vitest reads no
// .gitignore, so a probe test an agent left in .tmp/ is related to whatever it
// imports, and would run (calling whatever it calls) and fail the Stop of every
// session that edits that code. It never lands, so it is never this check's.
async function ignoredFolderExcludes(packageDirectory) {
  const { stdout } = await execTool(
    "git",
    [
      ...NO_HOOKS,
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
      "--",
      ".",
    ],
    { cwd: packageDirectory },
  );
  return stdout
    .split("\0")
    .filter((entry) => entry.endsWith("/"))
    .flatMap((folder) => ["--exclude", `${folder}**`]);
}

// How Vitest reports a test or hook that ran past its time limit. Vitest 4
// leaves the placeholder it captured the stack with where the words belong.
const TIMED_OUT =
  /^(?:(?:\w*Error: )?(?:Test|Hook) timed out in \d+ms|Error: STACK_TRACE_ERROR\n)/;

// The failures to report, and the tests that only ran past their time limit.
function describeFailures(report, packageDirectory) {
  const lines = [];
  const timedOut = [];
  for (const file of report.testResults ?? []) {
    const relativeFile = path.relative(packageDirectory, file.name);
    const failed = (file.assertionResults ?? []).filter(
      (assertion) => assertion.status === "failed",
    );
    // A file that fails before any test runs (an import error, a throw at the
    // top level) has no failed assertion, only its own message.
    if (failed.length === 0 && file.status === "failed") {
      if (TIMED_OUT.test(file.message ?? "")) {
        timedOut.push(`${relativeFile} > (its setup)`);
      } else {
        lines.push(`${relativeFile}\n  ${firstLines(file.message)}`);
      }
    }
    for (const assertion of failed) {
      const messages = assertion.failureMessages ?? [];
      if (
        messages.length > 0 &&
        messages.every((message) => TIMED_OUT.test(message))
      ) {
        timedOut.push(`${relativeFile} > ${assertion.fullName}`);
        continue;
      }
      lines.push(
        `${relativeFile} > ${assertion.fullName}\n  ${firstLines(assertion.failureMessages?.[0])}`,
      );
    }
  }
  const shown = lines.slice(0, MAX_FAILURES_REPORTED);
  if (lines.length > shown.length) {
    shown.push(`… and ${lines.length - shown.length} more`);
  }
  return { failures: shown, timedOut };
}

function firstLines(message = "", count = 6) {
  return message.trim().split("\n").slice(0, count).join("\n  ");
}

// The failures a stopped run had finished, one JSON line each, as a report
// describeFailures reads. A last line the stop cut in half is dropped.
function readFinishedFailures(file) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    // Nothing had failed.
  }
  return {
    testResults: lines.flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    }),
  };
}

// Whether a test file is an edited file or named after one in its own folder:
// `chat.test.ts` and `chat-order.test.ts` for `chat.ts`.
function isNamedAfter(testFile, edited) {
  return edited.some((file) => {
    if (file === testFile) {
      return true;
    }
    const { dir, name } = path.parse(file);
    const rest = path.basename(testFile).slice(name.length);
    return (
      path.dirname(testFile) === dir &&
      path.basename(testFile).startsWith(name) &&
      /^[-.]/.test(rest)
    );
  });
}

async function runRelatedTests(repoRoot, relativePaths, times = {}) {
  const byPackage = new Map();
  for (const file of relativePaths.filter((file) => LINT_EXT.test(file))) {
    const manifest = owningManifest(repoRoot, file);
    if (!manifest) {
      continue;
    }
    const packageDirectory = path.join(repoRoot, path.dirname(manifest));
    if (
      !fileExists(path.join(packageDirectory, "node_modules/.bin/vitest")) ||
      !VITEST_CONFIGS.some((name) =>
        fileExists(path.join(packageDirectory, name)),
      )
    ) {
      continue;
    }
    const files = byPackage.get(packageDirectory) ?? [];
    files.push(path.join(repoRoot, file));
    byPackage.set(packageDirectory, files);
  }

  const deadline = Date.now() + RELATED_TESTS_DEADLINE_SECONDS * 1000;
  const sections = [];
  const cut = [];
  const timedOut = [];
  // One package at a time: each run already spreads across workers, and two
  // suites at once on a shared checkout is what the worker cap is there to avoid.
  for (const [packageDirectory, files] of byPackage) {
    const packageName = path.relative(repoRoot, packageDirectory) || ".";
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      cut.push(`${packageName} (${STOPPED})`);
      times.cut = 1;
      continue;
    }
    const outputFile = path.join(
      os.tmpdir(),
      "instrument-agent-hooks",
      `vitest-${process.pid}-${sections.length}-${Date.now()}.json`,
    );
    const finishedFailuresFile = `${outputFile}l`;
    const tooManyFile = `${outputFile}.too-many`;
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    const options = [
      "--run",
      "--passWithNoTests",
      "--maxWorkers=40%",
      ...packageTestProjects(packageDirectory),
      ...(await ignoredFolderExcludes(packageDirectory)),
      "--reporter=json",
      `--reporter=${FINISHED_FAILURES_REPORTER}`,
      `--outputFile=${outputFile}`,
    ];
    const runVitest = (args, env) =>
      execToolUntil(
        path.join(packageDirectory, "node_modules/.bin/vitest"),
        [...args, ...options],
        {
          cwd: packageDirectory,
          env: {
            ...process.env,
            CI: "true",
            FINISHED_FAILURES_FILE: finishedFailuresFile,
            ...env,
          },
          timeout: Math.max(deadline - Date.now(), 1),
        },
      );
    let stopped = await runVitest(["related", ...files], {
      RELATED_TESTS_MAX_FILES: String(RELATED_TESTS_MAX_FILES),
      TOO_MANY_TESTS_FILE: tooManyFile,
    });
    const tooMany = readLines(tooManyFile);
    fs.rmSync(tooManyFile, { force: true });
    if (tooMany.length > 0) {
      times.narrowed = tooMany.length;
      const named = tooMany.filter((file) => isNamedAfter(file, files));
      cut.push(
        `${packageName} (${tooMany.length} test files import the edits, too many to run here, so ${named.length > 0 ? `only the ${named.length} named after an edited file ran` : "none ran"})`,
      );
      if (named.length === 0) {
        continue;
      }
      stopped = await runVitest(named);
    }
    // vitest exits non-zero on a failed test, so only a report that parses
    // counts. A run stopped at the deadline leaves none, and what it had
    // finished is read instead. One that crashed on its own config leaves none
    // either and is not the agent's to fix.
    let report;
    try {
      report = JSON.parse(fs.readFileSync(outputFile, "utf8"));
    } catch {
      if (!stopped) {
        continue;
      }
      cut.push(`${packageName} (${STOPPED})`);
      times.cut = 1;
      report = readFinishedFailures(finishedFailuresFile);
    } finally {
      fs.rmSync(outputFile, { force: true });
      fs.rmSync(finishedFailuresFile, { force: true });
    }
    const { failures, timedOut: late } = describeFailures(
      report,
      packageDirectory,
    );
    timedOut.push(...late.map((test) =>
        packageName === "." ? test : `${packageName}/${test}`,
      ));
    if (failures.length > 0) {
      sections.push(`${packageName}:\n${failures.join("\n")}`);
    }
  }
  if (timedOut.length > 0) {
    times["timed-out"] = timedOut.length;
  }
  return {
    cut,
    timedOut,
    tests: sections.length > 0 ? `${sections.join("\n\n")}\n` : "",
  };
}

// -------------------------------------------------------------------------
// Pipelines
// -------------------------------------------------------------------------

function snapshotMtimes(repoRoot, relativePaths) {
  const mtimes = new Map();
  for (const relativePath of relativePaths) {
    try {
      mtimes.set(
        relativePath,
        fs.statSync(path.join(repoRoot, relativePath)).mtimeMs,
      );
    } catch {
      // Treat an unreadable file as changed so it still gets a final pass.
    }
  }
  return mtimes;
}

// Returns whatever oxlint could not fix, what knip finds unused, which related
// tests fail, and the packages and tests that ran out of time, when `report`
// is set.
async function formatFiles(
  repoRoot,
  relativePaths,
  { report = false, times = {} } = {},
) {
  if (relativePaths.length === 0 || !isInstrumentRepoRoot(repoRoot)) {
    return { cut: [], lint: "", tests: "", timedOut: [], unused: "" };
  }

  // Spelling first, so every pass below sees corrected text. Unfiltered by
  // extension on purpose: typos reads prose, shell scripts, and TOML as
  // readily as it reads code, and typos.toml is the one place that decides
  // what is in scope.
  await timed(times, "typos", () =>
    runBatched(repoRoot, relativePaths, runTypos),
  );

  const oxfmtFiles = relativePaths.filter((relativePath) =>
    OXFMT_EXT.test(relativePath),
  );
  const lintFiles = relativePaths.filter((relativePath) =>
    LINT_EXT.test(relativePath),
  );

  await timed(times, "oxfmt", () =>
    runBatched(repoRoot, oxfmtFiles, runOxfmt),
  );

  const before = snapshotMtimes(repoRoot, lintFiles);
  const lintReport = await timed(times, "oxlint", () =>
    runBatched(repoRoot, lintFiles, (root, batch) =>
      runOxlint(root, batch, { report }),
    ),
  );

  // Lint fixes can change layout, so finish with oxfmt -- but only over the
  // files a fix actually rewrote.
  const after = snapshotMtimes(repoRoot, lintFiles);
  const rewritten = lintFiles.filter(
    (relativePath) =>
      OXFMT_EXT.test(relativePath) &&
      before.get(relativePath) !== after.get(relativePath),
  );
  await timed(times, "oxfmt", () =>
    runBatched(repoRoot, rewritten, runOxfmt),
  );

  // Last, over the code as the fixes left it: a fix that drops an unused
  // import can be what leaves an export unused, and the tests should see the
  // code that will be committed. The two read and never write, so they run
  // side by side.
  const [unused, { cut, tests, timedOut }] = report
    ? await Promise.all([
        timed(times, "knip", () => runKnip(repoRoot, relativePaths)),
        timed(times, "tests", () =>
          runRelatedTests(repoRoot, relativePaths, times),
        ),
      ])
    : ["", { cut: [], tests: "", timedOut: [] }];

  return { cut, lint: lintReport, tests, timedOut, unused };
}

// A checkout's own end-of-turn checks: `scripts/turn-end.ts`, when it has one,
// over the files the turn edited there. `--regenerate` rewrites what a test
// holds equal to an edited source, before anything reads it; without the flag
// it runs the checks the repo keeps for edits that `vitest related` cannot
// trace. It prints what is left to fix, and nothing when that is nothing.
const TURN_END_SCRIPT = "scripts/turn-end.ts";
const TURN_END_TIMEOUT_MS = 60_000;

async function runTurnEnd(repoRoot, relativePaths, { regenerate = false } = {}) {
  if (!fileExists(path.join(repoRoot, TURN_END_SCRIPT))) {
    return "";
  }
  const { stdout } = await execTool(
    process.execPath,
    [
      TURN_END_SCRIPT,
      ...(regenerate ? ["--regenerate"] : []),
      ...relativePaths,
    ],
    { cwd: repoRoot, timeout: TURN_END_TIMEOUT_MS },
  );
  return stdout;
}

// PostToolUse stays deliberately cheap: a single oxfmt on the one file that
// changed. Lint autofixes are batched at Stop instead of paid per edit.
async function formatEditedFile({ filePath }) {
  const repoRoot = getCheckoutRoot(filePath);
  if (!repoRoot) {
    return;
  }
  const relativePath = getSafeRelativePath({ filePath, repoRoot });
  if (
    !relativePath ||
    !fileExists(filePath) ||
    !isInstrumentRepoRoot(repoRoot)
  ) {
    return;
  }
  if (IMMEDIATE_FORMAT_EXT.test(relativePath)) {
    await runOxfmt(repoRoot, [relativePath]);
  }
}

function truncate(report) {
  const maxLength = 6000;
  const body = report.trim();
  return body.length > maxLength
    ? `${body.slice(0, maxLength)}\n… (truncated)`
    : body;
}

// Says that silence about these tests is not a pass.
function describeUnfinished({ cut, timedOut }) {
  const sentences = [];
  if (cut.length > 0) {
    sentences.push(
      `Not all related tests ran in ${cut.join("; ")}.`,
    );
  }
  if (timedOut.length > 0) {
    const more = timedOut.length - MAX_FAILURES_REPORTED;
    sentences.push(
      `These ran past their own time limit, usually because the computer was busy: ${timedOut.slice(0, MAX_FAILURES_REPORTED).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`,
    );
  }
  if (sentences.length > 0) {
    sentences.push(
      "Treat what did not run or finish as not run, not as passing or failing.",
    );
  }
  return sentences.join(" ");
}

function buildReason({ cut, lint, tests, timedOut, turnEnd, unused }) {
  const sections = [];
  if (lint.trim()) {
    sections.push(
      `oxlint reported problems that --fix could not resolve. Fix them before finishing:\n\n${truncate(lint)}`,
    );
  }
  if (unused.trim()) {
    sections.push(
      `knip found code and dependencies nothing uses in what you changed, which fails CI's check:unused. Delete or unexport each one, or remove the dependency, before finishing:\n\n${truncate(unused)}`,
    );
  }
  if (tests.trim()) {
    sections.push(
      `Tests that import what you changed fail, which fails CI's test:ci. Fix the code or the test before finishing. A failure in code you did not touch can be another agent's work in progress; if so, say that and leave it:\n\n${truncate(tests)}`,
    );
  }
  if (turnEnd.trim()) {
    sections.push(
      `The repo's own end-of-turn checks (scripts/turn-end.ts) found these in what you changed, which would fail at landing. Fix them before finishing:\n\n${truncate(turnEnd)}`,
    );
  }
  const unfinished = describeUnfinished({ cut, timedOut });
  if (sections.length > 0 && unfinished) {
    sections.push(unfinished);
  }
  return sections.join("\n\n");
}

// -------------------------------------------------------------------------
// Event handling
// -------------------------------------------------------------------------

function getCodexEditedPaths(data) {
  const command =
    typeof data.tool_input?.command === "string" ? data.tool_input.command : "";
  const paths = new Set();

  for (const line of command.split("\n")) {
    const match = /^\*\*\* (?:Add|Update) File: (.+)$/.exec(line);
    if (match) {
      paths.add(match[1].trim());
    }
  }

  return [...paths];
}

// Cursor runtime delivers camelCase names; Claude Code delivers PascalCase.
function normalizeEventName(name) {
  if (name === "postToolUse") {
    return "PostToolUse";
  }
  if (name === "stop") {
    return "Stop";
  }
  return name;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(chunks.join("")));
    process.stdin.on("error", reject);
  });
}

// A gitignored file is scratch the turn made for itself (a probe script in
// .tmp/, a *.local/ note) and never lands, so the Stop pass leaves it out:
// fixing its lint or its tests would be work on something nobody keeps. A
// tracked file stays in even under an ignored folder, as git check-ignore
// reports only untracked matches.
async function dropIgnored(repoRoot, relativePaths) {
  const { stdout } = await execTool(
    "git",
    [...NO_HOOKS, "check-ignore", "--", ...relativePaths],
    { cwd: repoRoot },
  );
  // Git may print a Windows path with forward slashes.
  const slashed = (relativePath) => relativePath.replaceAll("\\", "/");
  const ignored = new Set(stdout.split(/\r?\n/).filter(Boolean).map(slashed));
  return relativePaths.filter(
    (relativePath) => !ignored.has(slashed(relativePath)),
  );
}

// The caller is handed a subagent's last message and nothing before it, so a
// reply about these fixes alone would replace the report it stopped with.
const REPEAT_REPORT =
  "Whoever started you sees only your last message. After fixing this, end with your full report again, updated for the fixes, not only a note about them.";

async function handleStop({ data, repoRoot }) {
  if (getStopRoots({ data, repoRoot }).length === 0) {
    return "{}";
  }

  pruneSessionEdits();
  const { done, editedPaths } = takeSessionEdits(ledgerId(data));
  try {
    return editedPaths.length === 0
      ? "{}"
      : await checkEdits({ data, editedPaths });
  } finally {
    // An error of the hook's own would come back at every Stop.
    done();
  }
}

async function checkEdits({ data, editedPaths }) {
  // Claude Code Stop and SubagentStop only: hand remaining problems back to
  // the agent so it fixes them in-context instead of via a manual lint run.
  // Other runtimes (Codex "stop") do not honor the block contract, so they
  // keep formatting silently. Skip when stop_hook_active so the agent gets a
  // single fix attempt (no loops).
  const shouldReport =
    (data.hook_event_name === "Stop" ||
      data.hook_event_name === "SubagentStop") &&
    data.stop_hook_active !== true;

  // Each file is checked from its own checkout, so a session that edited a
  // worktree and then left it still has that work checked by the worktree's
  // tools, not by whichever checkout the session ended in.
  // A checkout's own checks go around the shared ones: what an edit made
  // stale is written again before the related tests read it, and the rest run
  // over the code as the fixes left it.
  const found = {
    cut: [],
    lint: "",
    tests: "",
    timedOut: [],
    turnEnd: "",
    unused: "",
  };
  for (const group of groupByCheckout(editedPaths)) {
    const root = group.repoRoot;
    const relativePaths = await dropIgnored(root, group.relativePaths);
    if (relativePaths.length === 0) {
      continue;
    }
    const start = performance.now();
    const times = {};
    const regenerated = await timed(times, "regenerate", () =>
      runTurnEnd(root, relativePaths, { regenerate: true }),
    );
    const { cut, lint, tests, timedOut, unused } = await formatFiles(
      root,
      relativePaths,
      { report: shouldReport, times },
    );
    found.cut.push(...cut);
    found.timedOut.push(...timedOut);
    found.lint += lint;
    found.tests += tests;
    found.unused += unused;
    if (shouldReport) {
      found.turnEnd +=
        regenerated +
        (await timed(times, "turn-end", () =>
          runTurnEnd(root, relativePaths),
        ));
    }
    const steps = Object.entries(times)
      .map(([step, ms]) => `${step}=${ms}`)
      .join(" ");
    await logStopTimings(
      root,
      `${new Date().toISOString()} ${ledgerId(data)} ${data.hook_event_name ?? "stop"} files=${relativePaths.length} ${steps} total=${Math.round(performance.now() - start)}`,
    );
  }

  const reason = buildReason(found);
  // A blocked agent reads about its unfinished tests in the reason.
  if (!reason || data.hook_event_name === "SubagentStop") {
    recordStoppedTests(data.session_id, found);
  }
  if (!reason) {
    // systemMessage ends the turn and shows the person the note.
    const unfinished = describeUnfinished(found);
    return unfinished ? JSON.stringify({ systemMessage: unfinished }) : "{}";
  }
  return JSON.stringify({
    decision: "block",
    reason:
      data.hook_event_name === "SubagentStop"
        ? `${reason}\n\n${REPEAT_REPORT}`
        : reason,
  });
}

async function handleEdit({ cwd, data, eventName }) {
  if (
    eventName === "afterFileEdit" &&
    typeof data.file_path === "string" &&
    data.file_path.length > 0
  ) {
    const filePath = path.resolve(data.file_path);
    await formatEditedFile({ filePath });
    recordSessionEdit(ledgerId(data), filePath);
    return;
  }

  if (eventName === "PreToolUse" && data.tool_name === "Bash") {
    await snapshotBeforeShell({ cwd, data });
    return;
  }

  if (eventName !== "PostToolUse") {
    return;
  }

  if (data.tool_name === "Bash") {
    await recordShellEdits({ cwd, data });
    return;
  }

  if (data.tool_name === "apply_patch") {
    const filePaths = getCodexEditedPaths(data).map((filePath) =>
      path.resolve(cwd, filePath),
    );
    await Promise.all(
      filePaths.map((filePath) => formatEditedFile({ filePath })),
    );
    for (const filePath of filePaths) {
      recordSessionEdit(ledgerId(data), filePath);
    }
    return;
  }

  if (
    (data.tool_name === "Edit" || data.tool_name === "Write") &&
    typeof data.tool_input?.file_path === "string" &&
    data.tool_input.file_path.length > 0
  ) {
    const filePath = path.resolve(data.tool_input.file_path);
    await formatEditedFile({ filePath });
    recordSessionEdit(ledgerId(data), filePath);
  }
}

const raw = await readStdin();
let data = {};
try {
  data = JSON.parse(raw || "{}");
} catch (error) {
  console.error("[format-hook] invalid JSON stdin", error.message);
  process.stdout.write("{}");
  // eslint-disable-next-line n/no-process-exit, unicorn/no-process-exit
  process.exit(0);
}

let result = "{}";
try {
  const cwd = process.cwd();
  const [repoRoot, checkouts] = await Promise.all([
    getRepoRoot(cwd),
    listOwnCheckouts(),
  ]);
  ownCheckouts = checkouts;
  const eventName = normalizeEventName(data.hook_event_name);

  if (eventName === "Stop" || eventName === "SubagentStop") {
    result = await handleStop({ data, repoRoot });
  } else {
    await handleEdit({ cwd, data, eventName });
    if (
      eventName === "UserPromptSubmit" ||
      (eventName === "PreToolUse" && data.tool_name === "Bash")
    ) {
      result = takeStoppedTestsNote(data);
    }
  }
} catch (error) {
  console.error("[format-hook]", error?.message ?? error);
}

process.stdout.write(result);
// eslint-disable-next-line n/no-process-exit, unicorn/no-process-exit
process.exit(0);
