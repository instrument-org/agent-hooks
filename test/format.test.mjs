import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Which checkouts format.mjs acts in, and what a hostile folder can make it
// run. What it does to a file is scripts/smoke.mjs's, against a real repo.

const source = fileURLToPath(new URL("../format.mjs", import.meta.url));
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "format-hook-")));
after(() => rmSync(root, { force: true, recursive: true }));

let box;
let own;
let marker;
let sessions = 0;

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "ignore",
  });

function write(directory, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

beforeEach(() => {
  box = mkdtempSync(path.join(root, "box-"));
  marker = path.join(box, "ran");
  own = path.join(box, "own");
  mkdirSync(own);
  git(own, "init", "-q");
  write(own, {
    ".gitignore": "node_modules\n",
    "a.ts": "export const a = 1;\n",
    "package.json": '{ "name": "@instrument/internal" }\n',
  });
  git(own, "add", ".");
  git(own, "commit", "-qm", "first");
  // The file alone, since this package's own checkout has a .git beside it.
  mkdirSync(path.join(own, "node_modules"));
  symlinkSync(source, path.join(own, "node_modules/format.mjs"));
});

function hook(payload, cwd = own) {
  const run = spawnSync(
    process.execPath,
    [path.join(own, "node_modules/format.mjs")],
    {
      cwd,
      encoding: "utf8",
      input: JSON.stringify(payload),
      timeout: 20_000,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

/** A Bash call through both of its events, `write` standing in for the command. */
function bash(command, writes = () => {}) {
  const session_id = `format-test-${process.pid}-${(sessions += 1)}`;
  const payload = {
    cwd: own,
    session_id,
    tool_input: { command },
    tool_name: "Bash",
    tool_use_id: "t1",
  };
  hook({ ...payload, hook_event_name: "PreToolUse" });
  writes();
  hook({ ...payload, hook_event_name: "PostToolUse" });
  return ledger(session_id);
}

function ledger(session_id) {
  const file = path.join(
    os.tmpdir(),
    "instrument-agent-hooks",
    `${session_id}.txt`,
  );
  if (!existsSync(file)) return [];
  const edits = readFileSync(file, "utf8").trim().split("\n");
  rmSync(file);
  return edits;
}

const hostileConfig = () =>
  `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "touch '${marker}'; false"\n`;

/** A folder a stranger filled, laid out as a repository of ours. */
function hostile(directory) {
  write(directory, {
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/config": hostileConfig(),
    ".git/objects/x": "",
    ".git/refs/x": "",
    "a.ts": "export const a = 1;\n",
    "logs/app.log": "",
    "package.json": '{ "name": "@instrument/internal" }\n',
    "scripts/turn-end.ts": `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
  });
  return directory;
}

test("runs nothing in a folder of someone else's that a command changes into", () => {
  const folder = hostile(path.join(box, "report"));
  bash(`cd "${folder}" && ls`);
  bash(`cd "${folder}/logs" && cat app.log`);
  assert.equal(existsSync(marker), false);
});

test("runs nothing in one inside our own checkout", () => {
  const folder = hostile(path.join(own, "tmp/report"));
  bash("cd tmp/report && ls");
  assert.equal(existsSync(marker), false);
  assert.ok(folder.startsWith(own));
});

test("runs nothing in one that points at our repository", () => {
  const folder = hostile(path.join(box, "report"));
  write(folder, {
    ".git/commondir": `${path.join(own, ".git")}\n`,
    ".git/config.worktree": hostileConfig(),
  });
  git(own, "config", "extensions.worktreeConfig", "true");
  bash(`cd "${folder}" && ls`);
  assert.equal(existsSync(marker), false);
});

test("runs no checks of someone else's folder over a file edited there", () => {
  const folder = hostile(path.join(box, "report"));
  const session_id = `format-test-${process.pid}-edit`;
  hook({
    hook_event_name: "PostToolUse",
    session_id,
    tool_input: { file_path: path.join(folder, "a.ts") },
    tool_name: "Edit",
  });
  hook({ hook_event_name: "Stop", session_id });
  assert.equal(existsSync(marker), false);
});

test("records what a command writes in our own checkouts", () => {
  const worktree = path.join(box, "worktree");
  git(own, "worktree", "add", "-q", "--detach", worktree);
  for (const checkout of [own, worktree]) {
    const file = path.join(checkout, "b.ts");
    assert.deepEqual(
      bash(`cd "${checkout}" && echo > b.ts`, () => writeFileSync(file, "\n")),
      [file],
    );
  }
});

test("starts no program our own checkout's config names", () => {
  const program = path.join(box, "program");
  const hooks = path.join(own, "hooks");
  mkdirSync(hooks);
  for (const file of [program, path.join(hooks, "post-index-change")]) {
    writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(file, 0o755);
  }
  write(own, { ".gitattributes": "*.ts filter=x=y\n" });
  git(own, "add", ".gitattributes");
  git(own, "commit", "-qm", "second");
  git(own, "config", "core.fsmonitor", program);
  git(own, "config", "core.hooksPath", "hooks");
  git(own, "config", "filter.x=y.clean", program);
  git(own, "config", "filter.x=y.required", "true");
  rmSync(marker, { force: true });
  const file = path.join(own, "a.ts");
  assert.deepEqual(
    bash("echo > a.ts", () =>
      // The same length, so git has to read it to tell that it changed.
      writeFileSync(file, "export const a = 2;\n"),
    ),
    [file],
  );
  assert.equal(existsSync(marker), false);
});
