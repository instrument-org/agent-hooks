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
// Edit or Write event says which. PreToolUse on Bash notes the mtime of every
// file the command's text names, and PostToolUse records each one that is new
// or whose mtime moved as this session's edit, formatted like an Edit. A file a
// parallel agent saves in the same checkout during those seconds is not named
// by this command, so it stays out of the ledger; a script that writes files it
// never names is missed. Git is asked only about files that did change, so a
// command that writes nothing costs two node startups and no git.
// -------------------------------------------------------------------------

function shellSnapshotFile(sessionId, toolUseId) {
  return path.join(
    os.tmpdir(),
    "instrument-agent-hooks",
    `${sessionId}.bash-${toolUseId ?? "call"}.json`,
  );
}

// Which of these files, relative to a checkout, are changed or untracked;
// undefined when git cannot say. A gitignored file is neither.
async function dirtyFiles(repoRoot, relativePaths) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      [
        ...NO_HOOKS,
        // Writing the refreshed index would take the lock other sessions'
        // commits need.
        "--no-optional-locks",
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        // Reading a submodule would run a git of its own there.
        "--ignore-submodules=all",
        "--",
        ...relativePaths,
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
  return new Set(
    stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => path.normalize(entry.slice(3))),
  );
}

// Which of these files, relative to a checkout, a commit made since `at`
// touched. Git dates a commit to the second, so one from earlier in that second
// counts too.
async function filesCommittedSince(repoRoot, relativePaths, at) {
  const { stdout } = await execTool(
    "git",
    [
      ...NO_HOOKS,
      "--literal-pathspecs",
      "log",
      `--since=${Math.floor(at / 1000)}`,
      "--format=",
      "--name-only",
      "--no-renames",
      "--no-show-signature",
      "-z",
      "--",
      ...relativePaths,
    ],
    { cwd: repoRoot },
  );
  return new Set(
    stdout.split("\0").map((entry) => path.normalize(entry.trim())),
  );
}

// One shell word: quoted parts and bare ones run together, `"$W"/src/a.ts`.
const SHELL_WORD = String.raw`(?:"[^"\n]*"|'[^'\n]*'|\\ |[^\s"'\\;&|<>()])+`;

// A shell word's value: quotes gone, and `~`, `$VAR` and `${VAR}` expanded
// outside single quotes the way the shell would.
function expandShellWord(word, variables) {
  const home = /^~(?=\/|$)/.test(word) ? os.homedir() : "";
  return (
    home +
    word
      .slice(home ? 1 : 0)
      .replaceAll(
        /'([^']*)'|"([^"]*)"|\\( )|([^"'\\]+)/g,
        (_, literal, quoted, space, bare) =>
          literal ?? space ?? expandVariables(quoted ?? bare, variables),
      )
  );
}

function expandVariables(text, variables) {
  return text.replaceAll(
    /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (_, braced, bare) =>
      variables.get(braced ?? bare) ?? process.env[braced ?? bare] ?? "",
  );
}

