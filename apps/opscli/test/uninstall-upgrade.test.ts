import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as tar from "tar";
import { matchComponentPids, matchWindowsComponentPids, parsePosixPsOutput } from "../src/lib/component-runtime.ts";
import { runUninstall } from "../src/lib/uninstall.ts";
import { resolveExistingInstallDir, runUpgrade } from "../src/lib/upgrade.ts";
import { loadState, saveState } from "../src/lib/runtime-state.ts";

function withTempHome<T>(fn: (home: string) => T | Promise<T>): Promise<T> | T {
  const home = mkdtempSync(join(tmpdir(), "orgops-home-"));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const done = () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    rmSync(home, { recursive: true, force: true });
  };
  try {
    const result = fn(home);
    if (result && typeof result === "object" && "then" in result) {
      return Promise.resolve(result).finally(done);
    }
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

test("uninstall preserves runtime data by default", () => {
  return withTempHome((home) => {
    const installDir = mkdtempSync(join(home, "install-"));
    mkdirSync(resolve(installDir, ".orgops-data"), { recursive: true });
    mkdirSync(resolve(installDir, "files"), { recursive: true });
    writeFileSync(resolve(installDir, ".env"), "ORGOPS_ADMIN_USER=admin\n");
    writeFileSync(resolve(installDir, ".orgops-data", "db.sqlite"), "db\n");
    writeFileSync(resolve(installDir, "files", "note.txt"), "keep\n");
    writeFileSync(resolve(installDir, "package.json"), "{}\n");
    saveState({ installDir, installedComponents: ["api", "runner"], serviceComponents: [] });
    const result = runUninstall({ installDir });
    assert.equal(result.purgedData, false);
    assert.equal(result.preservedData, true);
    assert.equal(readFileSync(resolve(installDir, ".env"), "utf-8"), "ORGOPS_ADMIN_USER=admin\n");
    assert.equal(existsSync(resolve(installDir, ".orgops-data", "db.sqlite")), true);
    assert.equal(existsSync(resolve(installDir, "package.json")), false);
  });
});

test("upgrade works for archive installs without a .git directory", async () => {
  const previousMock = process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  const previousBrowser = process.env.ORGOPS_OPSCLI_NO_BROWSER;
  process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = "1";
  process.env.ORGOPS_OPSCLI_NO_BROWSER = "1";
  await withTempHome(async (home) => {
    const installDir = mkdtempSync(join(home, "install-"));
    writeFileSync(resolve(installDir, "package.json"), `${JSON.stringify({ name: "orgops-archive" })}\n`);
    mkdirSync(resolve(installDir, ".orgops-data"), { recursive: true });
    writeFileSync(resolve(installDir, ".env"), "ORGOPS_ADMIN_USER=admin\n");
    writeFileSync(resolve(installDir, ".orgops-data", "seed.txt"), "seed\n");
    saveState({
      installDir,
      installedComponents: ["api"],
      sourceMode: "archive",
      serviceRegistered: false,
    });
    const result = await runUpgrade({ installDir, noGit: true, restart: false });
    assert.equal(result.installDir, resolve(installDir));
    assert.ok(result.backupPath);
    const backupEntries: string[] = [];
    await tar.t({ file: result.backupPath, onReadEntry: (entry) => void backupEntries.push(entry.path) });
    assert.ok(backupEntries.includes(".env"), `backup entries: ${backupEntries.join(", ")}`);
    assert.ok(backupEntries.includes(".orgops-data/seed.txt"), `backup entries: ${backupEntries.join(", ")}`);
    const restoreDir = mkdtempSync(join(home, "restore-"));
    await tar.x({ file: result.backupPath, cwd: restoreDir });
    assert.equal(readFileSync(resolve(restoreDir, ".orgops-data", "seed.txt"), "utf-8"), "seed\n");
    assert.equal(readFileSync(resolve(restoreDir, ".env"), "utf-8"), "ORGOPS_ADMIN_USER=admin\n");
    assert.equal(existsSync(resolve(installDir, ".orgops-data", "seed.txt")), true);
  });
  if (previousMock === undefined) delete process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  else process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = previousMock;
  if (previousBrowser === undefined) delete process.env.ORGOPS_OPSCLI_NO_BROWSER;
  else process.env.ORGOPS_OPSCLI_NO_BROWSER = previousBrowser;
});

test("upgrade supports existing manual install without opscli-state.json and backs up .agent-runner-id", async () => {
  const previousMock = process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  const previousBrowser = process.env.ORGOPS_OPSCLI_NO_BROWSER;
  process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = "1";
  process.env.ORGOPS_OPSCLI_NO_BROWSER = "1";
  await withTempHome(async (home) => {
    const installDir = join(home, "orgops");
    mkdirSync(resolve(installDir, ".git"), { recursive: true });
    mkdirSync(resolve(installDir, ".orgops-data"), { recursive: true });
    writeFileSync(resolve(installDir, "package.json"), `${JSON.stringify({ name: "orgops" })}\n`);
    writeFileSync(resolve(installDir, ".env"), "PORT=8787\nORGOPS_ADMIN_USER=admin\n");
    writeFileSync(resolve(installDir, ".orgops-data", "orgops.sqlite"), "db\n");
    writeFileSync(resolve(installDir, ".agent-runner-id"), "runner-personal-win\n");

    // No opscli-state.json exists yet — upgrade should auto-detect ~/orgops.
    const detected = resolveExistingInstallDir();
    assert.equal(detected, resolve(installDir));

    const result = await runUpgrade({ restart: false });
    assert.equal(result.installDir, resolve(installDir));
    assert.equal(result.sourceMode, "git");
    assert.ok(result.backupPath);

    const backupEntries: string[] = [];
    await tar.t({ file: result.backupPath, onReadEntry: (entry) => void backupEntries.push(entry.path) });
    assert.ok(backupEntries.includes(".agent-runner-id"), `backup entries: ${backupEntries.join(", ")}`);
    assert.ok(backupEntries.includes(".env"), `backup entries: ${backupEntries.join(", ")}`);
    assert.ok(backupEntries.includes(".orgops-data/orgops.sqlite"), `backup entries: ${backupEntries.join(", ")}`);

    const persisted = loadState();
    assert.equal(persisted.installDir, resolve(installDir));
    assert.equal(persisted.sourceMode, "git");
  });
  if (previousMock === undefined) delete process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  else process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = previousMock;
  if (previousBrowser === undefined) delete process.env.ORGOPS_OPSCLI_NO_BROWSER;
  else process.env.ORGOPS_OPSCLI_NO_BROWSER = previousBrowser;
});

test("resolveExistingInstallDir detects current working directory when run inside an existing install", async () => {
  await withTempHome((home) => {
    const installDir = join(home, "custom-orgops");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(resolve(installDir, "package.json"), `${JSON.stringify({ name: "orgops" })}\n`);
    const prevCwd = process.cwd();
    process.chdir(installDir);
    try {
      assert.equal(resolveExistingInstallDir(), resolve(process.cwd()));
    } finally {
      process.chdir(prevCwd);
    }
  });
});

test("matchWindowsComponentPids detects unmanaged Windows processes for installDir without touching other checkouts", () => {
  const installDir = "C:\\Users\\John Doe\\orgops";
  const processes = [
    {
      pid: 101,
      name: "node.exe",
      commandLine:
        '"C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\node.exe" --env-file=.env --import tsx apps/api/src/server.ts',
    },
    {
      pid: 102,
      name: "node.exe",
      commandLine:
        '"C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\node.exe" --env-file=.env --import tsx apps/agent-runner/src/index.ts',
    },
    {
      pid: 103,
      name: "node.exe",
      commandLine:
        '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\John Doe\\other-orgops\\apps\\api\\src\\server.ts',
    },
    {
      pid: 104,
      name: "node.exe",
      commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\John Doe\\my-other-app\\index.js',
    },
    {
      pid: 105,
      name: "node.exe",
      commandLine:
        '"C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\node.exe" --env-file=.env ./node_modules/vite/bin/vite.js preview --config apps/user-ui/vite.config.ts --host 0.0.0.0 --port 4190',
    },
  ];

  assert.deepEqual(
    matchWindowsComponentPids(processes, { installDir, component: "api", listeningPids: [101], selfPid: 999 }),
    [101]
  );
  assert.deepEqual(
    matchWindowsComponentPids(processes, { installDir, component: "runner", selfPid: 999 }),
    [102]
  );
  assert.deepEqual(
    matchWindowsComponentPids(processes, { installDir, component: "user-ui", selfPid: 999 }),
    [105]
  );
  assert.deepEqual(
    matchWindowsComponentPids(processes, { installDir, component: "runner", selfPid: 102 }),
    []
  );
});

test("parsePosixPsOutput and matchComponentPids detect unmanaged macOS/Linux OrgOps processes safely", () => {
  const rawPs = [
    "  201 /Users/alice/.orgops/toolchains/node/bin/node --env-file=.env --import tsx apps/api/src/server.ts",
    "  202 /usr/local/bin/node --env-file=.env --import tsx /Users/alice/other-orgops/apps/api/src/server.ts",
    "  203 /Users/alice/.orgops/toolchains/node/bin/node --env-file=.env --import tsx apps/agent-runner/src/index.ts",
    "  204 /usr/local/bin/node /Users/alice/other-app/server.js",
  ].join("\n");
  const parsed = parsePosixPsOutput(rawPs);
  assert.deepEqual(
    matchComponentPids(parsed, { installDir: "/Users/alice/orgops", component: "api", selfPid: 999 }),
    [201]
  );
  assert.deepEqual(
    matchComponentPids(parsed, { installDir: "/Users/alice/orgops", component: "runner", selfPid: 999 }),
    [203]
  );
});
