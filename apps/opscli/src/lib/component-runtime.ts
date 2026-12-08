import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openUrlsInBrowser } from "./browser";
import type { InstallComponent } from "./components";
import { ROOT_ENV_FILE } from "./config";
import { parseSimpleEnv } from "./env";
import { isTruthyEnv } from "./env-flag";
import { resolveSpawnCommand } from "./exec";
import { loadState } from "./runtime-state";
import {
  controlAutostartServices,
  getAutostartServicesStatus,
  loadServicePid,
  registeredServiceComponentsForInstall,
} from "./service";
import { envWithToolchain, npmCommandForInstall } from "./toolchain";

type ComponentStatus = {
  component: InstallComponent;
  running: boolean;
  pid: number | null;
  url?: string;
  reachable?: boolean;
  serviceRegistered?: boolean;
  serviceRunning?: boolean;
  serviceDetail?: string;
};

const COMPONENT_START_COMMAND: Record<InstallComponent, string> = {
  api: "start:api:env",
  runner: "start:runner:env",
  "admin-ui": "start:admin-ui:preview:env",
  "user-ui": "start:user-ui:preview:env",
};

const COMPONENT_URL: Partial<Record<InstallComponent, string>> = {
  api: "http://localhost:8787",
  "admin-ui": "http://localhost:4173",
  "user-ui": "http://localhost:4190",
};

const WINDOWS_COMPONENT_PATTERNS: Record<InstallComponent, RegExp> = {
  api: /apps[\\/]api[\\/]src[\\/]server\.ts|@orgops[\\/]api\b/i,
  runner: /apps[\\/]agent-runner[\\/]src[\\/]index\.ts|scripts[\\/]start-runner-after-api\.ts|@orgops[\\/]agent-runner\b/i,
  "admin-ui": /apps[\\/]admin-ui[\\/]vite\.config\.ts|@orgops[\\/]admin-ui\b/i,
  "user-ui": /apps[\\/]user-ui[\\/]vite\.config\.ts|@orgops[\\/]user-ui\b/i,
};

export type WindowsProcessRecord = {
  pid: number;
  name?: string;
  commandLine?: string;
  executablePath?: string;
};