// The directory the command starts in and every one it `cd`s or `pushd`es
// into, each resolved against the one before it, and the variables it assigns.
function readShellCommand(command, cwd) {
  const directories = new Set([cwd]);
  const variables = new Map();
  let current = cwd;
  // Not `\s`: a heredoc's run of blank lines would be read again from each one.
  const pattern = new RegExp(
    String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:export[ \t]+)?([A-Za-z_]\w*)=|(?:cd|pushd)[ \t]+)(${SHELL_WORD})`,
    "g",
  );
  for (const [, variable, word] of command.matchAll(pattern)) {
    const value = expandShellWord(word, variables);
    if (variable) {
      variables.set(variable, value);
    } else if (value !== "" && value !== "-") {
      current = path.resolve(current, value);
      directories.add(current);
    }
  }
  return { directories, variables };
}

// Where a path can start and end in a command: a whole shell word, what a pair
// of quotes holds (a path with a space, in code the command carries), and a run
// of characters with no quote or punctuation around it.
const NAMED_PATHS = [
  /((?:"[^"\n]*"|'[^'\n]*'|\\ |\$\{\w+\}|[^\s"'`\\;&|<>(){}=,:*?!])+)/g,
  /"([^"\n]*)"/g,
  /'([^'\n]*)'/g,
  /((?:\$\{\w+\}|[^\s"'`\\;&|<>(){}=,:*?!])+)/g,
];
const MAX_PATH_LENGTH = 1024;

// Every file in a checkout that the command spells the path of, absolutely or
// as seen from a directory it runs in, with its mtime. A bare file name counts
// only from the directory that holds the file: a parallel agent's
// `permissions/location.ts` saved during a command that writes
// `routes/location.ts` is not this one's.
function filesNamedBy(command, cwd) {
  const text =
    process.platform === "win32" ? command.replaceAll("\\", "/") : command;
  const { directories, variables } = readShellCommand(text, cwd);
  // A script in a heredoc can `cd` into many folders this computer has none of.
  const existing = [...directories].filter((directory) =>
    fs.existsSync(directory),
  );
  const names = new Set();
  for (const pattern of NAMED_PATHS) {
    for (const [, name] of text.matchAll(pattern)) {
      // As written too, for a file whose own name has a `$` in it.
      names.add(name).add(expandShellWord(name, variables));
    }
  }
  const files = {};
  for (const name of names) {
    // `//host/share` would send Windows looking for the host.
    if (!name || name.length > MAX_PATH_LENGTH || name.startsWith("//")) {
      continue;
    }
    for (const directory of path.isAbsolute(name) ? [cwd] : existing) {
      const filePath = path.resolve(directory, name);
      if (files[filePath] !== undefined) {
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(filePath, { throwIfNoEntry: false });
      } catch {
        // Not a path this computer can have.
      }
      if (stat?.isFile() && getCheckoutRoot(filePath)) {
        files[filePath] = stat.mtimeMs;
      }
    }
  }
  return files;
}

function shellCommand(data) {
  return typeof data.tool_input?.command === "string"
    ? data.tool_input.command
    : "";
}

function snapshotBeforeShell({ cwd, data }) {
  if (!data.session_id) {
    return;
  }
  // PostToolUse's own cwd is wherever the command ended.
  const startedIn = data.cwd ?? cwd;
  const at = Date.now();
  const files = filesNamedBy(shellCommand(data), startedIn);
  try {
    const file = shellSnapshotFile(data.session_id, data.tool_use_id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at, files, startedIn }));
  } catch {
    // Best effort -- without a snapshot this command's writes go unrecorded.
  }
}

// Records the files the command wrote and returns them.
async function recordShellEdits({ data }) {
  if (!data.session_id) {
    return [];
  }
  const snapshot = shellSnapshotFile(data.session_id, data.tool_use_id);
  let before;
  try {
    before = JSON.parse(fs.readFileSync(snapshot, "utf8"));
    fs.unlinkSync(snapshot);
  } catch {
    return [];
  }
  const { at, files, startedIn } = before;
  const changed = Object.entries(filesNamedBy(shellCommand(data), startedIn))
    .filter(([filePath, mtime]) => files[filePath] !== mtime)
    .map(([filePath]) => filePath);
  if (changed.length === 0) {
    return [];
  }
  ownCheckouts = await listOwnCheckouts();
  const recorded = await Promise.all(
    groupByCheckout(changed).map(async ({ relativePaths, repoRoot }) => {
      const dirty = await dirtyFiles(repoRoot, relativePaths);
      if (!dirty) {
        return [];
      }
      // A file with no change left in it was written and committed by this
      // command, or only put back as it was, which is no edit. The committed
      // one waits for Stop, which says when it rewrites a committed file.
      const written = relativePaths.filter((file) => dirty.has(file));
      const clean = relativePaths.filter((file) => !dirty.has(file));
      const committed =
        clean.length > 0
          ? await filesCommittedSince(repoRoot, clean, at)
          : new Set();
      const absolute = (file) => path.join(repoRoot, file);
      await Promise.all(
        written.map((file) => formatEditedFile({ filePath: absolute(file) })),
      );
      return [
        ...written,
        ...clean.filter((file) => committed.has(file)),
      ].map((file) => absolute(file));
    }),
  );
  for (const filePath of recorded.flat()) {
    recordSessionEdit(ledgerId(data), filePath);
  }
  return recorded.flat();
}

