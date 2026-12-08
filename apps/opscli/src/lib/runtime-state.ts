import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { InstallComponent } from "./components";

const STATE_FILE_NAME = "opscli-state.json";

export type OpsCliState = {
  installDir?: string;
  repoUrl?: string;
  repoRef?: string;
  serviceRegistered?: boolean;
  serviceComponents?: InstallComponent[];
  installedComponents?: InstallComponent[];
  sourceMode?: "git" | "archive";
};

function getStateDir() {
  return resolve(homedir(), ".orgops");
}

export function getStatePath() {
  return join(getStateDir(), STATE_FILE_NAME);
}

export function sameInstallPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function loadState(): OpsCliState {
  const statePath = getStatePath();
  if (!existsSync(statePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as OpsCliState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveState(next: OpsCliState) {
  const stateDir = getStateDir();
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, STATE_FILE_NAME), `${JSON.stringify(next, null, 2)}\n`, "utf-8");
}
