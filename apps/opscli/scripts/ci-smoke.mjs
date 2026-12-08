import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const distDir = resolve(repoRoot, "dist");

function fail(message) {
  console.error(`[opscli-smoke] ${message}`);
  process.exit(1);
}

function findBinaryPath() {
  const entries = readdirSync(distDir).filter((name) => name.startsWith("opscli-"));
  if (entries.length === 0) fail(`No opscli binary found in ${distDir}`);
  const binaryName = entries.sort()[0];
  const binaryPath = resolve(distDir, binaryName);
  if (!existsSync(binaryPath)) fail(`Binary path does not exist: ${binaryPath}`);
  return binaryPath;
}

function run(binaryPath, args, extraEnv = {}) {
  console.log(`[opscli-smoke] Running: ${binaryPath} ${args.join(" ")}`);
  const result = spawnSync(binaryPath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
    shell: false,
  });
  if (result.status !== 0) {
    fail(`Command failed with exit code ${result.status}: ${args.join(" ")}`);
  }
}

function runBestEffort(binaryPath, args, extraEnv = {}) {
  console.log(`[opscli-smoke] Best-effort: ${binaryPath} ${args.join(" ")}`);
  spawnSync(binaryPath, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
    shell: false,
  });
}

function assertPath(path, label) {
  if (!existsSync(path)) {
    fail(`Missing expected ${label}: ${path}`);
  }
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch (error) {
    fail(`Unable to read ${label} at ${path}: ${String(error)}`);
  }
}

