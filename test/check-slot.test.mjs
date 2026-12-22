import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check-slot.mjs", import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), "check-slot-"));
let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(root, "slots-"));
});
after(() => rmSync(root, { force: true, recursive: true }));

function run(slots, code, env = {}) {
  const { CI: _, ...inherited } = process.env;
  const child = spawn(
    process.execPath,
    [script, "types", String(slots), process.execPath, "-e", code],
    { env: { ...inherited, CHECK_SLOT_DIR: dir, ...env } },
  );
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data));
  const done = new Promise((resolve) =>
    child.on("exit", (exit) => resolve({ exit, stderr })),
  );
  return { child, done };
}

const until = async (check) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
};

test("never runs more commands at once than there are slots", async () => {
  const log = path.join(dir, "log");
  const code = `const fs=require("fs");fs.appendFileSync(${JSON.stringify(log)},"+");setTimeout(()=>fs.appendFileSync(${JSON.stringify(log)},"-"),60)`;
  // Every slot starts out held by a process that is gone, so the takers race
  // to take them over too.
  const gone = run(1, "").child;
  await new Promise((resolve) => gone.on("exit", resolve));
  writeFileSync(path.join(dir, "types.0"), String(gone.pid));
  writeFileSync(path.join(dir, "types.1"), String(gone.pid));
  const runs = await Promise.all(
    Array.from({ length: 8 }, () => run(2, code).done),
  );
  assert.deepEqual(
    runs.map((result) => result.exit),
    Array(8).fill(0),
  );
  let running = 0;
  let most = 0;
  for (const mark of readFileSync(log, "utf8")) {
    running += mark === "+" ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.equal(most, 2);
  assert.deepEqual(readdirSync(dir), ["log"]);
});

test("exits as the command does", async () => {
  assert.equal((await run(1, "process.exit(3)").done).exit, 3);
});

test("a stopped check stops its command and frees the slot", async () => {
  const { child, done } = run(1, "setInterval(() => {}, 1000)");
  await until(() => existsSync(path.join(dir, "types.0")));
  child.kill("SIGTERM");
  assert.equal((await done).exit, 143);
  assert.equal(existsSync(path.join(dir, "types.0")), false);
});

test("runs without a slot once the wait is over", async () => {
  writeFileSync(path.join(dir, "types.0"), String(process.pid));
  const { exit, stderr } = await run(1, "", { CHECK_SLOT_WAIT_SECONDS: "0" })
    .done;
  assert.equal(exit, 0);
  assert.match(stderr, /running anyway/);
  assert.equal(
    readFileSync(path.join(dir, "types.0"), "utf8"),
    String(process.pid),
  );
});
