import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import * as tar from "tar";
import { isTruthyEnv } from "./env-flag";
import { runInstall } from "./install";
import { loadState, sameInstallPath, saveState } from "./runtime-state";
import {
  DEFAULT_INSTALL_COMPONENTS,
  parseComponentsArg,
  type InstallComponent,
} from "./components";
import {
  getComponentsStatus,
  startComponents,
  stopComponents,
  waitForComponentsStopped,
} from "./component-runtime";
import type { RunnerBootstrapOptions } from "./runner-bootstrap";
import {
  createStackLauncherShortcut,
  hasExistingStackLauncherShortcut,
} from "./browser";
import {
  detectInstalledServiceDir,
  registerAutostartServices,
  registeredServiceComponentsForInstall,
} from "./service";

export type UpgradeOptions = {
  installDir?: string;
  repoUrl?: string;
  repoRef?: string;
  components?: string;
  restart?: boolean;
  noGit?: boolean;
  registerService?: boolean;
  createShortcut?: boolean;
} & RunnerBootstrapOptions;

export function isOrgOpsInstallDir(dir: string): boolean {
  const pkgPath = resolve(dir, "package.json");
  if (!existsSync(pkgPath)) return existsSync(resolve(dir, ".git"));
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { name?: string };
    if (pkg?.name === "orgops" || pkg?.name?.startsWith("orgops-")) return true;
  } catch {
    // Fall back to structure check.
  }
  return (
    existsSync(resolve(dir, "apps", "api", "package.json")) ||
    existsSync(resolve(dir, "apps", "agent-runner", "package.json"))
  );
}

export function resolveExistingInstallDir(inputDir?: string): string {
  if (inputDir?.trim()) return resolve(inputDir);

  const state = loadState();
  const candidates: string[] = [];
  if (state.installDir) candidates.push(resolve(state.installDir));
  candidates.push(resolve(process.cwd()));
  candidates.push(resolve(process.cwd(), "orgops"));
  candidates.push(resolve(homedir(), "orgops"));
  const serviceDir = detectInstalledServiceDir();
  if (serviceDir) candidates.push(resolve(serviceDir));

  for (const candidate of candidates) {
    if (isOrgOpsInstallDir(candidate)) return candidate;
  }

  return resolve(state.installDir ?? "orgops");
}

async function createSafetyBackup(installDir: string) {
  const backupCandidates = [".orgops-data", "files", ".env", ".agent-runner-id"];
  const existing = backupCandidates.filter((item) => existsSync(resolve(installDir, item)));
  if (existing.length === 0) return "";
  const backupsDir = resolve(installDir, ".opscli-backups");
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = resolve(backupsDir, `upgrade-backup-${stamp}.tar.gz`);
  await tar.c(
    {
      gzip: true,
      cwd: installDir,
      file: backupPath,
    },
    existing
  );
  return backupPath;
}

export async function runUpgrade(rawOptions: UpgradeOptions) {
  const installDir = resolveExistingInstallDir(rawOptions.installDir);
  const hasPackage = existsSync(resolve(installDir, "package.json"));
  const hasGit = existsSync(resolve(installDir, ".git"));
  if (!hasPackage && !hasGit) {
    throw new Error(
      `No OrgOps install found at ${installDir}. Pass --dir <path> pointing to your existing OrgOps folder, or run install first.`
    );
  }

  const state = loadState();
  const stateMatches = sameInstallPath(state.installDir, installDir);
  const noGit = Boolean(rawOptions.noGit) || !hasGit;
  const detectedServices = registeredServiceComponentsForInstall(installDir, [...DEFAULT_INSTALL_COMPONENTS]);

  const components: InstallComponent[] = rawOptions.components?.trim()
    ? parseComponentsArg(rawOptions.components)
    : stateMatches && Array.isArray(state.installedComponents) && state.installedComponents.length > 0
      ? state.installedComponents
      : detectedServices.length > 0 && !existsSync(resolve(installDir, ".orgops-data"))
        ? detectedServices
        : [...DEFAULT_INSTALL_COMPONENTS];

  const statusBefore = await getComponentsStatus({ installDir, components });
  const runningBefore = statusBefore.statuses
    .filter((status) => status.running)
    .map((status) => status.component);

  // Stop running components and wait for file handles (SQLite DB, native addons, node_modules)
  // to be released BEFORE creating the safety backup or updating files/dependencies.
  if (runningBefore.length > 0 || detectedServices.length > 0) {
    const toStop = [...new Set([...runningBefore, ...detectedServices])];
    const stopResult = stopComponents({ installDir, components: toStop });
    const actuallyStopped = stopResult.stopped
      .filter((entry) => entry.stopped)
      .map((entry) => entry.component);
    if (actuallyStopped.length > 0 || stopResult.stoppedPids.length > 0) {
      await waitForComponentsStopped({
        installDir,
        components: actuallyStopped,
        pids: stopResult.stoppedPids,
      });
    }
  }

  const backupPath = await createSafetyBackup(installDir);

  const installResult = await runInstall({
    installDir,
    repoUrl: rawOptions.repoUrl,
    repoRef: rawOptions.repoRef,
    components: components.join(","),
    runnerApiUrl: rawOptions.runnerApiUrl,
    runnerToken: rawOptions.runnerToken,
    runnerName: rawOptions.runnerName,
    runnerInviteUrl: rawOptions.runnerInviteUrl,
    registerService: false,
    createShortcut: false,
    noGit,
    yes: true,
    openBrowser: false,
  });

  const smokeMockEnabled = isTruthyEnv(process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK);
  const servicesToRefresh = rawOptions.registerService
    ? components
    : detectedServices;
  let serviceMessages: string[] = [];
  if (servicesToRefresh.length > 0) {
    serviceMessages = smokeMockEnabled
      ? ["Service refresh skipped (install smoke mock mode)."]
      : registerAutostartServices(installDir, servicesToRefresh, { startNow: false });
  }

  let shortcutPath = "";
  const shouldWriteShortcut =
    Boolean(rawOptions.createShortcut) || (!smokeMockEnabled && hasExistingStackLauncherShortcut(installDir));
  if (shouldWriteShortcut && !smokeMockEnabled) {
    shortcutPath = createStackLauncherShortcut({
      installDir,
      componentsCsv: components.join(","),
    });
  }

  const nextState = loadState();
  saveState({
    ...nextState,
    installDir,
    repoUrl: installResult.repoUrl,
    repoRef: installResult.repoRef,
    installedComponents: components,
    sourceMode: installResult.sourceMode,
    serviceRegistered: servicesToRefresh.length > 0,
    serviceComponents: servicesToRefresh,
  });

  const shouldRestart = rawOptions.restart !== false;
  const restartNotes: string[] = [];
  if (shouldRestart) {
    if (runningBefore.length > 0) {
      await startComponents({ installDir, components: runningBefore, openBrowser: false });
      restartNotes.push(`Restarted components: ${runningBefore.join(", ")}.`);
    } else {
      restartNotes.push("No component restart needed (none were running).");
    }
  } else {
    restartNotes.push("Skipped restart (by option).");
  }

  return {
    installDir,
    repoUrl: installResult.repoUrl,
    repoRef: installResult.repoRef,
    sourceMode: installResult.sourceMode,
    components,
    backupPath,
    serviceRegistered: servicesToRefresh.length > 0,
    serviceComponents: servicesToRefresh,
    serviceMessages,
    shortcutPath,
    restarted: shouldRestart,
    restartMessage: restartNotes.join(" "),
    runningBefore,
  };
}
