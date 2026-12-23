import fs from "node:fs";

// A Vitest reporter that appends each failure to FINISHED_FAILURES_FILE as it
// happens, one JSON line per failed test or file. Vitest's own JSON report is
// written only when the whole run ends, so a run stopped at a deadline has
// none. Each line is shaped like an entry of that report's `testResults`, so
// both read the same way.
//
// Vitest calls onTestCaseResult after a test's hooks and last retry, and
// onTestModuleEnd after everything in the file, so a test or file that was
// still running when the run stopped has no line.
export default class FinishedFailuresReporter {
  onTestCaseResult(testCase) {
    const { errors, state } = testCase.result();
    if (state !== "failed") {
      return;
    }
    append(testCase.module, {
      assertionResults: [
        {
          failureMessages: (errors ?? []).map(
            (error) => error.stack || error.message,
          ),
          fullName: titles(testCase).join(" "),
          status: "failed",
        },
      ],
    });
  }

  // A file can fail with no failed test in it: an import error, a throw at the
  // top level, a failed beforeAll.
  onTestModuleEnd(testModule) {
    if (
      testModule.state() !== "failed" ||
      !testModule.children.allTests("failed").next().done
    ) {
      return;
    }
    append(testModule, {
      assertionResults: [],
      message: testModule.errors()[0]?.message ?? "",
    });
  }
}

function append(testModule, result) {
  fs.appendFileSync(
    process.env.FINISHED_FAILURES_FILE,
    `${JSON.stringify({ name: testModule.moduleId, status: "failed", ...result })}\n`,
  );
}

function titles(testCase) {
  const names = [testCase.name];
  for (
    let parent = testCase.parent;
    parent.type === "suite";
    parent = parent.parent
  ) {
    names.unshift(parent.name);
  }
  return names;
}
