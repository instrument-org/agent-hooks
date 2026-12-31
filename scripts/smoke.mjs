#!/usr/bin/env node
// Drives format.mjs with synthetic hook payloads against a real consuming repo
// and asserts the behaviours that are easy to break and invisible until they
// bite: what gets formatted when, what is deliberately left alone, and whether
// the Stop report still blocks.
//
//   node scripts/smoke.mjs <path-to-consuming-repo> [--hook <format.mjs>]
//
// Fixtures live in a temp directory inside the target repo and are removed on
// exit, including on failure. Nothing outside that directory is touched but
// git's list of worktrees, which has two of the fixtures while this runs, and
// its objects, which keep two commits that no branch has. That matters because a consuming repo usually has real work in progress.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FIXTURE_DIR = ".agent-hooks-smoke";
const HOOK_TIMEOUT_MS = 120_000;
// Signing can ask the person to approve the key.
const COMMIT_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
];

// The spread is unicorn/no-useless-spread, an oxlint autofix that formatting
// alone never applies.
const UNFORMATTED_TS = "export const v = [...[1,2]]\n";
const RAW_MARKDOWN = "# Title\n\n\n\nSome   text   \n";
// `trun` is a real name (an MP4 box) that typos has a single correction for.
const MISSPELLED_MARKDOWN = "We recieve the `trun` box.\n";

function parseArguments(argv) {
  const positional = [];
  let hook;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--hook") {
      hook = argv[index + 1];
      index += 1;
    } else {
      positional.push(argv[index]);
    }
  }
  return {
    hook: hook
      ? path.resolve(hook)
      : path.resolve(import.meta.dirname, "../format.mjs"),
    repoRoot: positional[0] ? path.resolve(positional[0]) : undefined,
  };
}

// The hook reads stdin to completion before doing anything, so the payload must
// be written AND the stream closed. Node's async execFile has no `input`
// option: passing one is silently ignored, the hook then waits forever, and the
// run hangs with no output. Drive stdin explicitly and time out loudly.
function runHook({ cwd, env, hook, payload }) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [hook], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `hook timed out after ${HOOK_TIMEOUT_MS}ms (stdin left open?)\n${stderr}`,
        ),
      );
    }, HOOK_TIMEOUT_MS);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stdout);
    });

    child.stdin.write(
      typeof payload === "string" ? payload : JSON.stringify(payload),
    );
    child.stdin.end();
  });
}

function ledgerFile(sessionId) {
  return path.join(os.tmpdir(), "instrument-agent-hooks", `${sessionId}.txt`);
}

function seedLedger(sessionId, absolutePaths) {
  const file = ledgerFile(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${absolutePaths.join("\n")}\n`);
}

function clearLedger(sessionId) {
  for (const extension of ["txt", "notes", "told"]) {
    const file = ledgerFile(sessionId).replace(/txt$/, extension);
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.pending`, { force: true });
  }
}

const results = [];

function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok && detail) {
    console.log(`        ${detail}`);
  }
}

