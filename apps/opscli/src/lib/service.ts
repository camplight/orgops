import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { InstallComponent } from "./components";
import { isTruthyEnv } from "./env-flag";
import { runChecked } from "./exec";
import { loadState, sameInstallPath } from "./runtime-state";
import { envWithToolchain, nodeCommandForInstall, servicePathValue } from "./toolchain";

const COMPONENT_START_ARGS: Record<InstallComponent, string[]> = {
  api: ["--env-file=.env", "--import", "tsx", "apps/api/src/server.ts"],
  runner: ["--env-file=.env", "--import", "tsx", "apps/agent-runner/src/index.ts"],
  "admin-ui": [
    "--env-file=.env",
    "./node_modules/vite/bin/vite.js",
    "preview",
    "--config",
    "apps/admin-ui/vite.config.ts",
    "--host",
    "0.0.0.0",
    "--port",
    "4173",
  ],
  "user-ui": [
    "--env-file=.env",
    "./node_modules/vite/bin/vite.js",
    "preview",
    "--config",
    "apps/user-ui/vite.config.ts",
    "--host",
    "0.0.0.0",
    "--port",
    "4190",
  ],
};

function isServiceDryRun() {
  return isTruthyEnv(process.env.ORGOPS_OPSCLI_SERVICE_DRY_RUN);
}

function xmlEscape(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function psQuote(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function servicePidPath(installDir: string, component: InstallComponent) {
  return resolve(installDir, ".orgops-runtime", `${componentSlug(component)}.service.json`);
}

export function loadStoredServicePid(installDir: string, component: InstallComponent): number | null {
  const file = servicePidPath(installDir, component);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { pid?: number };
    return typeof parsed.pid === "number" && Number.isFinite(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : null;
  } catch {
    return null;
  }
}

export function loadServicePid(installDir: string, component: InstallComponent): number | null {
  const pid = loadStoredServicePid(installDir, component);
  return pid && processIsAlive(pid) ? pid : null;
}

export function clearServicePid(installDir: string, component: InstallComponent) {
  rmSync(servicePidPath(installDir, component), { force: true });
}

function killWindowsPidTree(pid: number) {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });
}

function serviceEnvironment(installDir: string): Record<string, string> {
  return {
    PATH: servicePathValue(installDir),
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: process.env.LANG?.trim() || "en_US.UTF-8",
    NODE_ENV: "production",
    NODE_OPTIONS: "",
  };
}

function runBestEffort(command: string, args: string[]) {
  spawnSync(command, args, {
    stdio: "ignore",
    shell: process.platform === "win32",
    env: process.env,
  });
}

function runSchtasks(args: string[]) {
  const result = spawnSync("schtasks", args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    env: process.env,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(
      `schtasks ${args.join(" ")} failed with status ${result.status}${detail ? `: ${detail}` : ""}`
    );
  }
}

function runSchtasksBestEffort(args: string[]) {
  try {
    runSchtasks(args);
  } catch {
    // Best effort for cleanup and re-registration steps.
  }
}

export function parseWindowsTaskScriptPath(schtasksVerboseOutput: string): string | null {
  const quotedMatch = schtasksVerboseOutput.match(/-File\s+"([^"]+?\.orgops-start-[^"]+?\.ps1)"/i);
  if (quotedMatch?.[1]) return quotedMatch[1].trim();
  const bareMatch = schtasksVerboseOutput.match(/-File\s+(\S+?\.orgops-start-\S+?\.ps1)/i);
  if (bareMatch?.[1]) return bareMatch[1].trim();
  return null;
}

function queryWindowsTaskVerbose(taskName: string) {
  return spawnSync("schtasks", ["/Query", "/TN", taskName, "/FO", "LIST", "/V"], {
    encoding: "utf-8",
    shell: false,
    windowsHide: true,
  });
}

export function parseMacosPlistWorkingDir(plistContents: string): string | null {
  const match = plistContents.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/i);
  if (!match?.[1]) return null;
  return match[1]
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
    .trim();
}

export function parseSystemdWorkingDir(unitContents: string): string | null {
  const match = unitContents.match(/^\s*WorkingDirectory=(.+)$/m);
  return match?.[1]?.trim() || null;
}

