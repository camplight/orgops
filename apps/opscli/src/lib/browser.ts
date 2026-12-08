import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isTruthyEnv } from "./env-flag";
import { commandAvailable, runChecked } from "./exec";
import { nodeCommandForInstall, servicePathValue } from "./toolchain";

export type ShortcutTarget = "stack" | "user-ui" | "admin-ui";

export type PreferredBrowserId = "brave" | "chrome" | "edge" | "default";

export type ResolvedBrowser =
  | { browser: "brave" | "chrome" | "edge"; executable: string }
  | { browser: "default"; executable: null };

function psQuote(value: string) {
  return `'${value.replace(/'/g, "''")}'`;
}

function shQuote(value: string) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function desktopDir() {
  if (process.platform === "win32") {
    const userProfile = process.env.USERPROFILE ?? homedir();
    const profileDesktop = join(userProfile, "Desktop");
    if (existsSync(profileDesktop)) return profileDesktop;
    const oneDriveDesktop = join(process.env.OneDrive ?? "", "Desktop");
    if (process.env.OneDrive && existsSync(oneDriveDesktop)) return oneDriveDesktop;
    return profileDesktop;
  }
  return join(homedir(), "Desktop");
}

function windowsBrowserCandidates(env: NodeJS.ProcessEnv): Array<{ browser: "brave" | "chrome" | "edge"; paths: string[] }> {
  const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? `${env.USERPROFILE}\\AppData\\Local` : "");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    {
      browser: "brave",
      paths: [
        ...(localAppData ? [`${localAppData}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`] : []),
        `${programFiles}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
        `${programFilesX86}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
      ],
    },
    {
      browser: "chrome",
      paths: [
        `${programFiles}\\Google\\Chrome\\Application\\chrome.exe`,
        `${programFilesX86}\\Google\\Chrome\\Application\\chrome.exe`,
        ...(localAppData ? [`${localAppData}\\Google\\Chrome\\Application\\chrome.exe`] : []),
      ],
    },
    {
      browser: "edge",
      paths: [
        `${programFilesX86}\\Microsoft\\Edge\\Application\\msedge.exe`,
        `${programFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
        ...(localAppData ? [`${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe`] : []),
      ],
    },
  ];
}

function macosBrowserCandidates(env: NodeJS.ProcessEnv): Array<{ browser: "brave" | "chrome" | "edge"; appName: string; paths: string[] }> {
  const home = env.HOME || homedir();
  return [
    {
      browser: "brave",
      appName: "Brave Browser",
      paths: ["/Applications/Brave Browser.app", `${home}/Applications/Brave Browser.app`],
    },
    {
      browser: "chrome",
      appName: "Google Chrome",
      paths: ["/Applications/Google Chrome.app", `${home}/Applications/Google Chrome.app`],
    },
    {
      browser: "edge",
      appName: "Microsoft Edge",
      paths: ["/Applications/Microsoft Edge.app", `${home}/Applications/Microsoft Edge.app`],
    },
  ];
}

function linuxBrowserCandidates(): Array<{ browser: "brave" | "chrome" | "edge"; commands: string[] }> {
  return [
    { browser: "brave", commands: ["brave-browser", "brave-browser-stable", "brave"] },
    { browser: "chrome", commands: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"] },
    { browser: "edge", commands: ["microsoft-edge", "microsoft-edge-stable"] },
  ];
}

export function resolvePreferredBrowser(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathExists?: (path: string) => boolean;
  commandExists?: (cmd: string) => boolean;
}): ResolvedBrowser {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const pathExists = options?.pathExists ?? existsSync;
  const commandExists = options?.commandExists ?? commandAvailable;

  if (platform === "win32") {
    for (const candidate of windowsBrowserCandidates(env)) {
      const found = candidate.paths.find((candidatePath) => pathExists(candidatePath));
      if (found) return { browser: candidate.browser, executable: found };
    }
    return { browser: "default", executable: null };
  }

  if (platform === "darwin") {
    for (const candidate of macosBrowserCandidates(env)) {
      if (candidate.paths.some((candidatePath) => pathExists(candidatePath))) {
        return { browser: candidate.browser, executable: candidate.appName };
      }
    }
    return { browser: "default", executable: null };
  }

  for (const candidate of linuxBrowserCandidates()) {
    const found = candidate.commands.find((cmd) => commandExists(cmd));
    if (found) return { browser: candidate.browser, executable: found };
  }
  return { browser: "default", executable: null };
}

function spawnDetached(command: string, args: string[]) {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: true,
  });
  child.unref();
}

export function openUrlsInBrowser(urls: string[]): ResolvedBrowser | null {
  const normalized = [...new Set(urls.map((url) => url.trim()).filter(Boolean))];
  if (normalized.length === 0) return null;
  if (isTruthyEnv(process.env.ORGOPS_OPSCLI_NO_BROWSER)) {
    return null;
  }

  const preferred = resolvePreferredBrowser();
  if (process.platform === "darwin") {
    if (preferred.executable) {
      runChecked("open", ["-a", preferred.executable, ...normalized]);
    } else {
      runChecked("open", normalized);
    }
    return preferred;
  }

  if (process.platform === "win32") {
    if (preferred.executable) {
      spawnDetached(preferred.executable, normalized);
    } else {
      for (const url of normalized) {
        runChecked("cmd", ["/c", "start", "", url]);
      }
    }
    return preferred;
  }

  if (preferred.executable) {
    spawnDetached(preferred.executable, normalized);
  } else {
    for (const url of normalized) {
      runChecked("xdg-open", [url]);
    }
  }
  return preferred;
}

export function openUrlInBrowser(url: string) {
  return openUrlsInBrowser([url]);
}

export function createUserUiShortcut(url: string) {
  return createUiShortcut("user-ui", url);
}

export function renderWindowsStackLauncherScript(options: {
  installDir: string;
  componentsCsv: string;
  nodeCommand: string;
  pathValue: string;
}) {
  const runtimeDir = resolve(options.installDir, ".orgops-runtime");
  const logPath = join(runtimeDir, "launcher.log");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$env:PATH = ${psQuote(options.pathValue)}`,
    "$env:NODE_OPTIONS = ''",
    `Set-Location -Path ${psQuote(options.installDir)}`,
    `New-Item -ItemType Directory -Path ${psQuote(runtimeDir)} -Force | Out-Null`,
    `& ${psQuote(options.nodeCommand)} '--import' 'tsx' 'apps/opscli/src/index.ts' 'start' '--dir' ${psQuote(options.installDir)} '--components' ${psQuote(options.componentsCsv)} *>> ${psQuote(logPath)}`,
    "",
  ].join("\r\n");
}

export function renderWindowsStackVbs(scriptPath: string) {
  const cmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `cmd = "${cmd.replace(/"/g, '""')}"`,
    "shell.Run cmd, 0, False",
    "",
  ].join("\r\n");
}