// -------------------------------------------------------------------------
// Notes
//
// What a Stop found that is not worth a turn: tests that did not run or finish,
// a step of the repo's own that did not, a committed file a fixer rewrote, and
// words that may be misspelled. Everything a Stop hook can say to the agent,
// additionalContext included, starts another turn, so they wait in a file keyed
// by session instead, one Stop a line, and reach the agent with its next prompt
// or shell command, whichever comes first. A subagent's go to the session that
// started it, which is the one that lands or pushes the work.
// -------------------------------------------------------------------------

const NOTE_KINDS = [
  "cut",
  "timedOut",
  "passedAlone",
  "notRun",
  "rewritten",
  "spelling",
];

function notesFile(sessionId) {
  return path.join(
    os.tmpdir(),
    "instrument-agent-hooks",
    `${sessionId}.notes`,
  );
}

function recordNotes(sessionId, found) {
  if (!sessionId || !describeNotes(found)) {
    return;
  }
  try {
    const file = notesFile(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const notes = Object.fromEntries(
      NOTE_KINDS.map((kind) => [kind, found[kind]]),
    );
    fs.appendFileSync(file, `${JSON.stringify(notes)}\n`);
  } catch {
    // Best effort: the person still sees the note on screen.
  }
}

// The hook output that tells the agent, or "{}" when nothing is waiting.
function takeNotes(data) {
  if (!data.session_id || data.agent_id) {
    return "{}";
  }
  const stops = takeLines(notesFile(data.session_id)).map((line) =>
    JSON.parse(line),
  );
  if (stops.length === 0) {
    return "{}";
  }
  const notes = Object.fromEntries(
    NOTE_KINDS.map((kind) => [
      kind,
      [...new Set(stops.flatMap((stop) => stop[kind]))],
    ]),
  );
  return hookContext(
    data,
    `From the checks when you or a subagent of yours last finished: ${describeNotes(notes)}`,
  );
}

function hookContext(data, additionalContext) {
  return JSON.stringify({
    hookSpecificOutput: {
      additionalContext,
      hookEventName: data.hook_event_name,
    },
  });
}

// -------------------------------------------------------------------------
// Told once
//
// What an agent hears about once, however often it comes up again: a package's
// AGENTS.md, and a word that is spelled the way it means to spell it.
// -------------------------------------------------------------------------

function toldFile(id) {
  return path.join(os.tmpdir(), "instrument-agent-hooks", `${id}.told`);
}

function markTold(id, lines) {
  if (!id || lines.length === 0) {
    return;
  }
  try {
    const file = toldFile(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${lines.join("\n")}\n`);
  } catch {
    // Best effort: it may be said again.
  }
}

// -------------------------------------------------------------------------
// Package rules
//
// Claude Code attaches a package's AGENTS.md when its own file tools read a
// file there, which an agent that works from Bash or in another worktree may
// never do. The first edit it makes in a package names the file, unless its
// transcript shows it has read it.
// -------------------------------------------------------------------------

// The nearest AGENTS.md above a file and below its checkout's root.
function packageRules(repoRoot, relativePath) {
  let directory = path.dirname(relativePath);
  while (directory !== ".") {
    const rules = path.join(directory, "AGENTS.md");
    if (fileExists(path.join(repoRoot, rules))) {
      return rules;
    }
    directory = path.dirname(directory);
  }
}

// A subagent's own calls are in a transcript of its own beside the session's,
// one folder deeper when a workflow started it.
function transcriptPath(data) {
  if (typeof data.transcript_path !== "string") {
    return;
  }
  if (!data.agent_id) {
    return data.transcript_path;
  }
  const folder = path.join(
    data.transcript_path.replace(/\.jsonl$/, ""),
    "subagents",
  );
  const name = `agent-${data.agent_id}.jsonl`;
  let workflows = [];
  try {
    workflows = fs.readdirSync(path.join(folder, "workflows"));
  } catch {
    // None ran.
  }
  return [
    path.join(folder, name),
    ...workflows.map((id) => path.join(folder, "workflows", id, name)),
  ].find((file) => fileExists(file));
}

// Whether a transcript line shows the agent was given these rules: Claude Code
// attached them, or a tool call names the file. A package's CLAUDE.md is the
// same file by another name.
function lineShowsRules(line, rules) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return false;
  }
  const spellings = [rules, path.join(path.dirname(rules), "CLAUDE.md")];
  const isRules = (file) =>
    typeof file === "string" &&
    spellings.some((spelling) => path.normalize(file).endsWith(path.sep + spelling));
  if (entry.attachment?.type === "nested_memory") {
    return isRules(entry.attachment.path);
  }
  const content = entry.message?.content;
  return (
    Array.isArray(content) &&
    content.some(
      ({ input, type }) =>
        type === "tool_use" &&
        (isRules(input?.file_path) ||
          (typeof input?.command === "string" &&
            Object.keys(filesNamedBy(input.command, entry.cwd ?? "/")).some(
              (file) => isRules(file),
            ))),
    )
  );
}

// Read in chunks and parsed only where a line can matter: a long session's
// transcript is hundreds of megabytes.
async function hasReadRules(transcript, rules) {
  if (!transcript || !fileExists(transcript)) {
    return false;
  }
  let rest = Buffer.alloc(0);
  const shows = (lines) => {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      let at = lines.indexOf(name);
      while (at !== -1) {
        const next = lines.indexOf("\n", at);
        const end = next === -1 ? lines.length : next;
        const line = lines.subarray(lines.lastIndexOf("\n", at) + 1, end);
        if (
          (line.includes('"nested_memory"') || line.includes('"tool_use"')) &&
          lineShowsRules(line.toString("utf8"), rules)
        ) {
          return true;
        }
        at = lines.indexOf(name, end);
      }
    }
    return false;
  };
  for await (const chunk of fs.createReadStream(transcript, {
    highWaterMark: 4 * 1024 * 1024,
  })) {
    const read = Buffer.concat([rest, chunk]);
    const end = read.lastIndexOf("\n") + 1;
    if (shows(read.subarray(0, end))) {
      return true;
    }
    rest = read.subarray(end);
  }
  return shows(rest);
}

// The context that names the rules of each package these files are the agent's
// first edits in, or "".
async function describePackageRules(data, filePaths) {
  const id = ledgerId(data);
  if (!id || filePaths.length === 0) {
    return "";
  }
  const told = new Set(readLines(toldFile(id)));
  const found = new Map();
  for (const { relativePaths, repoRoot } of groupByCheckout(filePaths)) {
    for (const relativePath of relativePaths) {
      const rules = packageRules(repoRoot, relativePath);
      if (rules && rules !== relativePath && !told.has(rules)) {
        const files = found.get(rules)?.relativePaths ?? [];
        found.set(rules, {
          relativePaths: [...files, relativePath],
          repoRoot,
        });
      }
    }
  }
  const sentences = [];
  for (const [rules, { relativePaths, repoRoot }] of found) {
    if ((await dropIgnored(repoRoot, relativePaths)).length === 0) {
      continue;
    }
    markTold(id, [rules]);
    if (await hasReadRules(transcriptPath(data), rules)) {
      continue;
    }
    const file = path.join(repoRoot, rules);
    const headings = [
      ...fs.readFileSync(file, "utf8").matchAll(/^## (.+)$/gm),
    ].map((match) => match[1].trim());
    sentences.push(
      `You changed ${path.dirname(rules)}. Its rules are in ${file}${headings.length > 0 ? ` (${headings.join("; ")})` : ""}. Read the sections your change touches before going on.`,
    );
  }
  return sentences.join("\n");
}

// Delete the hook's files older than a week so /tmp does not accumulate.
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

// The words typos would correct, one `<file>:<line>:<column>: ...` a line. They
// are listed and never written: typos corrects any word it has a single
// correction for, which rewrites names, ids and code it does not know.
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
  // quoting the spellings it is about.
  const { stdout } = await execTool(
    binary ?? process.execPath,
    [
      ...(binary ? [] : [runnerPath]),
      "--format",
      "brief",
      "--force-exclude",
      ...files,
    ],
    { cwd: repoRoot },
  );
  return stdout;
}

// The possible misspellings this agent has not been told about.
function newMisspellings(id, printed) {
  const told = new Set(readLines(toldFile(id)));
  const found = new Map();
  for (const line of printed.split("\n")) {
    const match = /^(.+?):\d+:\d+: (?:error: )?(.+)$/.exec(line);
    // A word used twenty times in a file is one thing to look at.
    const key = match && `${match[1]}: ${match[2]}`;
    if (key && !told.has(key) && !found.has(key)) {
      found.set(key, line.replace(": error: ", ": "));
    }
  }
  markTold(id, [...found.keys()]);
  return [...found.values()];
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
// Files that fail are run once more on one worker, since a busy computer fails
// tests that pass alone. An edit that fails more files than this broke them.
const MAX_FILES_RUN_ALONE = 5;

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

// The failures to report by the name of their test, and the tests that ran past
// their time limit. One that did can also fail an assertion on its way out, so
// its first message decides.
function describeFailures(report, packageDirectory) {
  const failures = new Map();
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
        failures.set(relativeFile, firstLines(file.message));
      }
    }
    for (const assertion of failed) {
      const name = `${relativeFile} > ${assertion.fullName}`;
      const message = assertion.failureMessages?.[0] ?? "";
      if (TIMED_OUT.test(message)) {
        timedOut.push(name);
      } else {
        failures.set(name, firstLines(message));
      }
    }
  }
  return { failures, timedOut };
}

function listFailures(failures) {
  const lines = [...failures].map(([name, message]) => `${name}\n  ${message}`);
  const shown = lines.slice(0, MAX_FAILURES_REPORTED);
  if (lines.length > shown.length) {
    shown.push(`… and ${lines.length - shown.length} more`);
  }
  return shown.join("\n");
}

function testFileOf(name) {
  return name.split(" > ")[0];
}

// The tests a report says passed, and the files where all did, by the names
// describeFailures gives them.
function testsPassed(report, packageDirectory) {
  return new Set(
    (report.testResults ?? []).flatMap((file) => {
      const relativeFile = path.relative(packageDirectory, file.name);
      return [
        ...(file.status === "passed" ? [relativeFile] : []),
        ...(file.assertionResults ?? [])
          .filter(({ status }) => status === "passed")
          .map(({ fullName }) => `${relativeFile} > ${fullName}`),
      ];
    }),
  );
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
  const passedAlone = [];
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
      ...packageTestProjects(packageDirectory),
      ...(await ignoredFolderExcludes(packageDirectory)),
      "--reporter=json",
      `--reporter=${FINISHED_FAILURES_REPORTER}`,
      `--outputFile=${outputFile}`,
    ];
    const runVitest = (args, { env, maxWorkers = "40%" } = {}) =>
      execToolUntil(
        path.join(packageDirectory, "node_modules/.bin/vitest"),
        [...args, `--maxWorkers=${maxWorkers}`, ...options],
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
    const takeReport = () => {
      try {
        return JSON.parse(fs.readFileSync(outputFile, "utf8"));
      } catch {
        return undefined;
      } finally {
        fs.rmSync(outputFile, { force: true });
      }
    };
    let stopped = await runVitest(["related", ...files], {
      env: {
        RELATED_TESTS_MAX_FILES: String(RELATED_TESTS_MAX_FILES),
        TOO_MANY_TESTS_FILE: tooManyFile,
      },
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
    const inRepo = (test) =>
      packageName === "." ? test : `${packageName}/${test}`;
    // vitest exits non-zero on a failed test, so only a report that parses
    // counts. A run stopped at the deadline leaves none, and what it had
    // finished is read instead. One that crashed on its own config leaves none
    // either and is not the agent's to fix.
    let report = takeReport();
    const finished = report !== undefined;
    if (!finished) {
      if (!stopped) {
        fs.rmSync(finishedFailuresFile, { force: true });
        continue;
      }
      cut.push(`${packageName} (${STOPPED})`);
      times.cut = 1;
      report = readFinishedFailures(finishedFailuresFile);
    }
    let { failures, timedOut: late } = describeFailures(
      report,
      packageDirectory,
    );
    const failedFiles = [...new Set([...failures.keys()].map(testFileOf))];
    if (
      finished &&
      failedFiles.length > 0 &&
      failedFiles.length <= MAX_FILES_RUN_ALONE &&
      Date.now() < deadline
    ) {
      await runVitest(
        failedFiles.map((file) => path.join(packageDirectory, file)),
        { maxWorkers: 1 },
      );
      const alone = takeReport();
      if (alone) {
        const again = describeFailures(alone, packageDirectory);
        const passed = testsPassed(alone, packageDirectory);
        passedAlone.push(
          ...[...failures.keys()]
            .filter((name) => passed.has(name))
            .map(inRepo),
        );
        late.push(...again.timedOut.filter((name) => failures.has(name)));
        failures = new Map(
          [...failures].filter(
            ([name]) => !passed.has(name) && !again.timedOut.includes(name),
          ),
        );
      }
    }
    fs.rmSync(finishedFailuresFile, { force: true });
    timedOut.push(...late.map(inRepo));
    if (failures.size > 0) {
      sections.push(`${packageName}:\n${listFailures(failures)}`);
    }
  }
  if (timedOut.length > 0) {
    times["timed-out"] = timedOut.length;
  }
  if (passedAlone.length > 0) {
    times["passed-alone"] = passedAlone.length;
  }
  return {
    cut,
    passedAlone,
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

const NOTHING_RELATED = { cut: [], passedAlone: [], tests: "", timedOut: [] };

// Returns the files the fixers rewrote and, when `report` is set, whatever
// oxlint could not fix, what knip finds unused, which related tests fail or did
// not finish, and what may be misspelled.
async function formatFiles(
  repoRoot,
  relativePaths,
  { report = false, times = {} } = {},
) {
  if (relativePaths.length === 0 || !isInstrumentRepoRoot(repoRoot)) {
    return {
      ...NOTHING_RELATED,
      lint: "",
      misspelled: "",
      rewritten: [],
      unused: "",
    };
  }

  const asWritten = snapshotMtimes(repoRoot, relativePaths);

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
  const lintFixed = lintFiles.filter(
    (relativePath) =>
      OXFMT_EXT.test(relativePath) &&
      before.get(relativePath) !== after.get(relativePath),
  );
  await timed(times, "oxfmt", () =>
    runBatched(repoRoot, lintFixed, runOxfmt),
  );
  const asFixed = snapshotMtimes(repoRoot, relativePaths);
  const rewritten = relativePaths.filter(
    (relativePath) => asWritten.get(relativePath) !== asFixed.get(relativePath),
  );

  // Last, over the code as the fixes left it: a fix that drops an unused
  // import can be what leaves an export unused, and the tests should see the
  // code that will be committed. All three read and never write, so they run
  // side by side. Spelling is unfiltered by extension on purpose: typos reads
  // prose, shell scripts, and TOML as readily as it reads code, and typos.toml
  // is the one place that decides what is in scope.
  const [unused, related, misspelled] = report
    ? await Promise.all([
        timed(times, "knip", () => runKnip(repoRoot, relativePaths)),
        timed(times, "tests", () =>
          runRelatedTests(repoRoot, relativePaths, times),
        ),
        timed(times, "typos", () =>
          runBatched(repoRoot, relativePaths, runTypos),
        ),
      ])
    : ["", NOTHING_RELATED, ""];

  return { ...related, lint: lintReport, misspelled, rewritten, unused };
}

// A checkout's own end-of-turn checks: `scripts/turn-end.ts`, when it has one,
// over the files the turn edited there. `--regenerate` rewrites what a test
// holds equal to an edited source, before anything reads it; without the flag
// it runs the checks the repo keeps for edits that `vitest related` cannot
// trace. It prints what is left to fix, and nothing when that is nothing. A line
// that starts with `not-run: ` says what it had no time for, which is a note
// rather than something to fix.
const TURN_END_SCRIPT = "scripts/turn-end.ts";
const TURN_END_TIMEOUT_MS = 60_000;
const NOT_RUN = "not-run: ";

async function runTurnEnd(repoRoot, relativePaths, { regenerate = false } = {}) {
  if (!fileExists(path.join(repoRoot, TURN_END_SCRIPT))) {
    return { notRun: [], toFix: "" };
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
  const lines = stdout.split("\n");
  return {
    notRun: lines
      .filter((line) => line.startsWith(NOT_RUN))
      .map((line) => line.slice(NOT_RUN.length).trim()),
    toFix: lines.filter((line) => !line.startsWith(NOT_RUN)).join("\n"),
  };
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

function listFirst(items, separator = "; ") {
  const more = items.length - MAX_FAILURES_REPORTED;
  return `${items.slice(0, MAX_FAILURES_REPORTED).join(separator)}${more > 0 ? `${separator}and ${more} more` : ""}`;
}

// What a Stop found that does not block. Of the tests, it says that silence
// about them is not a pass. The person is spared the spelling: many of those
// words are right.
function describeNotes(
  { cut, notRun, passedAlone, rewritten, spelling, timedOut },
  { toAgent = true } = {},
) {
  const sentences = [];
  if (cut.length > 0) {
    sentences.push(`Not all related tests ran in ${cut.join("; ")}.`);
  }
  if (timedOut.length > 0) {
    sentences.push(
      `These ran past their own time limit, usually because the computer was busy: ${listFirst(timedOut)}.`,
    );
  }
  if (sentences.length > 0) {
    sentences.push(
      "Treat what did not run or finish as not run, not as passing or failing.",
    );
    if (toAgent) {
      sentences.push(
        "A landing script runs them again; before pushing to main any other way, run the ones your change affects.",
      );
    }
  }
  if (passedAlone.length > 0) {
    sentences.push(
      `These failed once and passed when run alone, usually because the computer was busy: ${listFirst(passedAlone)}.`,
    );
  }
  if (notRun.length > 0) {
    sentences.push(`Out of time at the end of the turn: ${notRun.join("; ")}.`);
  }
  if (rewritten.length > 0) {
    sentences.push(
      `The format hook rewrote these after they were committed, so commit the change: ${listFirst(rewritten)}.`,
    );
  }
  if (toAgent && spelling.length > 0) {
    sentences.push(
      `Possible misspellings in files you changed; fix the ones that are, and leave names and code alone:\n${listFirst(spelling, "\n")}`,
    );
  }
  return sentences.join(" ");
}

function buildReason(found) {
  const { lint, tests, turnEnd, unused } = found;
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
  const notes = describeNotes(found);
  if (sections.length > 0 && notes) {
    sections.push(notes);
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
  const fromClaude =
    data.hook_event_name === "Stop" || data.hook_event_name === "SubagentStop";
  const shouldReport = fromClaude && data.stop_hook_active !== true;

  // Each file is checked from its own checkout, so a session that edited a
  // worktree and then left it still has that work checked by the worktree's
  // tools, not by whichever checkout the session ended in.
  // A checkout's own checks go around the shared ones: what an edit made
  // stale is written again before the related tests read it, and the rest run
  // over the code as the fixes left it.
  const found = {
    cut: [],
    lint: "",
    notRun: [],
    passedAlone: [],
    rewritten: [],
    spelling: [],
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
    const [regenerated, uncommitted] = await Promise.all([
      timed(times, "regenerate", () =>
        runTurnEnd(root, relativePaths, { regenerate: true }),
      ),
      dirtyFiles(root, relativePaths),
    ]);
    const { misspelled, rewritten, ...problems } = await formatFiles(
      root,
      relativePaths,
      { report: shouldReport, times },
    );
    for (const [kind, value] of Object.entries(problems)) {
      found[kind] = found[kind].concat(value);
    }
    if (fromClaude) {
      found.notRun.push(...regenerated.notRun);
      found.rewritten.push(
        ...(uncommitted
          ? rewritten
              .filter((file) => !uncommitted.has(path.normalize(file)))
              // In full, since it may be in a worktree the reader is not in.
              .map((file) => path.join(root, file))
          : []),
      );
    }
    if (shouldReport) {
      found.spelling.push(...newMisspellings(ledgerId(data), misspelled));
      const checked = await timed(times, "turn-end", () =>
        runTurnEnd(root, relativePaths),
      );
      found.turnEnd += regenerated.toFix + checked.toFix;
      found.notRun.push(...checked.notRun);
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
  // A blocked agent reads the notes in the reason.
  if (!reason || data.hook_event_name === "SubagentStop") {
    recordNotes(data.session_id, found);
  }
  if (!reason) {
    // systemMessage ends the turn and shows the person the note.
    const note = describeNotes(found, { toAgent: false });
    return note ? JSON.stringify({ systemMessage: note }) : "{}";
  }
  return JSON.stringify({
    decision: "block",
    reason:
      data.hook_event_name === "SubagentStop"
        ? `${reason}\n\n${REPEAT_REPORT}`
        : reason,
  });
}

// Formats and records what the event edited, and returns what to tell the agent.
async function handleEdit({ cwd, data, eventName }) {
  if (
    eventName === "afterFileEdit" &&
    typeof data.file_path === "string" &&
    data.file_path.length > 0
  ) {
    ownCheckouts = await listOwnCheckouts();
    const filePath = path.resolve(data.file_path);
    await formatEditedFile({ filePath });
    recordSessionEdit(ledgerId(data), filePath);
    return "";
  }

  if (eventName === "PreToolUse" && data.tool_name === "Bash") {
    snapshotBeforeShell({ cwd, data });
    return "";
  }

  if (eventName !== "PostToolUse") {
    return "";
  }

  if (data.tool_name === "Bash") {
    return describePackageRules(data, await recordShellEdits({ data }));
  }

  if (data.tool_name === "apply_patch") {
    ownCheckouts = await listOwnCheckouts();
    const filePaths = getCodexEditedPaths(data).map((filePath) =>
      path.resolve(cwd, filePath),
    );
    await Promise.all(
      filePaths.map((filePath) => formatEditedFile({ filePath })),
    );
    for (const filePath of filePaths) {
      recordSessionEdit(ledgerId(data), filePath);
    }
    return "";
  }

  if (
    (data.tool_name === "Edit" || data.tool_name === "Write") &&
    typeof data.tool_input?.file_path === "string" &&
    data.tool_input.file_path.length > 0
  ) {
    ownCheckouts = await listOwnCheckouts();
    const filePath = path.resolve(data.tool_input.file_path);
    await formatEditedFile({ filePath });
    recordSessionEdit(ledgerId(data), filePath);
    return describePackageRules(data, [filePath]);
  }
  return "";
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
  const eventName = normalizeEventName(data.hook_event_name);

  if (eventName === "Stop" || eventName === "SubagentStop") {
    const [repoRoot, checkouts] = await Promise.all([
      getRepoRoot(cwd),
      listOwnCheckouts(),
    ]);
    ownCheckouts = checkouts;
    result = await handleStop({ data, repoRoot });
  } else {
    const context = await handleEdit({ cwd, data, eventName });
    if (context) {
      result = hookContext(data, context);
    } else if (
      eventName === "UserPromptSubmit" ||
      (eventName === "PreToolUse" && data.tool_name === "Bash")
    ) {
      result = takeNotes(data);
    }
  }
} catch (error) {
  console.error("[format-hook]", error?.message ?? error);
}

process.stdout.write(result);
// eslint-disable-next-line n/no-process-exit, unicorn/no-process-exit
process.exit(0);
