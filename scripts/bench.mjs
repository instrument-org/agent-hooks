#!/usr/bin/env node
// Measures what a turn's end, and a shell command's two hook events, actually
// cost, against a real consuming repo.
//
//   node scripts/bench.mjs <path-to-consuming-repo> [options]
//
//     --packages <n>   spread the edited fixtures over n packages (default 1)
//     --runs <n>       timed runs after the warm-up (default 4)
//     --baseline <ref> also time format.mjs from a git ref and compare
//
// Reports the first run separately from the rest on purpose. A cold run pays
// for disk caches and tsgolint's first program build that later runs do not,
// and pnpm install resets them. Quoting a cold number as "the" cost, or a warm
// one while ignoring that every install pays the cold price again, both
// mislead.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FIXTURE_DIR = ".agent-hooks-bench";
const UNFORMATTED_TS =
  "export const v = {b:1,a:2}\nexport function f(x:number){   return x+1 }\n";

function parseArguments(argv) {
  const options = { baseline: undefined, packages: 1, runs: 4 };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--packages" || argument === "--runs") {
      options[argument.slice(2)] = Number(argv[index + 1]);
      index += 1;
    } else if (argument === "--baseline") {
      options.baseline = argv[index + 1];
      index += 1;
    } else {
      positional.push(argument);
    }
  }
  return { ...options, repoRoot: positional[0] && path.resolve(positional[0]) };
}

function run(command, commandArguments, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArguments, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", () => resolve(stdout));
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

// Each package directory is a separate TypeScript project for the type-aware
// pass. Spreading fixtures across them is what exercises a turn that touched
// several packages.
function findPackageDirectories(repoRoot) {
  const found = [];
  const walk = (directory, depth) => {
    if (depth > 2) {
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const hasConfig = entries.some(
      (entry) => entry.isFile() && entry.name === "tsconfig.json",
    );
    if (hasConfig && directory !== repoRoot) {
      found.push(directory);
    }
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        entry.name !== "node_modules" &&
        !entry.name.startsWith(".")
      ) {
        walk(path.join(directory, entry.name), depth + 1);
      }
    }
  };
  walk(repoRoot, 0);
  return found.sort();
}

function ledgerFile(sessionId) {
  return path.join(os.tmpdir(), "instrument-agent-hooks", `${sessionId}.txt`);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function timeStop({ files, hook, repoRoot, sessionId }) {
  for (const file of files) {
    fs.writeFileSync(file, UNFORMATTED_TS);
  }
  fs.mkdirSync(path.dirname(ledgerFile(sessionId)), { recursive: true });
  fs.writeFileSync(ledgerFile(sessionId), `${files.join("\n")}\n`);

  const started = process.hrtime.bigint();
  await run("node", [hook], {
    cwd: repoRoot,
    input: JSON.stringify({
      hook_event_name: "Stop",
      session_id: sessionId,
      stop_hook_active: false,
    }),
  });
  return Number(process.hrtime.bigint() - started) / 1e6;
}

// Both events around a shell command, which writes the first fixture or only
// names it.
async function timeShellCall({ files, hook, repoRoot, sessionId, writes }) {
  const [file] = files;
  fs.writeFileSync(file, UNFORMATTED_TS);
  const command = `${writes ? "cat >" : "cat"} ${path.relative(repoRoot, file)}`;
  let elapsed = 0;
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const started = process.hrtime.bigint();
    await run("node", [hook], {
      cwd: repoRoot,
      input: JSON.stringify({
        cwd: repoRoot,
        hook_event_name: event,
        session_id: sessionId,
        tool_input: { command },
        tool_name: "Bash",
        tool_use_id: "bench",
      }),
    });
    elapsed += Number(process.hrtime.bigint() - started) / 1e6;
    if (writes) {
      fs.writeFileSync(file, `${UNFORMATTED_TS}\n`);
    }
  }
  return elapsed;
}