function writeFixtureRuntimePackage(installDir) {
  const pkg = {
    name: "orgops-ci-smoke-runtime",
    private: true,
    scripts: {
      "start:api:env": "node .opscli-smoke-api-server.mjs",
      "start:runner:env": "node .opscli-smoke-runner-process.mjs",
      "start:user-ui:preview:env": "node .opscli-smoke-user-ui-server.mjs",
      "start:admin-ui:preview:env": "node .opscli-smoke-admin-ui-server.mjs",
    },
  };
  writeFileSync(resolve(installDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");

  const userUiServer = [
    "import http from 'node:http';",
    "const server = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });",
    "server.listen(4190);",
    "const shutdown = () => server.close(() => process.exit(0));",
    "process.on('SIGTERM', shutdown);",
    "process.on('SIGINT', shutdown);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
  writeFileSync(resolve(installDir, ".opscli-smoke-user-ui-server.mjs"), userUiServer, "utf-8");

  const apiServer = [
    "import http from 'node:http';",
    "const server = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });",
    "server.listen(8787);",
    "const shutdown = () => server.close(() => process.exit(0));",
    "process.on('SIGTERM', shutdown);",
    "process.on('SIGINT', shutdown);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
  writeFileSync(resolve(installDir, ".opscli-smoke-api-server.mjs"), apiServer, "utf-8");

  const runnerProcess = [
    "const shutdown = () => process.exit(0);",
    "process.on('SIGTERM', shutdown);",
    "process.on('SIGINT', shutdown);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
  writeFileSync(resolve(installDir, ".opscli-smoke-runner-process.mjs"), runnerProcess, "utf-8");

  const adminUiServer = [
    "import http from 'node:http';",
    "const server = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });",
    "server.listen(4173);",
    "const shutdown = () => server.close(() => process.exit(0));",
    "process.on('SIGTERM', shutdown);",
    "process.on('SIGINT', shutdown);",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
  writeFileSync(resolve(installDir, ".opscli-smoke-admin-ui-server.mjs"), adminUiServer, "utf-8");
}

function expectedServiceArtifact(component) {
  const slug = component.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  if (process.platform === "darwin") {
    return resolve(tempHome, "Library", "LaunchAgents", `com.orgops.${slug}.plist`);
  }
  if (process.platform === "win32") {
    return resolve(installDir, `.orgops-start-${slug}.ps1`);
  }
  return resolve(tempHome, ".config", "systemd", "user", `orgops-${slug}.service`);
}

const binaryPath = findBinaryPath();
const tempHome = mkdtempSync(join(tmpdir(), "orgops-home-smoke-"));
const installDir = mkdtempSync(join(tmpdir(), "orgops-install-smoke-"));
const smokeEnv = {
  ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK: "1",
  ORGOPS_OPSCLI_NO_BROWSER: "1",
  ORGOPS_OPSCLI_SKIP_SERVICE_RUN: "1",
  ORGOPS_OPSCLI_SERVICE_DRY_RUN: "1",
  ORGOPS_OPSCLI_USE_SYSTEM_TOOLCHAIN: "1",
  ORGOPS_LLM_STUB: "1",
  OPENAI_API_KEY: "stub-key",
  ORGOPS_OPSCLI_MODEL: "openai:gpt-5.2",
  ORGOPS_OPSCLI_LOG_PATH: resolve(tempHome, "opscli-session.log"),
  HOME: tempHome,
  USERPROFILE: tempHome,
};

try {
  run(binaryPath, ["--help"]);
  run(binaryPath, ["chat", "--help"], smokeEnv);
  run(binaryPath, ["--json", "doctor"], smokeEnv);

  run(
    binaryPath,
    ["--yes", "--json", "install", "--dir", installDir, "--create-shortcut", "--no-git"],
    smokeEnv
  );

  const generatedEnvPath = resolve(installDir, ".env");
  assertPath(generatedEnvPath, "generated install env");
  const generatedEnv = readFileSync(generatedEnvPath, "utf-8");
  if (!/ORGOPS_MASTER_KEY=/.test(generatedEnv)) fail("generated .env is missing ORGOPS_MASTER_KEY");
  if (!/ORGOPS_RUNNER_TOKEN=org_rt_/.test(generatedEnv)) fail("generated .env is missing a runner token");
  if (/ORGOPS_GOOGLE_REDIRECT_URI=/.test(generatedEnv)) fail("generated .env should not copy .env.example placeholders");

  assertPath(resolve(installDir, ".opscli-install-smoke.json"), "mock install metadata file");
  assertPath(resolve(installDir, ".opscli-install-smoke-build.txt"), "mock build marker file");
  assertPath(resolve(installDir, "OrgOps User UI.smoke-shortcut"), "mock shortcut file");
  const statePath = resolve(tempHome, ".orgops", "opscli-state.json");
  assertPath(statePath, "opscli state file");
  const state = await readJson(statePath, "opscli state file");
  const installedComponents = Array.isArray(state?.installedComponents) ? state.installedComponents : [];
  for (const expected of ["api", "runner", "admin-ui", "user-ui"]) {
    if (!installedComponents.includes(expected)) {
      fail(`Expected installedComponents to include ${expected}, got: ${JSON.stringify(installedComponents)}`);
    }
  }

  // Seed realistic mutable payload so upgrade backup creation is exercised.
  mkdirSync(resolve(installDir, ".orgops-data"), { recursive: true });
  mkdirSync(resolve(installDir, "files"), { recursive: true });
  writeFileSync(resolve(installDir, ".env"), "ORGOPS_ADMIN_USER=admin\n", "utf-8");
  writeFileSync(resolve(installDir, ".orgops-data", "seed.txt"), "seed\n", "utf-8");
  writeFileSync(resolve(installDir, "files", "seed.txt"), "seed\n", "utf-8");
  writeFileSync(resolve(installDir, ".agent-runner-id"), "smoke-runner-id\n", "utf-8");

  run(binaryPath, ["shortcut", "create", "--target", "stack", "--dir", installDir], smokeEnv);
  run(binaryPath, ["upgrade", "--dir", installDir, "--no-restart", "--no-git"], smokeEnv);

  const backupsDir = resolve(installDir, ".opscli-backups");
  assertPath(backupsDir, "upgrade backups directory");
  const backupArtifacts = readdirSync(backupsDir).filter((name) => name.startsWith("upgrade-backup-"));
  if (backupArtifacts.length === 0) {
    fail("Missing expected upgrade backup artifact under .opscli-backups");
  }
  assertPath(resolve(installDir, ".agent-runner-id"), "preserved .agent-runner-id after upgrade");

  run(binaryPath, ["component", "remove", "--dir", installDir, "--components", "admin-ui"], smokeEnv);
  run(binaryPath, ["component", "add", "--dir", installDir, "--components", "admin-ui", "--no-git"], smokeEnv);

  writeFileSync(
    resolve(installDir, ".opscli-toolchain.json"),
    `${JSON.stringify({
      mode: "managed",
      nodeVersion: "22.20.0",
      rootDir: resolve(tempHome, "toolchains", "node-v22.20.0"),
      nodePath: resolve(tempHome, "toolchains", "node-v22.20.0", "bin", "node"),
      npmPath: resolve(tempHome, "toolchains", "node-v22.20.0", "bin", "npm"),
    }, null, 2)}\n`,
    "utf-8"
  );
  run(
    binaryPath,
    ["--json", "service", "register", "--dir", installDir, "--components", "api,runner,admin-ui,user-ui"],
    smokeEnv
  );
  for (const component of ["api", "runner", "admin-ui", "user-ui"]) {
    const artifact = expectedServiceArtifact(component);
    assertPath(artifact, `service artifact for ${component}`);
    const body = await readFile(artifact, "utf-8");
    if (!body.includes("node-v22.20.0") && !body.includes("PATH")) {
      fail(`Expected managed PATH in ${artifact}`);
    }
    if (process.platform === "darwin" && !body.includes("ProcessType")) {
      fail(`Expected ProcessType Background in ${artifact}`);
    }
    if (process.platform === "win32" && !body.includes("WindowStyle Hidden")) {
      fail(`Expected hidden-window start in ${artifact}`);
    }
    if (process.platform === "win32" && !body.includes(".service.json")) {
      fail(`Expected service PID tracking in ${artifact}`);
    }
  }
  run(binaryPath, ["service", "status", "--dir", installDir, "--components", "api,runner,admin-ui,user-ui"], smokeEnv);
  run(binaryPath, ["service", "restart", "--dir", installDir, "--components", "runner"], smokeEnv);
  run(
    binaryPath,
    ["service", "unregister", "--dir", installDir, "--components", "api,runner,admin-ui,user-ui"],
    smokeEnv
  );
  rmSync(resolve(installDir, ".opscli-toolchain.json"), { force: true });

  writeFixtureRuntimePackage(installDir);

  // Smoke the deterministic lifecycle commands.
  run(binaryPath, ["start", "--dir", installDir, "--no-open"], smokeEnv);
  for (const component of ["api", "runner", "admin-ui", "user-ui"]) {
    assertPath(resolve(installDir, ".orgops-runtime", `${component}.json`), `runtime pid state for ${component}`);
  }
  run(binaryPath, ["status", "--dir", installDir], smokeEnv);
  run(binaryPath, ["restart", "--dir", installDir, "--no-open"], smokeEnv);
  run(binaryPath, ["stop", "--dir", installDir], smokeEnv);
  run(binaryPath, ["status", "--dir", installDir], smokeEnv);

  // Smoke the admin command surface (browser launch disabled by env).
  run(binaryPath, ["admin", "open", "--dir", installDir], smokeEnv);
  run(binaryPath, ["admin", "status", "--dir", installDir], smokeEnv);
  run(binaryPath, ["admin", "stop", "--dir", installDir], smokeEnv);
  run(binaryPath, ["admin", "status", "--dir", installDir], smokeEnv);

  // Smoke chat one-shot path without external model dependency.
  run(binaryPath, ["chat", "--goal", "Acknowledge smoke test success in one sentence."], smokeEnv);
  run(binaryPath, ["uninstall", "--dir", installDir], smokeEnv);
  assertPath(resolve(installDir, ".env"), "preserved .env after uninstall");

  console.log("[opscli-smoke] Completed successfully.");
} finally {
  runBestEffort(binaryPath, ["stop", "--dir", installDir], smokeEnv);
  runBestEffort(binaryPath, ["admin", "stop", "--dir", installDir], smokeEnv);
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(installDir, { recursive: true, force: true });
}