export function renderPosixStackLauncherScript(options: {
  installDir: string;
  componentsCsv: string;
  nodeCommand: string;
  pathValue: string;
}) {
  const runtimeDir = resolve(options.installDir, ".orgops-runtime");
  const logPath = join(runtimeDir, "launcher.log");
  return [
    "#!/bin/sh",
    "set -eu",
    `export PATH=${shQuote(options.pathValue)}`,
    "unset NODE_OPTIONS",
    `cd ${shQuote(options.installDir)}`,
    `mkdir -p ${shQuote(runtimeDir)}`,
    `exec ${shQuote(options.nodeCommand)} --import tsx apps/opscli/src/index.ts start --dir ${shQuote(options.installDir)} --components ${shQuote(options.componentsCsv)} >> ${shQuote(logPath)} 2>&1`,
    "",
  ].join("\n");
}

export function createWindowsStackLauncherShortcut(options: {
  installDir: string;
  componentsCsv: string;
}) {
  if (process.platform !== "win32") {
    throw new Error("Windows stack launcher shortcut is only supported on Windows.");
  }
  const installDir = resolve(options.installDir);
  const psScriptPath = resolve(installDir, ".orgops-launch-stack.ps1");
  writeFileSync(
    psScriptPath,
    renderWindowsStackLauncherScript({
      installDir,
      componentsCsv: options.componentsCsv,
      nodeCommand: nodeCommandForInstall(installDir),
      pathValue: servicePathValue(installDir),
    }),
    "utf-8"
  );

  const desktop = desktopDir();
  mkdirSync(desktop, { recursive: true });
  const shortcutPath = join(desktop, "OrgOps Start.vbs");
  writeFileSync(shortcutPath, renderWindowsStackVbs(psScriptPath), "utf-8");
  return shortcutPath;
}