function readApiPort(installDir: string): number {
  const envPath = resolve(installDir, ROOT_ENV_FILE);
  if (!existsSync(envPath)) return 8787;
  try {
    const parsed = parseSimpleEnv(readFileSync(envPath, "utf-8"));
    const port = Number(parsed.PORT);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch {
    // Fall back to default port.
  }
  return 8787;
}

export function componentUrlForInstall(installDir: string, component: InstallComponent): string | undefined {
  if (component === "api") return `http://localhost:${readApiPort(installDir)}`;
  return COMPONENT_URL[component];
}

function componentPortForInstall(installDir: string, component: InstallComponent): number | null {
  const url = componentUrlForInstall(installDir, component);
  if (!url) return null;
  try {
    const port = Number(new URL(url).port);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function normalizePathForMatch(value: string) {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function parsePosixPsOutput(raw: string): WindowsProcessRecord[] {
  const processes: WindowsProcessRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const commandLine = match[2] ?? "";
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const firstToken = commandLine.split(/\s+/)[0] ?? "";
    const name = firstToken.split("/").pop() ?? firstToken;
    processes.push({ pid, name, commandLine });
  }
  return processes;
}

export function matchComponentPids(
  processes: WindowsProcessRecord[],
  options: {
    installDir: string;
    component: InstallComponent;
    listeningPids?: number[];
    selfPid?: number;
  }
): number[] {
  const selfPid = options.selfPid ?? process.pid;
  const listeningSet = new Set(options.listeningPids ?? []);
  const normalizedInstallDir = normalizePathForMatch(resolve(options.installDir));
  const pattern = WINDOWS_COMPONENT_PATTERNS[options.component];
  const matched = new Set<number>();

  for (const proc of processes) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 0 || proc.pid === selfPid) continue;
    const cmd = proc.commandLine ?? "";
    const normalizedCmd = cmd.replace(/\\/g, "/").toLowerCase();
    const name = (proc.name ?? "").toLowerCase();

    if (
      listeningSet.has(proc.pid) &&
      (pattern.test(cmd) || name === "node.exe" || name === "node" || /\bnode(?:\.exe)?\b/i.test(cmd))
    ) {
      matched.add(proc.pid);
      continue;
    }

    if (!pattern.test(cmd)) continue;

    // If the command line explicitly contains an absolute path (Windows drive or POSIX root)
    // before `apps/` or `scripts/`, verify it matches this installDir so we never stop another checkout.
    const explicitWinRoot = normalizedCmd.match(/([a-z]:\/[^"']*?)\/(?:apps|scripts)\//);
    if (explicitWinRoot?.[1]) {
      const procRoot = normalizePathForMatch(explicitWinRoot[1]);
      if (procRoot !== normalizedInstallDir) continue;
    } else {
      const explicitPosixRoot = normalizedCmd.match(/(?:^|\s|["'])(\/[^"'\s]*?)\/(?:apps|scripts)\//);
      if (explicitPosixRoot?.[1]) {
        const procRoot = normalizePathForMatch(explicitPosixRoot[1]);
        if (procRoot !== normalizedInstallDir) continue;
      }
    }

    matched.add(proc.pid);
  }

  return [...matched];
}

export const matchWindowsComponentPids = matchComponentPids;

function shouldProbeLiveProcesses() {
  return (
    !isTruthyEnv(process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK) &&
    !isTruthyEnv(process.env.ORGOPS_OPSCLI_SERVICE_DRY_RUN)
  );
}

function shouldProbeWindowsLiveProcesses() {
  return process.platform === "win32" && shouldProbeLiveProcesses();
}

function queryPosixProcesses(): WindowsProcessRecord[] {
  const result = spawnSync("ps", ["-eo", "pid=,args="], {
    encoding: "utf-8",
    shell: false,
    timeout: 5_000,
  });
  if (result.status !== 0 || !result.stdout) return [];
  return parsePosixPsOutput(result.stdout);
}

function queryWindowsLiveState(ports: number[]): {
  processes: WindowsProcessRecord[];
  listeningByPort: Map<number, number[]>;
} {
  const listeningByPort = new Map<number, number[]>();
  if (!shouldProbeWindowsLiveProcesses()) {
    return { processes: [], listeningByPort };
  }
  const portsLiteral = ports.filter((port) => Number.isInteger(port) && port > 0).join(",");
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='cmd.exe' OR Name='powershell.exe'\" | ForEach-Object { @{ pid = [int]$_.ProcessId; name = [string]$_.Name; commandLine = [string]$_.CommandLine; executablePath = [string]$_.ExecutablePath } })",
    `$ports = @(${portsLiteral})`,
    "$listeners = @()",
    "if ($ports.Count -gt 0) { $listeners = @(Get-NetTCPConnection -State Listen | Where-Object { $ports -contains $_.LocalPort } | ForEach-Object { @{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess } }) }",
    "@{ processes = $procs; listeners = $listeners } | ConvertTo-Json -Depth 4 -Compress",
  ].join("; ");

  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {
      encoding: "utf-8",
      shell: false,
      windowsHide: true,
      timeout: 8_000,
    }
  );
  if (result.status !== 0 || !result.stdout?.trim()) {
    return { processes: [], listeningByPort };
  }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as {
      processes?: WindowsProcessRecord | WindowsProcessRecord[];
      listeners?: { port: number; pid: number } | Array<{ port: number; pid: number }>;
    };
    const processes = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes
        ? [parsed.processes]
        : [];
    const listeners = Array.isArray(parsed.listeners)
      ? parsed.listeners
      : parsed.listeners
        ? [parsed.listeners]
        : [];
    for (const entry of listeners) {
      if (!Number.isInteger(entry.port) || !Number.isInteger(entry.pid)) continue;
      const list = listeningByPort.get(entry.port) ?? [];
      list.push(entry.pid);
      listeningByPort.set(entry.port, list);
    }
    return { processes, listeningByPort };
  } catch {
    return { processes: [], listeningByPort };
  }
}

export function findLiveComponentPids(
  installDir: string,
  components: InstallComponent[]
): Map<InstallComponent, number[]> {
  const result = new Map<InstallComponent, number[]>();
  if (!shouldProbeLiveProcesses() || components.length === 0) return result;
  if (process.platform === "win32") {
    const ports = components
      .map((component) => componentPortForInstall(installDir, component))
      .filter((port): port is number => port !== null);
    const snapshot = queryWindowsLiveState(ports);
    for (const component of components) {
      const port = componentPortForInstall(installDir, component);
      const listeningPids = port !== null ? snapshot.listeningByPort.get(port) ?? [] : [];
      const pids = matchComponentPids(snapshot.processes, {
        installDir,
        component,
        listeningPids,
      });
      result.set(component, pids);
    }
    return result;
  }

  const processes = queryPosixProcesses();
  for (const component of components) {
    result.set(component, matchComponentPids(processes, { installDir, component }));
  }
  return result;
}

export const findWindowsComponentPids = findLiveComponentPids;

function runtimeStatePath(installDir: string, component: InstallComponent) {
  const key = component.replace(/[^a-z0-9-]/gi, "_");
  return resolve(installDir, ".orgops-runtime", `${key}.json`);
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessTree(pid: number) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore already-dead process.
    }
  }
}

function loadPid(installDir: string, component: InstallComponent): number | null {
  const file = runtimeStatePath(installDir, component);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { pid?: number };
    if (typeof parsed.pid === "number" && processIsAlive(parsed.pid)) return parsed.pid;
    return null;
  } catch {
    return null;
  }
}

function loadStoredPid(installDir: string, component: InstallComponent): number | null {
  const file = runtimeStatePath(installDir, component);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { pid?: number };
    return typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    return null;
  }
}