export function detectWindowsScheduledTaskInstallDir(): string | null {
  if (process.platform !== "win32" || isServiceDryRun() || isTruthyEnv(process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK)) {
    return null;
  }
  const components: InstallComponent[] = ["api", "runner", "user-ui", "admin-ui"];
  for (const component of components) {
    const result = queryWindowsTaskVerbose(windowsTaskNameFor(component));
    if (result.status !== 0) continue;
    const scriptPath = parseWindowsTaskScriptPath(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    if (!scriptPath) continue;
    const dir = dirname(scriptPath);
    if (existsSync(dir)) return resolve(dir);
  }
  return null;
}

export function detectInstalledServiceDir(): string | null {
  if (isServiceDryRun() || isTruthyEnv(process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK)) {
    return null;
  }
  if (process.platform === "win32") {
    return detectWindowsScheduledTaskInstallDir();
  }
  const components: InstallComponent[] = ["api", "runner", "user-ui", "admin-ui"];
  for (const component of components) {
    const artifactPath = serviceArtifactPath(process.cwd(), component);
    if (!existsSync(artifactPath)) continue;
    try {
      const body = readFileSync(artifactPath, "utf-8");
      const dir =
        process.platform === "darwin"
          ? parseMacosPlistWorkingDir(body)
          : parseSystemdWorkingDir(body);
      if (dir && existsSync(dir)) return resolve(dir);
    } catch {
      // Ignore unreadable service artifacts.
    }
  }
  return null;
}

export function componentSlug(component: InstallComponent) {
  return component.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
}

function macosLabelPrefix() {
  return process.env.ORGOPS_OPSCLI_SERVICE_PREFIX?.trim() || "com.orgops";
}

export function macosLabelFor(component: InstallComponent) {
  return `${macosLabelPrefix()}.${componentSlug(component)}`;
}

export function windowsTaskNameFor(component: InstallComponent) {
  const prefix = process.env.ORGOPS_OPSCLI_SERVICE_PREFIX?.trim() || "OrgOps";
  const suffix =
    component === "admin-ui"
      ? "AdminUi"
      : component === "user-ui"
        ? "UserUi"
        : component === "runner"
          ? "Runner"
          : "Api";
  return `${prefix}${suffix}`;
}

export function systemdServiceNameFor(component: InstallComponent) {
  const prefix = process.env.ORGOPS_OPSCLI_SERVICE_PREFIX?.trim() || "orgops";
  return `${prefix}-${componentSlug(component)}`;
}

export function serviceArtifactPath(installDir: string, component: InstallComponent) {
  const slug = componentSlug(component);
  if (process.platform === "darwin") {
    return join(resolve(homedir(), "Library", "LaunchAgents"), `${macosLabelFor(component)}.plist`);
  }
  if (process.platform === "win32") {
    return resolve(installDir, `.orgops-start-${slug}.ps1`);
  }
  return join(resolve(homedir(), ".config", "systemd", "user"), `${systemdServiceNameFor(component)}.service`);
}

function writeLauncherScript(installDir: string, component: InstallComponent) {
  const slug = componentSlug(component);
  const scriptPath = resolve(installDir, `.orgops-run-${slug}.sh`);
  const nodeCommand = nodeCommandForInstall(installDir);
  const env = serviceEnvironment(installDir);
  const quotedArgs = [nodeCommand, ...COMPONENT_START_ARGS[component]].map(shellQuote).join(" ");
  const script = [
    "#!/bin/zsh",
    "set -eu",
    `cd ${shellQuote(installDir)}`,
    ...Object.entries(env).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    "unset NODE_OPTIONS",
    `exec ${quotedArgs}`,
    "",
  ].join("\n");
  writeFileSync(scriptPath, script, { encoding: "utf-8", mode: 0o755 });
  return scriptPath;
}

function writeMacosPlist(installDir: string, component: InstallComponent) {
  const label = macosLabelFor(component);
  const plistPath = serviceArtifactPath(installDir, component);
  mkdirSync(resolve(homedir(), "Library", "LaunchAgents"), { recursive: true });
  const launcherPath = writeLauncherScript(installDir, component);
  const slug = componentSlug(component);
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple Computer//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "<key>Label</key>",
    `<string>${xmlEscape(label)}</string>`,
    "<key>ProgramArguments</key>",
    "<array>",
    "<string>/bin/zsh</string>",
    `<string>${xmlEscape(launcherPath)}</string>`,
    "</array>",
    "<key>WorkingDirectory</key>",
    `<string>${xmlEscape(installDir)}</string>`,
    "<key>EnvironmentVariables</key>",
    "<dict>",
    ...Object.entries(serviceEnvironment(installDir)).flatMap(([key, value]) => [
      `<key>${xmlEscape(key)}</key>`,
      `<string>${xmlEscape(value)}</string>`,
    ]),
    "</dict>",
    "<key>RunAtLoad</key>",
    "<true/>",
    "<key>KeepAlive</key>",
    "<true/>",
    "<key>ProcessType</key>",
    "<string>Background</string>",
    "<key>StandardOutPath</key>",
    `<string>${xmlEscape(join(installDir, `.orgops-${slug}.log`))}</string>`,
    "<key>StandardErrorPath</key>",
    `<string>${xmlEscape(join(installDir, `.orgops-${slug}.err.log`))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  writeFileSync(plistPath, plist, "utf-8");
  return { label, plistPath };
}

export function renderWindowsServiceScript(installDir: string, component: InstallComponent) {
  const slug = componentSlug(component);
  const nodeCommand = nodeCommandForInstall(installDir);
  const argumentList = COMPONENT_START_ARGS[component].map(psQuote).join(", ");
  const env = serviceEnvironment(installDir);
  const runtimeDir = resolve(installDir, ".orgops-runtime");
  const pidFile = servicePidPath(installDir, component);
  const outLog = join(installDir, `.orgops-${slug}.log`);
  const errLog = join(installDir, `.orgops-${slug}.err.log`);
  return [
    "$ErrorActionPreference = 'Stop'",
    ...Object.entries(env).map(([key, value]) => `$env:${key} = ${psQuote(value)}`),
    `Set-Location -Path ${psQuote(installDir)}`,
    `New-Item -ItemType Directory -Path ${psQuote(runtimeDir)} -Force | Out-Null`,
    `$proc = Start-Process -FilePath ${psQuote(nodeCommand)} -ArgumentList @(${argumentList}) -WorkingDirectory ${psQuote(installDir)} -WindowStyle Hidden -RedirectStandardOutput ${psQuote(outLog)} -RedirectStandardError ${psQuote(errLog)} -PassThru`,
    `@{ pid = $proc.Id; component = ${psQuote(component)}; managedBy = 'service' } | ConvertTo-Json -Compress | Set-Content -Path ${psQuote(pidFile)} -Encoding UTF8`,
    "",
  ].join("\n");
}

function writeWindowsScript(installDir: string, component: InstallComponent) {
  const taskName = windowsTaskNameFor(component);
  const scriptPath = serviceArtifactPath(installDir, component);
  const script = renderWindowsServiceScript(installDir, component);
  writeFileSync(scriptPath, script, "utf-8");
  return { taskName, scriptPath };
}

function writeSystemdUnit(installDir: string, component: InstallComponent) {
  const serviceName = systemdServiceNameFor(component);
  const servicePath = serviceArtifactPath(installDir, component);
  mkdirSync(resolve(homedir(), ".config", "systemd", "user"), { recursive: true });
  const nodeCommand = nodeCommandForInstall(installDir);
  const slug = componentSlug(component);
  const execStart = [nodeCommand, ...COMPONENT_START_ARGS[component]].map(shellQuote).join(" ");
  const serviceBody = [
    "[Unit]",
    `Description=OrgOps component ${component}`,
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${installDir}`,
    ...Object.entries(serviceEnvironment(installDir)).map(([key, value]) => `Environment=${key}=${value}`),
    `ExecStart=${execStart}`,
    "Restart=always",
    "RestartSec=3",
    `StandardOutput=append:${join(installDir, `.orgops-${slug}.log`)}`,
    `StandardError=append:${join(installDir, `.orgops-${slug}.err.log`)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  writeFileSync(servicePath, serviceBody, "utf-8");
  return { serviceName, servicePath };
}

export function registerAutostartServices(
  installDir: string,
  components: InstallComponent[],
  options?: { startNow?: boolean }
) {
  if (components.length === 0) return [] as string[];
  const startNow = options?.startNow !== false;
  envWithToolchain(installDir);

  if (process.platform === "darwin") {
    const uid = String(process.getuid?.() ?? 0);
    const messages: string[] = [];
    for (const component of components) {
      const { label, plistPath } = writeMacosPlist(installDir, component);
      if (!isServiceDryRun()) {
        runBestEffort("launchctl", ["bootout", `gui/${uid}/${label}`]);
        runBestEffort("launchctl", ["bootout", `gui/${uid}`, plistPath]);
        if (startNow) {
          runChecked("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
          runChecked("launchctl", ["enable", `gui/${uid}/${label}`]);
        }
      }
      messages.push(`LaunchAgent for ${component} registered at ${plistPath}`);
    }
    return messages;
  }

  if (process.platform === "win32") {
    const messages: string[] = [];
    for (const component of components) {
      const { taskName, scriptPath } = writeWindowsScript(installDir, component);
      if (!isServiceDryRun()) {
        const existingQuery = queryWindowsTaskVerbose(taskName);
        const existingScript =
          existingQuery.status === 0
            ? parseWindowsTaskScriptPath(`${existingQuery.stdout ?? ""}\n${existingQuery.stderr ?? ""}`)
            : null;
        const alreadyPointsToScript = Boolean(existingScript && sameInstallPath(existingScript, scriptPath));
        try {
          runSchtasks([
            "/Create",
            "/SC",
            "ONLOGON",
            "/TN",
            taskName,
            "/TR",
            `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`,
            "/F",
          ]);
        } catch (error) {
          const message = String(error);
          if (alreadyPointsToScript && /access is denied/i.test(message)) {
            messages.push(
              `Scheduled task ${taskName} kept existing registration (updated launcher script ${scriptPath})`
            );
            if (startNow && !isTruthyEnv(process.env.ORGOPS_OPSCLI_SKIP_SERVICE_RUN)) {
              const existingPid = loadStoredServicePid(installDir, component);
              if (existingPid) {
                killWindowsPidTree(existingPid);
                clearServicePid(installDir, component);
              }
              runSchtasks(["/Run", "/TN", taskName]);
            }
            continue;
          }
          if (/access is denied/i.test(message)) {
            throw new Error(
              `Failed to register Windows Scheduled Task ${taskName} (Access is denied). Re-run from an elevated PowerShell/Terminal (Run as Administrator) or run without --register-service. (${message})`
            );
          }
          throw error;
        }
      }
      if (startNow && !isServiceDryRun() && !isTruthyEnv(process.env.ORGOPS_OPSCLI_SKIP_SERVICE_RUN)) {
        const existingPid = loadStoredServicePid(installDir, component);
        if (existingPid) {
          killWindowsPidTree(existingPid);
          clearServicePid(installDir, component);
        }
        runSchtasks(["/Run", "/TN", taskName]);
      }
      messages.push(`Scheduled task ${taskName} registered with script ${scriptPath}`);
    }
    return messages;
  }

  const messages: string[] = [];
  const unitNames: string[] = [];
  for (const component of components) {
    const { serviceName, servicePath } = writeSystemdUnit(installDir, component);
    unitNames.push(serviceName);
    messages.push(`systemd user service for ${component} registered at ${servicePath}`);
  }
  if (!isServiceDryRun()) {
    runChecked("systemctl", ["--user", "daemon-reload"]);
    for (const serviceName of unitNames) {
      runChecked("systemctl", startNow ? ["--user", "enable", "--now", serviceName] : ["--user", "enable", serviceName]);
    }
  }
  return messages;
}

export type ServiceState = {
  component: InstallComponent;
  registered: boolean;
  running: boolean;
  detail: string;
};

export function controlAutostartServices(
  installDir: string,
  components: InstallComponent[],
  action: "start" | "stop" | "restart"
) {
  if (components.length === 0) return [] as string[];

  if (process.platform === "darwin") {
    const uid = String(process.getuid?.() ?? 0);
    const messages: string[] = [];
    for (const component of components) {
      const label = macosLabelFor(component);
      const plistPath = serviceArtifactPath(installDir, component);
      if (!isServiceDryRun()) {
        if (action === "stop" || action === "restart" || action === "start") {
          runBestEffort("launchctl", ["bootout", `gui/${uid}/${label}`]);
          runBestEffort("launchctl", ["bootout", `gui/${uid}`, plistPath]);
        }
        if (action === "start" || action === "restart") {
          if (!existsSync(plistPath)) {
            throw new Error(`LaunchAgent plist missing for ${component}: ${plistPath}`);
          }
          runChecked("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
          runChecked("launchctl", ["enable", `gui/${uid}/${label}`]);
        }
      }
      messages.push(`LaunchAgent ${label}: ${action}`);
    }
    return messages;
  }

  if (process.platform === "win32") {
    const messages: string[] = [];
    for (const component of components) {
      const taskName = windowsTaskNameFor(component);
      if (!isServiceDryRun()) {
        if (action === "stop" || action === "restart") {
          const servicePid = loadStoredServicePid(installDir, component);
          if (servicePid) {
            killWindowsPidTree(servicePid);
            clearServicePid(installDir, component);
          }
          runSchtasksBestEffort(["/End", "/TN", taskName]);
        }
        if (action === "start" || action === "restart") {
          const livePid = action === "start" ? loadServicePid(installDir, component) : null;
          if (!livePid) {
            runSchtasks(["/Run", "/TN", taskName]);
          }
        }
      }
      messages.push(`Scheduled task ${taskName}: ${action}`);
    }
    return messages;
  }

  const messages: string[] = [];
  for (const component of components) {
    const serviceName = systemdServiceNameFor(component);
    if (!isServiceDryRun()) runChecked("systemctl", ["--user", action, serviceName]);
    messages.push(`systemd user service ${serviceName}: ${action}`);
  }
  return messages;
}

export function getAutostartServicesStatus(components: InstallComponent[], installDir?: string): ServiceState[] {
  if (components.length === 0) return [];
  const resolvedInstallDir = installDir ?? process.cwd();

  if (process.platform === "darwin") {
    const uid = String(process.getuid?.() ?? 0);
    return components.map((component) => {
      const label = macosLabelFor(component);
      const plistPath = serviceArtifactPath(resolvedInstallDir, component);
      if (!existsSync(plistPath)) {
        return { component, registered: false, running: false, detail: "plist missing" };
      }
      if (isServiceDryRun()) {
        return { component, registered: true, running: false, detail: "plist present (dry run)" };
      }
      const result = spawnSync("launchctl", ["print", `gui/${uid}/${label}`], {
        encoding: "utf-8",
        shell: false,
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      const running = result.status === 0 && /state\s*=\s*running/i.test(output);
      return {
        component,
        registered: true,
        running,
        detail: running ? "loaded and running" : result.status === 0 ? "registered but not running" : "registered but not loaded",
      };
    });
  }

  if (process.platform === "win32") {
    return components.map((component) => {
      const taskName = windowsTaskNameFor(component);
      const scriptPath = serviceArtifactPath(resolvedInstallDir, component);
      const livePid = loadServicePid(resolvedInstallDir, component);
      if (isServiceDryRun()) {
        return {
          component,
          registered: existsSync(scriptPath),
          running: Boolean(livePid),
          detail: existsSync(scriptPath) ? "launcher script present (dry run)" : "launcher script missing (dry run)",
        };
      }
      const result = spawnSync("schtasks", ["/Query", "/TN", taskName, "/FO", "LIST"], {
        encoding: "utf-8",
        shell: false,
        windowsHide: true,
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      const taskRunning = /Status:\s+Running/i.test(output);
      const running = Boolean(livePid) || taskRunning;
      const statusLine = output.split(/\r?\n/).find((line) => /^Status:/i.test(line));
      return {
        component,
        registered: result.status === 0,
        running,
        detail:
          result.status === 0
            ? livePid
              ? `running (pid ${livePid})`
              : statusLine ?? "registered"
            : "task missing",
      };
    });
  }

  return components.map((component) => {
    const serviceName = systemdServiceNameFor(component);
    const registered = existsSync(serviceArtifactPath(resolvedInstallDir, component));
    if (isServiceDryRun()) {
      return {
        component,
        registered,
        running: false,
        detail: registered ? "unit present (dry run)" : "unit missing (dry run)",
      };
    }
    const result = spawnSync("systemctl", ["--user", "is-active", serviceName], {
      encoding: "utf-8",
      shell: false,
    });
    return {
      component,
      registered,
      running: result.status === 0,
      detail: (result.stdout || result.stderr || (registered ? "registered" : "unit missing")).trim(),
    };
  });
}

export function registeredServiceComponentsForInstall(
  installDir: string,
  components: InstallComponent[]
): InstallComponent[] {
  const resolvedInstallDir = resolve(installDir);
  const state = loadState();
  const matched = new Set<InstallComponent>();
  if (sameInstallPath(state.installDir, resolvedInstallDir) && Array.isArray(state.serviceComponents)) {
    for (const component of components) {
      if (state.serviceComponents.includes(component)) matched.add(component);
    }
  }

  for (const component of components) {
    if (matched.has(component)) continue;
    const artifactPath = serviceArtifactPath(resolvedInstallDir, component);
    if (process.platform === "win32") {
      if (isServiceDryRun()) {
        if (existsSync(artifactPath)) matched.add(component);
        continue;
      }
      const query = queryWindowsTaskVerbose(windowsTaskNameFor(component));
      if (query.status !== 0) continue;
      const scriptPath = parseWindowsTaskScriptPath(`${query.stdout ?? ""}\n${query.stderr ?? ""}`);
      if (scriptPath && sameInstallPath(scriptPath, artifactPath)) {
        matched.add(component);
      } else if (!scriptPath && existsSync(artifactPath)) {
        matched.add(component);
      }
      continue;
    }

    if (!existsSync(artifactPath)) continue;
    try {
      const body = readFileSync(artifactPath, "utf-8");
      if (body.includes(resolvedInstallDir)) matched.add(component);
    } catch {
      // Ignore unreadable artifacts.
    }
  }

  return components.filter((component) => matched.has(component));
}

export function unregisterAutostartServices(installDir: string, components: InstallComponent[]) {
  if (components.length === 0) return [] as string[];

  if (process.platform === "darwin") {
    const uid = String(process.getuid?.() ?? 0);
    const messages: string[] = [];
    for (const component of components) {
      const label = macosLabelFor(component);
      const plistPath = serviceArtifactPath(installDir, component);
      if (!isServiceDryRun()) {
        runBestEffort("launchctl", ["disable", `gui/${uid}/${label}`]);
        runBestEffort("launchctl", ["bootout", `gui/${uid}/${label}`]);
        runBestEffort("launchctl", ["bootout", `gui/${uid}`, plistPath]);
      }
      if (existsSync(plistPath)) unlinkSync(plistPath);
      messages.push(`LaunchAgent for ${component} removed from ${plistPath}`);
    }
    return messages;
  }

  if (process.platform === "win32") {
    const messages: string[] = [];
    for (const component of components) {
      const taskName = windowsTaskNameFor(component);
      const scriptPath = serviceArtifactPath(installDir, component);
      if (!isServiceDryRun()) {
        const servicePid = loadStoredServicePid(installDir, component);
        if (servicePid) {
          killWindowsPidTree(servicePid);
        }
        runSchtasksBestEffort(["/End", "/TN", taskName]);
        runSchtasksBestEffort(["/Delete", "/TN", taskName, "/F"]);
      }
      clearServicePid(installDir, component);
      rmSync(scriptPath, { force: true });
      messages.push(`Scheduled task ${taskName} deleted`);
    }
    return messages;
  }

  const messages: string[] = [];
  for (const component of components) {
    const serviceName = systemdServiceNameFor(component);
    const servicePath = serviceArtifactPath(installDir, component);
    if (!isServiceDryRun()) runBestEffort("systemctl", ["--user", "disable", "--now", serviceName]);
    rmSync(servicePath, { force: true });
    messages.push(`systemd user service for ${component} removed`);
  }
  if (!isServiceDryRun()) runBestEffort("systemctl", ["--user", "daemon-reload"]);
  return messages;
}
