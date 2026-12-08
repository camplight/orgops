import test from "node:test";
import assert from "node:assert/strict";
import { buildWindowsCmdLine, capture } from "../src/lib/exec.ts";

test("capture preserves arguments that contain spaces", () => {
  const result = capture(process.execPath, [
    "-e",
    "process.stdout.write(JSON.stringify(process.argv.slice(-2)))",
    "one two",
    "user.name=OrgOps OpsCLI",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout ?? "[]"), ["one two", "user.name=OrgOps OpsCLI"]);
});

test("buildWindowsCmdLine quotes spaced executable paths and arguments", () => {
  const line = buildWindowsCmdLine(
    "C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\npm.cmd",
    ["run", "admin-ui:build", "arg with spaces", "a&b"]
  );
  assert.equal(
    line,
    '"C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\npm.cmd" run admin-ui:build "arg with spaces" "a&b"'
  );
});