function savePid(installDir: string, component: InstallComponent, pid: number) {
  const runtimeDir = resolve(installDir, ".orgops-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    runtimeStatePath(installDir, component),
    `${JSON.stringify({ pid }, null, 2)}\n`,
    "utf-8"
  );
}

function clearPid(installDir: string, component: InstallComponent) {
  rmSync(runtimeStatePath(installDir, component), { force: true });
}

function resolveInstallDir(inputDir?: string) {
  return resolve(inputDir ?? loadState().installDir ?? "orgops");
}

function checkHttpUp(url: string): Promise<boolean> {
  return new Promise((resolveReady) => {
    let settled = false;
    const target = new URL(url);
    const requester = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requester(
      target,
      {
        method: "GET",
        timeout: 1_500,
      },
      (res) => {
        if (settled) return;
        settled = true;
        resolveReady((res.statusCode ?? 500) < 500);
        res.resume();
      }
    );
    req.on("timeout", () => {
      req.destroy();
      if (!settled) {
        settled = true;
        resolveReady(false);
      }
    });
    req.on("error", () => {
      if (!settled) {
        settled = true;
        resolveReady(false);
      }
    });
    req.end();
  });
}

async function waitForComponentReady(installDir: string, component: InstallComponent, timeoutMs: number) {
  const url = componentUrlForInstall(installDir, component);
  if (!url) return;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await checkHttpUp(url)) return;
    await delay(500);
  }
  throw new Error(`${component} did not become ready at ${url} within ${timeoutMs}ms.`);
}

export async function waitForComponentsStopped(options: {
  installDir?: string;
  components: InstallComponent[];
  pids?: number[];
  timeoutMs?: number;
}) {
  const installDir = resolveInstallDir(options.installDir);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const trackedPids = [...new Set((options.pids ?? []).filter((pid) => Number.isInteger(pid) && pid > 0))];
  const urls = options.components
    .map((component) => componentUrlForInstall(installDir, component))
    .filter((url): url is string => Boolean(url));

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const anyPidAlive = trackedPids.some((pid) => processIsAlive(pid));
    let anyHttpUp = false;
    for (const url of urls) {
      if (await checkHttpUp(url)) {
        anyHttpUp = true;
        break;
      }
    }
    if (!anyPidAlive && !anyHttpUp) {
      if (process.platform === "win32" && (trackedPids.length > 0 || urls.length > 0)) {
        // Give Windows a brief moment to release open SQLite and native addon file handles.
        await delay(400);
      }
      return true;
    }
    await delay(200);
  }
  return false;
}

export async function startComponents(options: {
  installDir?: string;
  components: InstallComponent[];
  openBrowser?: boolean;
}) {
  const installDir = resolveInstallDir(options.installDir);
  const started: Array<{ component: InstallComponent; alreadyRunning: boolean; pid: number | null }> = [];
  const serviceComponents = registeredServiceComponentsForInstall(installDir, options.components);
  if (serviceComponents.length > 0) {
    controlAutostartServices(installDir, serviceComponents, "start");
    for (const component of serviceComponents) {
      await waitForComponentReady(installDir, component, 30_000);
      started.push({
        component,
        alreadyRunning: false,
        pid: loadServicePid(installDir, component),
      });
    }
  }
  const livePids = findLiveComponentPids(
    installDir,
    options.components.filter((component) => !serviceComponents.includes(component))
  );
  for (const component of options.components) {
    if (serviceComponents.includes(component)) continue;
    const existingPid = loadPid(installDir, component) ?? (livePids.get(component) ?? [])[0] ?? null;
    if (!existingPid) {
      const runtimeDir = resolve(installDir, ".orgops-runtime");
      mkdirSync(runtimeDir, { recursive: true });
      const logPath = resolve(runtimeDir, `${component}.log`);
      const outFd = openSync(logPath, "a");
      const errFd = openSync(logPath, "a");
      const npmCommand = npmCommandForInstall(installDir);
      if ((npmCommand.includes("/") || npmCommand.includes("\\")) && !existsSync(npmCommand)) {
        throw new Error(`npm command for ${component} is missing: ${npmCommand}`);
      }
      const resolved = resolveSpawnCommand(npmCommand, ["run", COMPONENT_START_COMMAND[component]]);
      const child = spawn(resolved.command, resolved.args, {
        cwd: installDir,
        detached: true,
        stdio: ["ignore", outFd, errFd],
        env: envWithToolchain(installDir),
        shell: resolved.shell,
        windowsHide: true,
        windowsVerbatimArguments: resolved.windowsVerbatimArguments,
      });
      child.on("error", (error) => {
        throw new Error(`Failed to start ${component} with ${npmCommand}: ${error.message}`);
      });
      closeSync(outFd);
      closeSync(errFd);
      child.unref();
      if (typeof child.pid !== "number") {
        throw new Error(`Failed to start ${component} process.`);
      }
      savePid(installDir, component, child.pid);
      started.push({ component, alreadyRunning: false, pid: child.pid });
    } else {
      started.push({ component, alreadyRunning: true, pid: existingPid });
    }
    await waitForComponentReady(installDir, component, 30_000);
  }

  if (options.openBrowser) {
    const urlsToOpen: string[] = [];
    if (options.components.includes("user-ui")) {
      const userUrl = componentUrlForInstall(installDir, "user-ui");
      if (userUrl) urlsToOpen.push(userUrl);
    }
    if (options.components.includes("admin-ui")) {
      const adminUrl = componentUrlForInstall(installDir, "admin-ui");
      if (adminUrl) urlsToOpen.push(adminUrl);
    }
    if (urlsToOpen.length > 0) {
      openUrlsInBrowser(urlsToOpen);
    }
  }
  return { installDir, started };
}

