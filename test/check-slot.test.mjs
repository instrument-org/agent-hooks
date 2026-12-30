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

function run(slots, code, env = {}, name = "types") {
  const { CI: _, CHECK_SLOT_COUNTED: __, ...inherited } = process.env;
  const child = spawn(
    process.execPath,
    [script, name, String(slots), process.execPath, "-e", code],
    {
      env: {
        ...inherited,
        CHECK_SLOT_DIR: dir,
        CHECK_SLOT_SHARED: "9",
        ...env,
      },
    },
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

/** Code that marks when it runs, and the most of them that ran at once. */
function marker() {
  const marks = path.join(dir, "marks");
  const file = JSON.stringify(marks);
  return {
    code: `const fs=require("fs");fs.appendFileSync(${file},"+");setTimeout(()=>fs.appendFileSync(${file},"-"),60)`,
    most() {
      let running = 0;
      let most = 0;
      for (const mark of readFileSync(marks, "utf8")) {
        running += mark === "+" ? 1 : -1;
        most = Math.max(most, running);
      }
      return most;
    },
  };
}

const slotFiles = () =>
  readdirSync(dir).filter((file) => file !== "marks" && file !== "waits.log");

test("never runs more commands at once than there are slots", async () => {
  const { code, most } = marker();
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
  assert.equal(most(), 2);
  assert.deepEqual(slotFiles(), []);
});

test("commands of every name add up to the shared places", async () => {
  const { code, most } = marker();
  await Promise.all(
    ["types", "tests", "builds"].flatMap((name) =>
      Array.from(
        { length: 3 },
        () => run(3, code, { CHECK_SLOT_SHARED: "2" }, name).done,
      ),
    ),
  );
  assert.equal(most(), 2);
  assert.deepEqual(slotFiles(), []);
});

test("holds no slot of its own while it waits for a shared place", async () => {
  writeFileSync(path.join(dir, "shared.0"), String(process.pid));
  const { child, done } = run(1, "", { CHECK_SLOT_SHARED: "1" }, "builds");
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data));
  await until(() => stderr.includes("already runs 1 heavy"));
  // A counted command, as a landing's is, takes the one build slot meanwhile.
  const counted = await run(
    1,
    "",
    { CHECK_SLOT_COUNTED: "1", CHECK_SLOT_SHARED: "1" },
    "builds",
  ).done;
  assert.equal(counted.exit, 0);
  assert.equal(counted.stderr.includes("heavy"), false);
  rmSync(path.join(dir, "shared.0"));
  assert.equal((await done).exit, 0);
});

test("a command started by a held one is not counted twice", async () => {
  const inner = JSON.stringify([script, "types", "1", process.execPath, "-e", ""]);
  const { exit, stderr } = await run(
    1,
    `process.exit(require("child_process").spawnSync(process.execPath, ${inner}, { stdio: "inherit" }).status)`,
    { CHECK_SLOT_SHARED: "1", CHECK_SLOT_WAIT_SECONDS: "5" },
    "tests",
  ).done;
  assert.equal(exit, 0);
  assert.equal(stderr, "");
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