async function main() {
  const { hook: hookSource, repoRoot } = parseArguments(process.argv.slice(2));

  if (!repoRoot) {
    console.error("usage: node scripts/smoke.mjs <path-to-consuming-repo>");
    process.exit(2);
  }
  if (!fs.existsSync(path.join(repoRoot, "node_modules/.bin/oxfmt"))) {
    console.error(
      `${repoRoot} has no node_modules/.bin/oxfmt -- run pnpm install there first`,
    );
    process.exit(2);
  }

  const fixtureRoot = path.join(repoRoot, FIXTURE_DIR);
  const sessions = new Set();
  const session = (name) => {
    const id = `smoke-${name}-${process.pid}`;
    sessions.add(id);
    return id;
  };
  const fixture = (name, contents) => {
    const file = path.join(fixtureRoot, name);
    fs.writeFileSync(file, contents);
    return file;
  };
  const read = (file) => fs.readFileSync(file, "utf8");

  fs.rmSync(fixtureRoot, { force: true, recursive: true });
  fs.mkdirSync(fixtureRoot, { recursive: true });
  // The hook acts only in the checkouts of the repository it is started from.
  const hook = path.join(fixtureRoot, "format.mjs");
  fs.symlinkSync(hookSource, hook);
  const worktrees = [];
  const addWorktree = (name) => {
    const directory = path.join(fixtureRoot, name);
    execFileSync(
      "git",
      ["worktree", "add", "--quiet", "--detach", "--no-checkout", directory],
      { cwd: repoRoot },
    );
    worktrees.push(directory);
    return directory;
  };

  try {
    console.log(`hook: ${hookSource}`);
    console.log(`repo: ${repoRoot}\n`);

    console.log("PostToolUse");
    const editSession = session("edit");
    const codeFile = fixture("code.ts", UNFORMATTED_TS);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "PostToolUse",
        session_id: editSession,
        tool_input: { file_path: codeFile },
        tool_name: "Edit",
      },
    });
    check(
      "code is oxfmt-formatted on edit",
      read(codeFile).includes("[...[1, 2]]"),
      `got: ${read(codeFile).trim()}`,
    );
    check(
      "lint fixes are NOT applied on edit (deferred to Stop)",
      read(codeFile).includes("..."),
      `got: ${read(codeFile).trim()}`,
    );

    const docFile = fixture("doc.md", RAW_MARKDOWN);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "PostToolUse",
        session_id: editSession,
        tool_input: { file_path: docFile },
        tool_name: "Edit",
      },
    });
    check(
      "prose is left alone on edit",
      read(docFile) === RAW_MARKDOWN,
      "markdown was reformatted mid-turn",
    );

    console.log("\nStop");
    seedLedger(editSession, [codeFile, docFile]);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: editSession,
        stop_hook_active: false,
      },
    });
    check(
      "lint fixes applied at Stop",
      read(codeFile).includes("v = [1, 2]"),
      `got: ${read(codeFile).trim()}`,
    );
    check(
      "prose formatted at Stop",
      read(docFile) !== RAW_MARKDOWN,
      "markdown never got formatted",
    );

    console.log("\nSpelling");
    const spellSession = session("spell");
    const proseFile = fixture("prose.md", MISSPELLED_MARKDOWN);
    seedLedger(spellSession, [proseFile]);
    const spelled = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: spellSession,
        stop_hook_active: false,
      },
    });
    check(
      "Stop leaves possible misspellings as they are",
      read(proseFile) === MISSPELLED_MARKDOWN,
      `got: ${read(proseFile).trim()}`,
    );
    check("they do not block Stop", spelled.trim() === "{}", `got: ${spelled}`);
    const nextPrompt = (session_id) =>
      runHook({
        cwd: repoRoot,
        hook,
        payload: { hook_event_name: "UserPromptSubmit", session_id },
      });
    const listed = await nextPrompt(spellSession);
    check(
      "the next prompt lists them",
      listed.includes("prose.md:1:4: ") &&
        listed.includes("`recieve`") &&
        listed.includes("`trun`"),
      `got: ${listed}`,
    );
    seedLedger(spellSession, [proseFile]);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: spellSession,
        stop_hook_active: false,
      },
    });
    const listedAgain = await nextPrompt(spellSession);
    check(
      "a word left as it is is listed once",
      listedAgain.trim() === "{}",
      `got: ${listedAgain}`,
    );

    // Asserted against the source rather than by behavior, which is a weaker
    // test than the rest of this file and deliberately so. typos honors
    // extend-exclude for an explicitly-passed path only under --force-exclude,
    // and only for the slash-anchored patterns; a bare filename is honored
    // either way. Every slash-anchored exclude in a consuming repo names a real
    // tracked file, so a behavioral version of this check would have to hand
    // the hook one of them, and Stop would format it. The flag's effect is verified by hand against those paths; what
    // is worth guarding here is that nobody quietly drops it.
    check(
      "the spelling pass passes --force-exclude",
      fs.readFileSync(hook, "utf8").includes('"--force-exclude"'),
      "typos would list the misspellings a file is about",
    );

    // The guarantee that matters most: a turn must never rewrite files it did
    // not edit, because a parallel agent may be mid-edit in the same checkout.
    console.log("\nScoping");
    const scopeSession = session("scope");
    const mine = fixture("mine.ts", UNFORMATTED_TS);
    const theirs = fixture("theirs.ts", UNFORMATTED_TS);
    seedLedger(scopeSession, [mine]);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: scopeSession,
        stop_hook_active: false,
      },
    });
    check("files in the ledger are formatted", read(mine) !== UNFORMATTED_TS);
    check(
      "files NOT in the ledger are untouched",
      read(theirs) === UNFORMATTED_TS,
      "a parallel agent's dirty file was rewritten",
    );

    const rotated = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: scopeSession,
        stop_hook_active: false,
      },
    });
    check(
      "a second Stop with no new edits is a no-op",
      rotated.trim() === "{}" && read(theirs) === UNFORMATTED_TS,
      `got: ${rotated.trim()}`,
    );

    // A worktree nested in the checkout (`.claude/worktrees/<name>`) is a
    // checkout of its own, with a root config that may set options only a root
    // config may. A session that edited it and then left it ends its turn in
    // the outer checkout, which must not lint the worktree's files as its own.
    console.log("\nNested worktree");
    const worktreeSession = session("worktree");
    const worktreeRoot = addWorktree("worktree");
    fs.copyFileSync(
      path.join(repoRoot, "package.json"),
      path.join(worktreeRoot, "package.json"),
    );
    fs.writeFileSync(
      path.join(worktreeRoot, ".oxlintrc.json"),
      `${JSON.stringify({
        categories: { correctness: "error" },
        options: { typeAware: true },
      })}\n`,
    );
    fs.symlinkSync(
      path.join(repoRoot, "node_modules"),
      path.join(worktreeRoot, "node_modules"),
    );
    const worktreeFile = path.join(worktreeRoot, "code.ts");
    fs.writeFileSync(worktreeFile, UNFORMATTED_TS);
    seedLedger(worktreeSession, [worktreeFile]);
    const fromOutside = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: worktreeSession,
        stop_hook_active: false,
      },
    });
    // knip may still answer: the fixture checkout has no knip config, so to it
    // every file and dependency is unused. Only oxlint's answer is in question.
    check(
      "a worktree's edits are linted from the worktree, not the outer checkout",
      !fromOutside.includes("oxlint reported") &&
        read(worktreeFile).includes("v = [1, 2]"),
      `got: ${fromOutside.trim().slice(0, 300)} / ${read(worktreeFile).trim()}`,
    );

    console.log("\nReport");
    const blockSession = session("block");
    // A duplicate key is in oxlint's correctness category and has no fixer, so
    // --fix leaves it behind. Avoid a type-aware rule here: the fixture sits
    // outside every tsconfig project, so type information may not reach it,
    // which reads as "blocking is broken" when it is the fixture at fault.
    const badFile = fixture("bad.ts", "export const o = { a: 1, a: 2 };\n");
    seedLedger(blockSession, [badFile]);
    const blocked = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: blockSession,
        stop_hook_active: false,
      },
    });
    let blockJson = {};
    try {
      blockJson = JSON.parse(blocked || "{}");
    } catch {
      // Left empty; the check below prints the raw output.
    }
    check(
      "unfixable lint blocks Stop",
      blockJson.decision === "block" &&
        typeof blockJson.reason === "string" &&
        !blockJson.reason.includes("full report again"),
      `got: ${blocked.trim().slice(0, 300)}`,
    );

    seedLedger(blockSession, [badFile]);
    const noLoop = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: blockSession,
        stop_hook_active: true,
      },
    });
    check(
      "stop_hook_active suppresses the block (no loop)",
      noLoop.trim() === "{}",
      `got: ${noLoop.trim().slice(0, 200)}`,
    );

    // A gitignored file is the turn's own scratch, so the same unfixable lint
    // in one is left out of the report rather than handed back as work.
    const ignoredSession = session("ignored");
    fs.writeFileSync(path.join(fixtureRoot, ".gitignore"), "scratch/\n");
    fs.mkdirSync(path.join(fixtureRoot, "scratch"));
    const ignoredFile = fixture(
      "scratch/bad.ts",
      "export const o = { a: 1, a: 2 };\n",
    );
    seedLedger(ignoredSession, [ignoredFile]);
    const ignoredStop = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: ignoredSession,
        stop_hook_active: false,
      },
    });
    check(
      "unfixable lint in a gitignored file does not block Stop",
      ignoredStop.trim() === "{}",
      `got: ${ignoredStop.trim().slice(0, 300)}`,
    );

    // A subagent's payloads carry the parent's session_id and its own
    // agent_id. Its edits are checked when it stops, and the parent's turn
    // end, which often comes while the subagent is still writing, skips them.
    console.log("\nSubagents");
    const parentSession = session("parent");
    const agentId = "smoke-agent";
    sessions.add(`${parentSession}.${agentId}`);
    const subagentFile = fixture(
      "subagent-bad.ts",
      "export const o = { a: 1, a: 2 };\n",
    );
    await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        agent_id: agentId,
        hook_event_name: "PostToolUse",
        session_id: parentSession,
        tool_input: { file_path: subagentFile },
        tool_name: "Write",
      },
    });
    const parentStop = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: parentSession,
        stop_hook_active: false,
      },
    });
    check(
      "the parent's Stop skips a subagent's edits",
      parentStop.trim() === "{}",
      `got: ${parentStop.trim().slice(0, 300)}`,
    );
    const subagentStop = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        agent_id: agentId,
        hook_event_name: "SubagentStop",
        session_id: parentSession,
        stop_hook_active: false,
      },
    });
    check(
      "SubagentStop blocks on the subagent's own edits",
      subagentStop.includes('"block"') &&
        subagentStop.includes("subagent-bad.ts"),
      `got: ${subagentStop.trim().slice(0, 300)}`,
    );
    check(
      "SubagentStop asks for the report again",
      JSON.parse(subagentStop).reason?.includes("full report again"),
      `got: ${subagentStop.trim().slice(-300)}`,
    );

    // The fixture directory is outside every knip entry, so any .ts file in it
    // is an unused file to knip: a finding in the ledger, and one beside it.
    console.log("\nUnused");
    const unusedSession = session("unused");
    const myOrphan = fixture("my-orphan.ts", "export const mine = 1;\n");
    fixture("their-orphan.ts", "export const theirs = 1;\n");
    seedLedger(unusedSession, [myOrphan]);
    const unused = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: unusedSession,
        stop_hook_active: false,
      },
    });
    check(
      "knip findings in an edited file block Stop",
      unused.includes("knip") && unused.includes("my-orphan.ts"),
      `got: ${unused.trim().slice(0, 300)}`,
    );
    check(
      "knip findings in a file the turn did not edit are not reported",
      !unused.includes("their-orphan.ts"),
      `got: ${unused.trim().slice(0, 300)}`,
    );

    const proseSession = session("unused-prose");
    seedLedger(proseSession, [fixture("notes.md", "# Notes\n")]);
    const proseOnly = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: proseSession,
        stop_hook_active: false,
      },
    });
    check(
      "a prose-only turn skips knip",
      proseOnly.trim() === "{}",
      `got: ${proseOnly.trim().slice(0, 300)}`,
    );

    // A package of its own, so the edit has a manifest with a vitest config
    // beside it. Its vitest forwards to the repo's, since installing one into
    // the fixture would take longer than the rest of the suite.
    console.log("\nRelated tests");
    const testPackage = path.join(fixtureRoot, "tested");
    fs.mkdirSync(path.join(testPackage, "node_modules/.bin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(testPackage, "package.json"),
      '{ "name": "smoke-tested", "type": "module" }\n',
    );
    fs.writeFileSync(
      path.join(testPackage, "vitest.config.mjs"),
      "export default {};\n",
    );
    const vitestShim = path.join(testPackage, "node_modules/.bin/vitest");
    fs.writeFileSync(
      vitestShim,
      `#!/bin/sh\nexec "${path.join(repoRoot, "node_modules/.bin/vitest")}" "$@"\n`,
    );
    fs.chmodSync(vitestShim, 0o755);
    const tested = (name, contents) => {
      const file = path.join(testPackage, name);
      fs.writeFileSync(file, contents);
      return file;
    };
    const vitestImport = `import { expect, it } from "${path.join(repoRoot, "node_modules/vitest/dist/index.js")}";\n`;
    const brokenSource = tested("broken.mjs", "export const answer = 41;\n");
    tested(
      "broken.test.mjs",
      `${vitestImport}import { answer } from "./broken.mjs";\nit("adds up", () => { expect(answer).toBe(42); });\n`,
    );
    const sound = tested("sound.mjs", "export const answer = 42;\n");
    tested(
      "sound.test.mjs",
      `${vitestImport}import { answer } from "./sound.mjs";\nit("holds", () => { expect(answer).toBe(42); });\n`,
    );

    // Fails whenever it runs, so it reports only if an unrelated test ran.
    tested(
      "unrelated.test.mjs",
      `${vitestImport}it("is never run", () => { expect(1).toBe(2); });\n`,
    );

    const failingSession = session("tests-failing");
    seedLedger(failingSession, [brokenSource]);
    const failing = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: failingSession,
        stop_hook_active: false,
      },
    });
    check(
      "a failing test that imports an edit blocks Stop",
      failing.includes("Tests that import") && failing.includes("adds up"),
      `got: ${failing.trim().slice(0, 300)}`,
    );
    check(
      "tests that do not import the edit are not run",
      !failing.includes("is never run"),
      `got: ${failing.trim().slice(0, 300)}`,
    );

    const passingSession = session("tests-passing");
    seedLedger(passingSession, [sound]);
    const passing = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: passingSession,
        stop_hook_active: false,
      },
    });
    check(
      "passing related tests leave nothing to report",
      !passing.includes("Tests that import"),
      `got: ${passing.trim().slice(0, 300)}`,
    );

    // An agent's probe in a gitignored folder imports the edited code too.
    fs.writeFileSync(path.join(testPackage, ".gitignore"), "probes/\n");
    fs.mkdirSync(path.join(testPackage, "probes"));
    tested(
      "probes/sound-probe.test.mjs",
      `${vitestImport}import { answer } from "../sound.mjs";\nit("probes a paid service", () => { expect(answer).toBe(0); });\n`,
    );
    const probedSession = session("tests-probed");
    seedLedger(probedSession, [sound]);
    const probed = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: probedSession,
        stop_hook_active: false,
      },
    });
    check(
      "a gitignored test that imports an edit is not run",
      !probed.includes("probes a paid service"),
      `got: ${probed.trim().slice(0, 300)}`,
    );

    // A run stopped at its deadline: one file done, one stopped partway. The
    // stopped test has failed once and is on its retry, so it is undecided.
    const stoppedStop = async (name, source) => {
      const stoppedSession = session(name);
      seedLedger(stoppedSession, [source]);
      return JSON.parse(
        await runHook({
          cwd: repoRoot,
          env: { RELATED_TESTS_DEADLINE_SECONDS: "8" },
          hook,
          payload: {
            hook_event_name: "Stop",
            session_id: stoppedSession,
            stop_hook_active: false,
          },
        }),
      );
    };
    const workerPidFile = path.join(testPackage, "worker.pid");
    const neverEnds = `it("is still running", { retry: 1, timeout: 600_000 }, async ({ task }) => {
  writeFileSync(${JSON.stringify(workerPidFile)}, String(process.pid));
  if (!task.result.retryCount) throw new Error("first attempt");
  await new Promise((resolve) => setTimeout(resolve, 500_000));
});\n`;
    const stoppedImport = `import { writeFileSync } from "node:fs";\n${vitestImport}`;
    const half = tested("half.mjs", "export const answer = 41;\n");
    tested(
      "half-done.test.mjs",
      `${vitestImport}import { answer } from "./half.mjs";\nit("finished in time", () => { expect(answer).toBe(42); });\n`,
    );
    tested(
      "half-stopped.test.mjs",
      `${stoppedImport}import { answer } from "./half.mjs";\nit("failed before the stop", () => { expect(answer).toBe(42); });\n${neverEnds}`,
    );
    const stopped = await stoppedStop("tests-stopped", half);
    const stoppedReason = stopped.reason ?? "";
    check(
      "failures finished before the deadline block Stop",
      stopped.decision === "block" &&
        stoppedReason.includes("half-done.test.mjs > finished in time") &&
        stoppedReason.includes(
          "half-stopped.test.mjs > failed before the stop",
        ),
      `got: ${JSON.stringify(stopped).slice(0, 600)}`,
    );
    check(
      "a report from a stopped run says it was stopped",
      stoppedReason.includes("stopped at the 8s deadline"),
      `got: ${JSON.stringify(stopped).slice(0, 600)}`,
    );
    check(
      "a test the deadline interrupted is not reported as failing",
      stopped.decision === "block" &&
        !stoppedReason.includes("is still running"),
      `got: ${JSON.stringify(stopped).slice(0, 600)}`,
    );

    // More test files than the limit import the edit: only the one named after
    // it runs, though the other would fail too.
    const wide = tested("wide.mjs", "export const answer = 41;\n");
    for (const name of ["wide", "wide-order", "unrelated-name"]) {
      tested(
        `${name}.test.mjs`,
        `${vitestImport}import { answer } from "./wide.mjs";\nit("${name} holds", () => { expect(answer).toBe(42); });\n`,
      );
    }
    const wideSession = session("tests-wide");
    seedLedger(wideSession, [wide]);
    const narrowed = JSON.parse(
      await runHook({
        cwd: repoRoot,
        env: { RELATED_TESTS_MAX_FILES: "2" },
        hook,
        payload: {
          hook_event_name: "Stop",
          session_id: wideSession,
          stop_hook_active: false,
        },
      }),
    );
    check(
      "past the file limit only the tests named after an edit run, and the report says so",
      narrowed.decision === "block" &&
        narrowed.reason.includes("wide holds") &&
        narrowed.reason.includes("wide-order holds") &&
        !narrowed.reason.includes("unrelated-name holds") &&
        narrowed.reason.includes("3 test files import the edits") &&
        narrowed.reason.includes("only the 2 named after an edited file ran"),
      `got: ${JSON.stringify(narrowed).slice(0, 900)}`,
    );

    const base = tested("base.mjs", "export const answer = 41;\n");
    for (const name of ["first-user", "second-user"]) {
      tested(
        `${name}.test.mjs`,
        `${vitestImport}import { answer } from "./base.mjs";\nit("${name} holds", () => { expect(answer).toBe(42); });\n`,
      );
    }
    const baseSession = session("tests-base");
    seedLedger(baseSession, [base]);
    const noneNamed = JSON.parse(
      await runHook({
        cwd: repoRoot,
        env: { RELATED_TESTS_MAX_FILES: "1" },
        hook,
        payload: {
          hook_event_name: "Stop",
          session_id: baseSession,
          stop_hook_active: false,
        },
      }),
    );
    check(
      "past the file limit with no test named after an edit, the note says none ran",
      noneNamed.decision === undefined &&
        noneNamed.systemMessage?.includes("so none ran"),
      `got: ${JSON.stringify(noneNamed).slice(0, 600)}`,
    );

    fs.rmSync(workerPidFile, { force: true });
    const slow = tested("slow.mjs", "export const answer = 42;\n");
    tested(
      "slow.test.mjs",
      `${stoppedImport}import { answer } from "./slow.mjs";\nit("holds", () => { expect(answer).toBe(42); });\n${neverEnds}`,
    );
    const undecided = await stoppedStop("tests-undecided", slow);
    check(
      "a stopped run with no failure is noted without blocking",
      undecided.decision === undefined &&
        undecided.systemMessage?.includes("stopped at the 8s deadline"),
      `got: ${JSON.stringify(undecided).slice(0, 600)}`,
    );
    const promptPayload = {
      hook_event_name: "UserPromptSubmit",
      session_id: session("tests-undecided"),
    };
    const shellCall = {
      cwd: repoRoot,
      hook_event_name: "PreToolUse",
      tool_input: { command: "true" },
      tool_name: "Bash",
      tool_use_id: "toolu_smoke_note",
    };
    const contextOf = async (payload) =>
      JSON.parse(await runHook({ cwd: repoRoot, hook, payload }))
        .hookSpecificOutput;
    const noted = await contextOf(promptPayload);
    check(
      "the next prompt tells the agent its tests were stopped",
      noted?.hookEventName === "UserPromptSubmit" &&
        noted.additionalContext.includes(`${FIXTURE_DIR}/`),
      `got: ${JSON.stringify(noted)}`,
    );
    check(
      "the agent is told once",
      (await contextOf(promptPayload)) === undefined,
    );
    const toldInReason = await contextOf({
      ...promptPayload,
      session_id: session("tests-stopped"),
    });
    check(
      "an agent told in a block is not told again",
      toldInReason === undefined,
      `got: ${JSON.stringify(toldInReason)}`,
    );

    // A blocked subagent hears about it in the reason, which the
    // session that started it never sees.
    const starterSession = session("tests-stopped-starter");
    sessions.add(`${starterSession}.sub`);
    seedLedger(`${starterSession}.sub`, [half]);
    await runHook({
      cwd: repoRoot,
      env: { RELATED_TESTS_DEADLINE_SECONDS: "8" },
      hook,
      payload: {
        agent_id: "sub",
        hook_event_name: "SubagentStop",
        session_id: starterSession,
        stop_hook_active: false,
      },
    });
    const toSubagent = await contextOf({
      ...shellCall,
      agent_id: "other",
      session_id: starterSession,
    });
    const toStarter = await contextOf({
      ...shellCall,
      session_id: starterSession,
    });
    check(
      "a subagent's stopped tests reach the session that started it, at its next command",
      toSubagent === undefined && toStarter?.hookEventName === "PreToolUse",
      `subagent: ${JSON.stringify(toSubagent)}, starter: ${JSON.stringify(toStarter)}`,
    );

    // A test past its own time limit says the computer was busy more often
    // than that the edit broke it.
    const lateTest = `it("ran late", { timeout: 50 }, () => new Promise((resolve) => setTimeout(resolve, 5_000)));\n`;
    const late = tested("late.mjs", "export const answer = 41;\n");
    tested(
      "late.test.mjs",
      `${vitestImport}import { answer } from "./late.mjs";\nit("holds", () => { expect(answer).toBe(41); });\n${lateTest}`,
    );
    const lateOnly = await stoppedStop("tests-late", late);
    check(
      "a test past its own time limit is noted without blocking",
      lateOnly.decision === undefined &&
        lateOnly.systemMessage?.includes("late.test.mjs > ran late"),
      `got: ${JSON.stringify(lateOnly).slice(0, 600)}`,
    );
    const lateNote = await contextOf({
      ...promptPayload,
      session_id: session("tests-late"),
    });
    check(
      "the next prompt names the test that ran past its time limit",
      lateNote?.additionalContext.includes("late.test.mjs > ran late"),
      `got: ${JSON.stringify(lateNote)}`,
    );
    const mixed = tested("mixed.mjs", "export const answer = 41;\n");
    tested(
      "mixed.test.mjs",
      `${vitestImport}import { answer } from "./mixed.mjs";\nit("is wrong", () => { expect(answer).toBe(42); });\n${lateTest}`,
    );
    const mixedStop = await stoppedStop("tests-mixed", mixed);
    check(
      "a failure beside a late test still blocks, with the late one apart",
      mixedStop.decision === "block" &&
        mixedStop.reason.includes("mixed.test.mjs > is wrong\n") &&
        mixedStop.reason.includes("their own time limit") &&
        !mixedStop.reason.includes("ran late\n"),
      `got: ${JSON.stringify(mixedStop).slice(0, 900)}`,
    );

    // Fails the first time it runs and passes the next, as a test does that a
    // busy computer starved.
    const ranOnce = path.join(testPackage, "ran-once");
    const flaky = tested("flaky.mjs", "export const answer = 42;\n");
    tested(
      "flaky.test.mjs",
      `import { existsSync, writeFileSync } from "node:fs";\n${vitestImport}import { answer } from "./flaky.mjs";
it("needs a quiet computer", () => {
  const ran = existsSync(${JSON.stringify(ranOnce)});
  writeFileSync(${JSON.stringify(ranOnce)}, "");
  expect(ran && answer).toBe(42);
});\n`,
    );
    const flakySession = session("tests-flaky");
    seedLedger(flakySession, [flaky]);
    const flakyStop = JSON.parse(
      await runHook({
        cwd: repoRoot,
        hook,
        payload: {
          hook_event_name: "Stop",
          session_id: flakySession,
          stop_hook_active: false,
        },
      }),
    );
    check(
      "a test that fails and then passes alone is noted without blocking",
      flakyStop.decision === undefined &&
        flakyStop.systemMessage?.includes("passed when run alone") &&
        flakyStop.systemMessage.includes(
          "flaky.test.mjs > needs a quiet computer",
        ),
      `got: ${JSON.stringify(flakyStop).slice(0, 600)}`,
    );
    const lateThenWrong = tested("late-wrong.mjs", "export const answer = 41;\n");
    tested(
      "late-wrong.test.mjs",
      `${vitestImport}import { onTestFinished } from "${path.join(repoRoot, "node_modules/vitest/dist/index.js")}";
import { answer } from "./late-wrong.mjs";
it("ran late and then failed", { timeout: 50 }, async () => {
  onTestFinished(() => expect(answer).toBe(42));
  await new Promise((resolve) => setTimeout(resolve, 5_000));
});\n`,
    );
    const lateThenWrongStop = await stoppedStop("tests-late-wrong", lateThenWrong);
    check(
      "a test that ran late and failed on its way out is late, not failing",
      lateThenWrongStop.decision === undefined &&
        lateThenWrongStop.systemMessage?.includes("ran late and then failed"),
      `got: ${JSON.stringify(lateThenWrongStop).slice(0, 600)}`,
    );

    const workerPid = Number(read(workerPidFile));
    let workerAlive = true;
    for (let tries = 0; workerAlive && tries < 40; tries += 1) {
      try {
        process.kill(workerPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        workerAlive = false;
      }
    }
    check(
      "a stopped run leaves no test worker behind",
      !workerAlive,
      `pid ${workerPid} is still running`,
    );

    // The person interrupts a Stop partway through its tests, then edits
    // another file: the next Stop checks both.
    const interruptedSession = session("interrupted");
    seedLedger(interruptedSession, [slow]);
    fs.rmSync(workerPidFile, { force: true });
    const interrupted = spawn("node", [hook], {
      cwd: repoRoot,
      env: { ...process.env, RELATED_TESTS_DEADLINE_SECONDS: "8" },
      stdio: ["pipe", "ignore", "ignore"],
    });
    interrupted.stdin.end(
      JSON.stringify({
        hook_event_name: "Stop",
        session_id: interruptedSession,
        stop_hook_active: false,
      }),
    );
    const interruptedGone = new Promise((resolve) =>
      interrupted.once("close", resolve),
    );
    for (let tries = 0; !fs.existsSync(workerPidFile) && tries < 400; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const interruptedPid = Number(read(workerPidFile));
    interrupted.kill("SIGKILL");
    await interruptedGone;
    try {
      process.kill(interruptedPid, "SIGKILL");
    } catch {
      // Gone with the hook.
    }
    fs.writeFileSync(slow, "export const answer = 41;\n");
    fs.rmSync(path.join(testPackage, "slow.test.mjs"));
    tested(
      "slow.test.mjs",
      `${vitestImport}import { answer } from "./slow.mjs";\nit("was interrupted", () => { expect(answer).toBe(42); });\n`,
    );
    const resumed = await stoppedStop("interrupted", brokenSource);
    check(
      "a Stop after an interrupted one checks both turns' edits",
      resumed.decision === "block" &&
        resumed.reason.includes("was interrupted") &&
        resumed.reason.includes("adds up"),
      `got: ${JSON.stringify(resumed).slice(0, 900)}`,
    );
    const afterwards = await stoppedStop("interrupted", sound);
    check(
      "a finished Stop forgets its edits",
      afterwards.decision === undefined,
      `got: ${JSON.stringify(afterwards).slice(0, 600)}`,
    );

    console.log("\nShell edits");
    const shellSession = session("shell");
    const untouched = fixture("untouched.ts", UNFORMATTED_TS);
    const shellPayload = (event) => ({
      cwd: repoRoot,
      hook_event_name: event,
      session_id: shellSession,
      tool_input: { command: `cat > ${FIXTURE_DIR}/shell.ts` },
      tool_name: "Bash",
      tool_use_id: "toolu_smoke",
    });
    await runHook({ cwd: repoRoot, hook, payload: shellPayload("PreToolUse") });
    // What a heredoc or sed -i does: a write no Edit or Write event names.
    const shellFile = fixture("shell.ts", UNFORMATTED_TS);
    await runHook({ cwd: repoRoot, hook, payload: shellPayload("PostToolUse") });
    check(
      "a file a shell command wrote is formatted",
      read(shellFile).includes("[...[1, 2]]"),
      `got: ${read(shellFile).trim()}`,
    );
    const shellLedger = fs.existsSync(ledgerFile(shellSession))
      ? read(ledgerFile(shellSession))
      : "";
    check(
      "a file a shell command wrote joins the ledger",
      shellLedger.includes(shellFile),
      `ledger: ${shellLedger.trim()}`,
    );
    check(
      "a dirty file the command left alone does not",
      !shellLedger.includes(untouched) && read(untouched) === UNFORMATTED_TS,
      `ledger: ${shellLedger.trim()}`,
    );

    await runHook({ cwd: repoRoot, hook, payload: shellPayload("PreToolUse") });
    // Another agent saving a file while this command runs.
    const neighbor = fixture("neighbor.ts", UNFORMATTED_TS);
    await runHook({ cwd: repoRoot, hook, payload: shellPayload("PostToolUse") });
    const neighborLedger = fs.existsSync(ledgerFile(shellSession))
      ? read(ledgerFile(shellSession))
      : "";
    check(
      "a file the command does not name stays out, though it changed meanwhile",
      !neighborLedger.includes(neighbor) && read(neighbor) === UNFORMATTED_TS,
      `ledger: ${neighborLedger.trim()}`,
    );

    // Another agent saving a file of the same name in another folder while
    // this command writes its own.
    fs.mkdirSync(path.join(fixtureRoot, "routes"));
    fs.mkdirSync(path.join(fixtureRoot, "permissions"));
    const namesakePayload = (event) => ({
      ...shellPayload(event),
      tool_input: { command: `cat > ${FIXTURE_DIR}/routes/location.ts` },
      tool_use_id: "toolu_smoke_namesake",
    });
    await runHook({
      cwd: repoRoot,
      hook,
      payload: namesakePayload("PreToolUse"),
    });
    const ownLocation = fixture("routes/location.ts", UNFORMATTED_TS);
    const namesake = fixture("permissions/location.ts", UNFORMATTED_TS);
    await runHook({
      cwd: repoRoot,
      hook,
      payload: namesakePayload("PostToolUse"),
    });
    const namesakeLedger = fs.existsSync(ledgerFile(shellSession))
      ? read(ledgerFile(shellSession))
      : "";
    check(
      "a file of the same name in another folder stays out",
      namesakeLedger.includes(ownLocation) &&
        !namesakeLedger.includes(namesake),
      `ledger: ${namesakeLedger.trim()}`,
    );

    // A session in one checkout writing in another it cds into, the way an
    // agent edits its worktree from the primary checkout.
    const otherCheckout = addWorktree("other");
    for (const name of ["package.json", "node_modules"]) {
      fs.symlinkSync(path.join(repoRoot, name), path.join(otherCheckout, name));
    }
    process.env.AGENT_HOOKS_SMOKE_OTHER = otherCheckout;
    const otherSession = session("shell-other-checkout");
    const otherPayload = (event) => ({
      cwd: repoRoot,
      hook_event_name: event,
      session_id: otherSession,
      tool_input: {
        command: 'cd "$AGENT_HOOKS_SMOKE_OTHER" && cat > elsewhere.ts',
      },
      tool_name: "Bash",
      tool_use_id: "toolu_smoke_other",
    });
    await runHook({ cwd: repoRoot, hook, payload: otherPayload("PreToolUse") });
    const elsewhere = fixture("other/elsewhere.ts", UNFORMATTED_TS);
    await runHook({ cwd: repoRoot, hook, payload: otherPayload("PostToolUse") });
    const otherLedger = fs.existsSync(ledgerFile(otherSession))
      ? read(ledgerFile(otherSession))
      : "";
    check(
      "a file written in a checkout the command cds into joins the ledger",
      otherLedger.includes(elsewhere),
      `ledger: ${otherLedger.trim()}`,
    );

    // The rest run in that checkout. Its commits are on no branch.
    const git = (...args) =>
      execFileSync("git", [...COMMIT_CONFIG, ...args], {
        cwd: otherCheckout,
        encoding: "utf8",
      });
    const other = (name, contents) => {
      const file = path.join(otherCheckout, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
      return file;
    };
    /** A command through both of its events; returns what the hook tells the
     * agent after it, and leaves what it recorded in the session's ledger. */
    const shell = async (sessionId, command, run, payload = {}) => {
      const call = {
        cwd: otherCheckout,
        session_id: sessionId,
        tool_input: { command },
        tool_name: "Bash",
        tool_use_id: "toolu_smoke_shell",
        ...payload,
      };
      const event = (hook_event_name, cwd = call.cwd) =>
        runHook({
          cwd: repoRoot,
          hook,
          payload: { ...call, cwd, hook_event_name },
        });
      await event("PreToolUse");
      run();
      return event("PostToolUse", payload.endedIn);
    };
    const recorded = (sessionId) =>
      fs.existsSync(ledgerFile(sessionId)) ? read(ledgerFile(sessionId)) : "";

    const commitSession = session("shell-commit");
    let committed;
    await shell(
      commitSession,
      "cat > written.md <<'EOF' && git add written.md && git commit -qm m",
      () => {
        committed = other("written.md", RAW_MARKDOWN);
        git("add", "written.md");
        git("commit", "-qm", "smoke");
      },
    );
    check(
      "a file written and committed in one command joins the ledger",
      recorded(commitSession).includes(committed),
      `ledger: ${recorded(commitSession)}`,
    );
    const stopIn = async (sessionId, extra = {}) =>
      JSON.parse(
        await runHook({
          cwd: repoRoot,
          hook,
          payload: {
            hook_event_name: "Stop",
            session_id: sessionId,
            stop_hook_active: false,
            ...extra,
          },
        }),
      );
    const rewrote = await stopIn(commitSession);
    check(
      "Stop says when it rewrites a committed file, without blocking",
      read(committed) !== RAW_MARKDOWN &&
        rewrote.decision === undefined &&
        rewrote.systemMessage?.includes("after they were committed") &&
        rewrote.systemMessage.includes(committed),
      `got: ${JSON.stringify(rewrote)}`,
    );

    // Committed a while ago: git dates a commit to the second.
    const restoreSession = session("shell-restore");
    const restored = other("restored.md", RAW_MARKDOWN);
    git("add", "restored.md");
    execFileSync(
      "git",
      [...COMMIT_CONFIG, "commit", "-qm", "smoke"],
      {
        cwd: otherCheckout,
        env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
      },
    );
    fs.writeFileSync(restored, "# Other\n");
    await shell(restoreSession, "git checkout -- restored.md", () =>
      git("checkout", "--", "restored.md"),
    );
    check(
      "a file a command puts back as it was committed does not join",
      read(restored) === RAW_MARKDOWN && recorded(restoreSession) === "",
      `ledger: ${recorded(restoreSession)}`,
    );

    const spacedSession = session("shell-spaced");
    let spaced;
    await shell(
      spacedSession,
      `W="${otherCheckout}/a folder"\ncat > "$W/my notes.ts"`,
      () => {
        spaced = other("a folder/my notes.ts", UNFORMATTED_TS);
      },
      { cwd: repoRoot },
    );
    check(
      "a path with spaces, behind a variable the command sets, is recorded and formatted",
      recorded(spacedSession).includes(spaced) &&
        read(spaced).includes("[...[1, 2]]"),
      `ledger: ${recorded(spacedSession)}`,
    );

    // The command names a.ts from one folder and ends in another that has an
    // a.ts of its own.
    const movedSession = session("shell-moved");
    other("one/a.ts", UNFORMATTED_TS);
    const bystander = other("two/a.ts", UNFORMATTED_TS);
    await shell(
      movedSession,
      "echo > a.ts; popd",
      () => other("one/a.ts", `${UNFORMATTED_TS}\n`),
      {
        cwd: path.join(otherCheckout, "one"),
        endedIn: path.join(otherCheckout, "two"),
      },
    );
    check(
      "a command's names are read from where it started",
      recorded(movedSession).includes("one/a.ts") &&
        !recorded(movedSession).includes(bystander) &&
        read(bystander) === UNFORMATTED_TS,
      `ledger: ${recorded(movedSession)}`,
    );

    const longStart = performance.now();
    await shell(
      session("shell-long"),
      [
        "cat > long.md <<'EOF'",
        ...Array.from({ length: 100 }, (_, index) => `cd folder${index}`),
        ...Array.from({ length: 20_000 }, (_, index) => `word${index}`),
        "\n".repeat(150_000),
        "EOF",
      ].join("\n"),
      () => {},
    );
    const longMs = Math.round(performance.now() - longStart);
    check(
      "a long heredoc full of folders and blank lines is read quickly",
      longMs < 5000,
      `took ${longMs}ms`,
    );

    console.log("\nPackage rules");
    const rules = other(
      "packages/demo/AGENTS.md",
      "# Demo\n\n## Structure\n\n## Evals\n",
    );
    const inDemo = (name) => () => other(`packages/demo/${name}`, "x\n");
    const rulesSession = session("rules");
    const firstEdit = await shell(
      rulesSession,
      "echo x > packages/demo/a.txt",
      inDemo("a.txt"),
    );
    check(
      "the first edit in a package names its AGENTS.md and sections",
      firstEdit.includes(rules) && firstEdit.includes("(Structure; Evals)"),
      `got: ${firstEdit}`,
    );
    const secondEdit = await shell(
      rulesSession,
      "echo x > packages/demo/b.txt",
      inDemo("b.txt"),
    );
    check(
      "the next edit there does not",
      secondEdit.trim() === "{}",
      `got: ${secondEdit}`,
    );
    const writeEvent = (session_id, file_path, extra) =>
      runHook({
        cwd: repoRoot,
        hook,
        payload: {
          hook_event_name: "PostToolUse",
          session_id,
          tool_input: { file_path },
          tool_name: "Write",
          ...extra,
        },
      });
    const written = await writeEvent(
      session("rules-write"),
      path.join(otherCheckout, "packages/demo/a.txt"),
    );
    check("a Write names it too", written.includes(rules), `got: ${written}`);
    other(".gitignore", "scratch/\n");
    const scratch = await writeEvent(
      session("rules-scratch"),
      other("packages/demo/scratch/probe.txt", "x\n"),
    );
    check(
      "a gitignored file in a package does not",
      scratch.trim() === "{}",
      `got: ${scratch}`,
    );

    // The transcripts an agent that has the rules already leaves.
    const transcript = path.join(fixtureRoot, "transcript.jsonl");
    const toolUse = (input) => ({
      cwd: otherCheckout,
      message: { content: [{ input, type: "tool_use" }] },
    });
    const editAfter = async (name, entry, file = transcript, extra = {}) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `{}\n${JSON.stringify(entry)}\n{}\n`);
      const id = session(`rules-${name}`);
      if (extra.agent_id) {
        sessions.add(`${id}.${extra.agent_id}`);
      }
      return writeEvent(id, path.join(otherCheckout, "packages/demo/a.txt"), {
        transcript_path: transcript,
        ...extra,
      });
    };
    for (const [name, entry] of [
      [
        "attached",
        { attachment: { path: "/x/packages/demo/CLAUDE.md", type: "nested_memory" } },
      ],
      ["read", toolUse({ file_path: rules })],
      ["shown", toolUse({ command: "cd packages/demo && cat AGENTS.md" })],
    ]) {
      const already = await editAfter(name, entry);
      check(
        `an agent whose transcript has the file ${name} is not told`,
        already.trim() === "{}",
        `got: ${already}`,
      );
    }
    const mentioned = await editAfter("mentioned", {
      message: { content: [{ content: rules, type: "tool_result" }] },
    });
    check(
      "a path in a command's output is not a read",
      mentioned.includes(rules),
      `got: ${mentioned}`,
    );
    const workflowAgent = await editAfter(
      "workflow",
      toolUse({ command: "cat packages/demo/AGENTS.md" }),
      path.join(fixtureRoot, "transcript/subagents/workflows/w1/agent-a1.jsonl"),
      { agent_id: "a1" },
    );
    check(
      "a workflow's subagent is looked up in its own transcript",
      workflowAgent.trim() === "{}",
      `got: ${workflowAgent}`,
    );

    console.log("\nThe repo's own checks");
    const turnEnd = (lines) =>
      other(
        "scripts/turn-end.ts",
        `if (process.argv[2] === "--regenerate") console.log(${JSON.stringify(lines)});\n`,
      );
    const notRun = "not-run: docs/wire.md may be stale; run pnpm wire";
    const turnEndSession = session("turn-end");
    const prose = other("prose.md", "# Prose\n");
    turnEnd(notRun);
    seedLedger(turnEndSession, [prose]);
    const outOfTime = await stopIn(turnEndSession);
    check(
      "a not-run line from turn-end.ts is noted without blocking",
      outOfTime.decision === undefined &&
        outOfTime.systemMessage?.includes(
          "docs/wire.md may be stale; run pnpm wire",
        ),
      `got: ${JSON.stringify(outOfTime)}`,
    );
    const outOfTimeNote = await nextPrompt(turnEndSession);
    check(
      "the next prompt tells the agent",
      outOfTimeNote.includes("run pnpm wire"),
      `got: ${outOfTimeNote}`,
    );
    seedLedger(turnEndSession, [prose]);
    const outOfTimeAgain = await stopIn(turnEndSession, {
      stop_hook_active: true,
    });
    check(
      "and so does the Stop after a block",
      outOfTimeAgain.decision === undefined &&
        outOfTimeAgain.systemMessage?.includes("run pnpm wire"),
      `got: ${JSON.stringify(outOfTimeAgain)}`,
    );
    turnEnd(`${notRun}\nprose.md: say more`);
    seedLedger(turnEndSession, [prose]);
    const toFix = await stopIn(turnEndSession);
    check(
      "beside something to fix it is in the reason, apart from it",
      toFix.decision === "block" &&
        toFix.reason.includes("Fix them before finishing:\n\nprose.md: say more") &&
        toFix.reason.includes("run pnpm wire") &&
        !toFix.reason.includes("not-run: "),
      `got: ${JSON.stringify(toFix)}`,
    );

    console.log("\nEdge cases");
    const noLedger = await runHook({
      cwd: repoRoot,
      hook,
      payload: {
        hook_event_name: "Stop",
        session_id: `smoke-absent-${process.pid}`,
        stop_hook_active: false,
      },
    });
    check("Stop with no ledger is a no-op", noLedger.trim() === "{}");

    const garbage = await runHook({ cwd: repoRoot, hook, payload: "not json" });
    check("malformed stdin is survivable", garbage.trim() === "{}");

    const outside = await runHook({
      cwd: os.tmpdir(),
      hook,
      payload: { hook_event_name: "Stop", session_id: "smoke-outside" },
    });
    check("non-Instrument repo is a no-op", outside.trim() === "{}");
  } finally {
    for (const directory of worktrees) {
      execFileSync("git", ["worktree", "remove", "--force", directory], {
        cwd: repoRoot,
      });
    }
    fs.rmSync(fixtureRoot, { force: true, recursive: true });
    for (const id of sessions) {
      clearLedger(id);
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
