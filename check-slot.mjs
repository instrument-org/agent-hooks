#!/usr/bin/env node
// Runs a command while holding one of a fixed number of slots, shared by every
// checkout of every repo on this computer, so checks that sessions start on
// their own wait for each other instead of running out of memory together:
//
//   node check-slot.mjs <name> <slots> <command> [<arg>...]
//
// Whatever its name, a command also takes one of the places all of them share,
// one for every four cores and at least two, so tests, type checks and builds
// add up to that many at once. It takes both or waits holding neither. What it
// runs, and what runs with CHECK_SLOT_COUNTED set, takes a named slot alone:
// it is counted already, or, as a landing's checks, goes ahead of the rest.
//
// Exits as the command does. A slot is a file in ~/.cache/check-slots holding
// the pid of this process; one whose process is gone is taken over. A wait
// past CHECK_SLOT_WAIT_SECONDS (600) ends and the command runs without a slot,
// so a hung check never stops the others for good, and so does a slot folder
// that cannot be written. CI runs the command straight away. Each take or
// timeout appends `<time> <name> took|gave-up <seconds waited>` to waits.log
// beside the slots.
//
// check-slots.sh is the shell version, for a hook that skips its work when no
// slot comes free; its slots are one repo's.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [name, slotsText, command, ...args] = process.argv.slice(2);
const slots = Number(slotsText);
if (!command || !Number.isInteger(slots) || slots < 1) {
  console.error("usage: check-slot.mjs <name> <slots> <command> [<arg>...]");
  process.exit(2);
}

const dir =
  process.env.CHECK_SLOT_DIR ??
  path.join(os.homedir(), ".cache", "check-slots");
const maxWaitMs = Number(process.env.CHECK_SLOT_WAIT_SECONDS ?? 600) * 1000;
const POLL_MS = 250;
const SHARED = "shared";
const sharedPlaces = Number(
  process.env.CHECK_SLOT_SHARED ??
    Math.max(2, Math.floor(os.availableParallelism() / 4)),
);
const wanted = [{ name, slots }];
if (!process.env.CHECK_SLOT_COUNTED) {
  wanted.push({ name: SHARED, slots: sharedPlaces });
}

let held = [];

function holderOf(slot) {
  try {
    return readFileSync(slot, "utf8");
  } catch {
    return undefined;
  }
}

function isRunning(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Takes a free slot of every kind wanted, or none, giving back the kind that
 * has none free and the pids holding it. */
function tryTakeAll() {
  for (const kind of wanted) {
    const holders = tryTake(kind);
    if (holders) {
      release();
      return { ...kind, holders };
    }
  }
  return undefined;
}

/** Takes a free slot, or gives back the pids holding them all. */
function tryTake({ name, slots }) {
  mkdirSync(dir, { recursive: true });
  const mine = path.join(dir, `${name}.taking.${process.pid}`);
  writeFileSync(mine, String(process.pid));
  const holders = [];
  try {
    for (let i = 0; i < slots; i++) {
      const slot = path.join(dir, `${name}.${i}`);
      const holder = holderOf(slot);
      if (holder !== undefined && !isRunning(holder)) {
        // Moved aside before it is removed, so that two processes finding the
        // same dead holder cannot both remove, the second a slot just taken.
        const aside = `${slot}.stale.${process.pid}`;
        try {
          renameSync(slot, aside);
          if (holderOf(aside) !== holder) {
            linkSync(aside, slot);
          }
        } catch {
          // Another process got to it first.
        }
        rmSync(aside, { force: true });
      }
      try {
        // A link is made whole or not at all, so a slot always has its pid.
        linkSync(mine, slot);
        held.push(slot);
        return undefined;
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
        holders.push(holderOf(slot) ?? "?");
      }
    }
    return holders;
  } finally {
    rmSync(mine, { force: true });
  }
}

function release() {
  for (const slot of held) {
    if (holderOf(slot) === String(process.pid)) {
      rmSync(slot, { force: true });
    }
  }
  held = [];
}

function logWait(outcome, started) {
  const now = new Date();
  const time = new Date(now - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19);
  const waited = Math.round((now - started) / 1000);
  try {
    appendFileSync(
      path.join(dir, "waits.log"),
      `${time} ${name} ${outcome} ${waited}\n`,
    );
  } catch {
    // The log is only for a later look.
  }
}

let child;
process.on("exit", release);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child) {
      child.kill(signal);
    } else {
      process.exit(128 + os.constants.signals[signal]);
    }
  });
}

if (!process.env.CI) {
  const started = Date.now();
  let announced;
  try {
    for (;;) {
      const full = tryTakeAll();
      if (!full) {
        logWait("took", started);
        break;
      }
      if (Date.now() - started >= maxWaitMs) {
        console.error(
          `check-slot: no ${full.name} slot came free; running anyway`,
        );
        logWait("gave-up", started);
        break;
      }
      if (announced !== full.name) {
        console.error(
          full.name === SHARED
            ? `check-slot: waiting for a ${name} slot; this computer already runs ${full.slots} heavy checks and builds, pid ${full.holders.join(", ")}`
            : `check-slot: waiting for a ${name} slot, held by pid ${full.holders.join(", ")}`,
        );
        announced = full.name;
      }
      await sleep(POLL_MS);
    }
  } catch (error) {
    console.error(`check-slot: running without a slot: ${error.message}`);
  }
}

child = spawn(command, args, {
  env: { ...process.env, CHECK_SLOT_COUNTED: "1" },
  // A command in node_modules/.bin is a .cmd file on Windows.
  shell: process.platform === "win32",
  stdio: "inherit",
});
child.on("error", (error) => {
  console.error(`check-slot: could not run ${command}: ${error.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? 128 + os.constants.signals[signal]);
});