const SCENARIOS = [
  ["turn end", timeStop],
  ["shell, no write", timeShellCall],
  ["shell, one write", (options) => timeShellCall({ ...options, writes: true })],
];

async function measure({ files, hook, label, repoRoot, runs, time }) {
  const timings = [];
  for (let index = 0; index <= runs; index += 1) {
    timings.push(
      await time({
        files,
        hook,
        repoRoot,
        sessionId: `bench-${label}-${index}-${process.pid}`,
      }),
    );
  }
  const [cold, ...warm] = timings;
  return { cold, warm: median(warm), warmAll: warm };
}

async function main() {
  const { baseline, packages, repoRoot, runs } = parseArguments(
    process.argv.slice(2),
  );
  if (!repoRoot) {
    console.error("usage: node scripts/bench.mjs <path-to-consuming-repo>");
    process.exit(2);
  }

  const packageDirectories = findPackageDirectories(repoRoot);
  if (packageDirectories.length === 0) {
    console.error(
      `no packages with a tsconfig.json found under ${repoRoot}`,
    );
    process.exit(2);
  }

  const targets = packageDirectories.slice(0, Math.max(1, packages));
  const fixtureDirectories = targets.map((directory) =>
    path.join(directory, FIXTURE_DIR),
  );
  const files = fixtureDirectories.map((directory) =>
    path.join(directory, "bench.ts"),
  );

  // The hook acts only in the checkouts of the repository it is started from.
  const hook = path.join(fixtureDirectories[0], "format.mjs");
  try {
    for (const directory of fixtureDirectories) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.symlinkSync(path.resolve(import.meta.dirname, "../format.mjs"), hook);

    console.log(`repo:     ${repoRoot}`);
    console.log(
      `packages: ${targets.length} (${targets.map((directory) => path.relative(repoRoot, directory)).join(", ")})`,
    );
    console.log(`runs:     1 cold + ${runs} warm\n`);

    const hooks = [["current", hook]];
    if (baseline) {
      const source = await run("git", ["show", `${baseline}:format.mjs`], {
        cwd: path.resolve(import.meta.dirname, ".."),
      });
      if (!source.trim()) {
        console.error(`\ncould not read format.mjs from ${baseline}`);
        process.exit(2);
      }
      const baselineHook = path.join(fixtureDirectories[0], "baseline.mjs");
      fs.writeFileSync(baselineHook, source);
      // The hook hands Vitest the reporter beside it, and tests end at once
      // without one.
      const reporter = "finished-failures-reporter.mjs";
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "..", reporter),
        path.join(fixtureDirectories[0], reporter),
      );
      hooks.push([baseline, baselineHook]);
    }

    for (const [scenario, time] of SCENARIOS) {
      console.log(scenario);
      const warm = [];
      for (const [name, file] of hooks) {
        const result = await measure({
          files,
          hook: file,
          label: name === "current" ? name : "baseline",
          repoRoot,
          runs,
          time,
        });
        warm.push(result.warm);
        console.log(
          `  ${name.padEnd(10)} cold ${result.cold.toFixed(0)}ms   warm ${result.warm.toFixed(0)}ms   [${result.warmAll.map((value) => value.toFixed(0)).join(", ")}]`,
        );
      }
      if (warm.length > 1) {
        console.log(`  warm speedup: ${(warm[1] / warm[0]).toFixed(2)}x`);
      }
    }
  } finally {
    for (const directory of fixtureDirectories) {
      fs.rmSync(directory, { force: true, recursive: true });
    }
    try {
      const ledgerDirectory = path.join(os.tmpdir(), "instrument-agent-hooks");
      for (const name of fs.readdirSync(ledgerDirectory)) {
        if (name.startsWith("bench-")) {
          fs.rmSync(path.join(ledgerDirectory, name), { force: true });
        }
      }
    } catch {
      // Nothing to clean.
    }
  }
}

await main();
