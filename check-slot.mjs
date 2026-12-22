#!/usr/bin/env node
// Runs a command while holding one of a fixed number of slots, shared by every
// checkout of every repo on this computer, so checks that sessions start on
// their own wait for each other instead of running out of memory together:
//
//   node check-slot.mjs <name> <slots> <command> [<arg>...]
//
// Exits as the command does. A slot is a file in ~/.cache/check-slots holding
// the pid of this process; one whose process is gone is taken over. A wait
// past CHECK_SLOT_WAIT_SECONDS (600) ends and the command runs without a slot,
// so a hung check never stops the others for good, and so does a slot folder
// that cannot be written. CI runs the command straight away.
//
// check-slots.sh is the shell version, for a hook that skips its work when no
// slot comes free; its slots are one repo's.
import { spawn } from "node:child_process";
import {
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

let held;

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

/** Takes a free slot, or gives back the pids holding them all. */
function tryTake() {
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
        held = slot;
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
  if (held && holderOf(held) === String(process.pid)) {
    rmSync(held, { force: true });
  }
  held = undefined;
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
  let announced = false;
  try {
    for (;;) {
      const holders = tryTake();
      if (!holders) {
        break;
      }
      if (Date.now() - started >= maxWaitMs) {
        console.error(`check-slot: no ${name} slot came free; running anyway`);
        break;
      }
      if (!announced) {
        console.error(
          `check-slot: waiting for a ${name} slot, held by pid ${holders.join(", ")}`,
        );
        announced = true;
      }
      await sleep(POLL_MS);
    }
  } catch (error) {
    console.error(`check-slot: running without a slot: ${error.message}`);
  }
}

child = spawn(command, args, {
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