export function createStackLauncherShortcut(options: {
  installDir: string;
  componentsCsv: string;
}) {
  const installDir = resolve(options.installDir);
  if (process.platform === "win32") {
    return createWindowsStackLauncherShortcut({
      installDir,
      componentsCsv: options.componentsCsv,
    });
  }

  const desktop = desktopDir();
  mkdirSync(desktop, { recursive: true });
  const launcherBody = renderPosixStackLauncherScript({
    installDir,
    componentsCsv: options.componentsCsv,
    nodeCommand: nodeCommandForInstall(installDir),
    pathValue: servicePathValue(installDir),
  });

  if (process.platform === "darwin") {
    const commandPath = join(desktop, "OrgOps Start.command");
    writeFileSync(commandPath, launcherBody, { encoding: "utf-8", mode: 0o755 });
    return commandPath;
  }

  const scriptPath = resolve(installDir, ".orgops-launch-stack.sh");
  writeFileSync(scriptPath, launcherBody, { encoding: "utf-8", mode: 0o755 });
  const desktopEntryPath = join(desktop, "orgops-start.desktop");
  const entry = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=OrgOps Start",
    `Exec=/bin/sh "${scriptPath.replace(/"/g, '\\"')}"`,
    "Terminal=false",
    "",
  ].join("\n");
  writeFileSync(desktopEntryPath, entry, { encoding: "utf-8", mode: 0o755 });
  return desktopEntryPath;
}

export function hasExistingStackLauncherShortcut(installDir: string): boolean {
  const resolvedInstallDir = resolve(installDir);
  const desktop = desktopDir();
  if (process.platform === "win32") {
    return (
      existsSync(resolve(resolvedInstallDir, ".orgops-launch-stack.ps1")) ||
      existsSync(join(desktop, "OrgOps Start.vbs"))
    );
  }
  if (process.platform === "darwin") {
    return existsSync(join(desktop, "OrgOps Start.command"));
  }
  return (
    existsSync(resolve(resolvedInstallDir, ".orgops-launch-stack.sh")) ||
    existsSync(join(desktop, "orgops-start.desktop"))
  );
}

export function createUiShortcut(target: Exclude<ShortcutTarget, "stack">, url: string) {
  const desktop = desktopDir();
  mkdirSync(desktop, { recursive: true });
  const title = target === "admin-ui" ? "OrgOps Admin UI" : "OrgOps User UI";

  if (process.platform === "darwin") {
    const path = join(desktop, `${title}.webloc`);
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
      '<plist version="1.0">',
      "<dict>",
      "<key>URL</key>",
      `<string>${url}</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    writeFileSync(path, xml, "utf-8");
    return path;
  }

  if (process.platform === "win32") {
    const path = join(desktop, `${title}.url`);
    writeFileSync(path, `[InternetShortcut]\nURL=${url}\n`, "utf-8");
    return path;
  }

  const path = join(desktop, target === "admin-ui" ? "orgops-admin-ui.desktop" : "orgops-user-ui.desktop");
  const entry = [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${title}`,
    `Exec=xdg-open ${url}`,
    "Terminal=false",
    "",
  ].join("\n");
  writeFileSync(path, entry, { encoding: "utf-8", mode: 0o755 });
  return path;
}