export function stopComponents(options: { installDir?: string; components: InstallComponent[] }) {
  const installDir = resolveInstallDir(options.installDir);
  const stopped: Array<{ component: InstallComponent; stopped: boolean; pid: number | null }> = [];
  const stoppedPids: number[] = [];
  const serviceComponents = registeredServiceComponentsForInstall(installDir, options.components);
  if (serviceComponents.length > 0) {
    for (const component of serviceComponents) {
      const servicePid = loadServicePid(installDir, component);
      if (servicePid) stoppedPids.push(servicePid);
    }
    controlAutostartServices(installDir, serviceComponents, "stop");
    for (const component of serviceComponents) {
      const trackedPid = loadStoredPid(installDir, component);
      if (trackedPid) {
        killProcessTree(trackedPid);
        stoppedPids.push(trackedPid);
      }
      clearPid(installDir, component);
      stopped.push({ component, stopped: true, pid: trackedPid });
    }
  }
  for (const component of options.components) {
    if (serviceComponents.includes(component)) continue;
    const pid = loadStoredPid(installDir, component);
    if (!pid) {
      stopped.push({ component, stopped: false, pid: null });
      continue;
    }
    killProcessTree(pid);
    stoppedPids.push(pid);
    clearPid(installDir, component);
    stopped.push({ component, stopped: true, pid });
  }

  // Also stop any lingering OrgOps processes for this installDir that weren't tracked
  // by a PID file (e.g. legacy Scheduled Task scripts or manual `npm run` sessions).
  if (shouldProbeLiveProcesses()) {
    const discovered = findLiveComponentPids(installDir, options.components);
    for (const component of options.components) {
      const extraPids = (discovered.get(component) ?? []).filter((pid) => !stoppedPids.includes(pid));
      if (extraPids.length === 0) continue;
      for (const pid of extraPids) {
        killProcessTree(pid);
        stoppedPids.push(pid);
      }
      const entry = stopped.find((item) => item.component === component);
      if (entry && !entry.stopped) {
        entry.stopped = true;
        entry.pid = extraPids[0] ?? null;
      }
    }
  }

  return { installDir, stopped, stoppedPids: [...new Set(stoppedPids)] };
}

export async function getComponentsStatus(options: {
  installDir?: string;
  components: InstallComponent[];
}) {
  const installDir = resolveInstallDir(options.installDir);
  const statuses: ComponentStatus[] = [];
  const serviceStatus = new Map(
    getAutostartServicesStatus(options.components, installDir).map((status) => [status.component, status])
  );
  const livePids = findLiveComponentPids(installDir, options.components);
  for (const component of options.components) {
    const runtimePid = loadPid(installDir, component);
    const servicePid = loadServicePid(installDir, component);
    const discoveredPid = (livePids.get(component) ?? [])[0] ?? null;
    const pid = runtimePid ?? servicePid ?? discoveredPid;
    const url = componentUrlForInstall(installDir, component);
    const reachable = url ? await checkHttpUp(url) : undefined;
    const service = serviceStatus.get(component);
    statuses.push({
      component,
      running: Boolean(pid) || Boolean(reachable) || Boolean(service?.running),
      pid,
      url,
      reachable,
      serviceRegistered: service?.registered,
      serviceRunning: service?.running,
      serviceDetail: service?.detail,
    });
  }
  return { installDir, statuses };
}

