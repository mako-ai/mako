import assert from "node:assert/strict";
import { applyModification } from "@mako/agent-tools";
import { validateConsoleModificationRange } from "./server-console-tools";

// Patch range validation
assert.match(
  validateConsoleModificationRange("a\nb\nc", {
    action: "patch",
    startLine: 999,
    endLine: 999,
  }) ?? "",
  /out of bounds/,
);
assert.match(
  validateConsoleModificationRange("a\nb\nc\nd", {
    action: "patch",
    startLine: 3,
    endLine: 1,
  }) ?? "",
  /must be <= endLine/,
);
assert.match(
  validateConsoleModificationRange("a\nb", {
    action: "patch",
    startLine: 0,
    endLine: 1,
  }) ?? "",
  /must be >= 1/,
);
assert.match(
  validateConsoleModificationRange("", {
    action: "patch",
    startLine: 1,
    endLine: 1,
  }) ?? "",
  /empty console/,
);
assert.equal(
  validateConsoleModificationRange("a\nb\nc", {
    action: "patch",
    startLine: 2,
    endLine: 2,
  }),
  null,
);

// Insert range validation (aligned with applyModification: 1..totalLines for
// non-empty, 1 for empty — totalLines + 1 is rejected with append hint)
assert.match(
  validateConsoleModificationRange("a\nb", {
    action: "insert",
    position: 999,
  }) ?? "",
  /out of bounds/,
);
assert.match(
  validateConsoleModificationRange("a\nb", {
    action: "insert",
    position: -5,
  }) ?? "",
  /out of bounds/,
);
assert.match(
  validateConsoleModificationRange("a\nb", {
    action: "insert",
    position: 3,
  }) ?? "",
  /use action='append'/,
);
assert.equal(
  validateConsoleModificationRange("a\nb", {
    action: "insert",
    position: 2,
  }),
  null,
);
assert.equal(
  applyModification("a\nb", {
    action: "insert",
    content: "X",
    position: { line: 2, column: 1 },
  }),
  "a\nXb",
);
assert.equal(
  validateConsoleModificationRange("", {
    action: "insert",
    position: 1,
  }),
  null,
);
assert.equal(
  applyModification("", {
    action: "insert",
    content: "X",
    position: { line: 1, column: 1 },
  }),
  "X",
);

// Non-range actions always pass
assert.equal(
  validateConsoleModificationRange("a\nb", { action: "append" }),
  null,
);
assert.equal(
  validateConsoleModificationRange("a\nb", { action: "replace" }),
  null,
);

// eslint-disable-next-line no-console
console.log("server-console-tools.test.ts: all assertions passed");
// eslint-disable-next-line no-process-exit
process.exit(0);
