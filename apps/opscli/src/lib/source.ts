import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:https";
import { dirname, resolve } from "node:path";
import * as tar from "tar";
import { isTruthyEnv } from "./env-flag";
import { capture, commandAvailable, runChecked } from "./exec";
import { sameInstallPath } from "./runtime-state";

const INSTALL_SMOKE_MOCK = "ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK";

const PRESERVED_ARCHIVE_ENTRIES = [
  ".env",
  ".orgops-data",
  "files",
  ".opscli-toolchain.json",
  ".opscli-backups",
  ".agent-runner-id",
  ".orgops-runtime",
];

const OPSCLI_GIT_EXCLUDES = [
  ".env",
  ".orgops-data/",
  "files/",
  ".agent-runner-id",
  ".opscli-backups/",
  ".opscli-toolchain.json",
  ".opscli-source.json",
  ".orgops-runtime/",
  ".orgops-start-*.ps1",
  ".orgops-run-*.sh",
  ".orgops-launch-stack.ps1",
  ".orgops-launch-stack.sh",
  ".orgops-*.log",
  "opscli-*.exe",
];

function repoAlreadyPresent(installDir: string) {
  return existsSync(resolve(installDir, ".git")) && existsSync(resolve(installDir, "package.json"));
}

export function readGitOriginUrl(installDir: string): string | null {
  if (!existsSync(resolve(installDir, ".git"))) return null;
  const result = capture("git", ["remote", "get-url", "origin"], { cwd: installDir });
  if (result.status !== 0) return null;
  const value = String(result.stdout ?? "").trim();
  return value || null;
}

export function ensureGitInfoExclude(installDir: string) {
  const gitEntry = resolve(installDir, ".git");
  if (!existsSync(gitEntry)) return;
  let excludePath: string | null = null;
  try {
    if (statSync(gitEntry).isDirectory()) {
      const infoDir = resolve(gitEntry, "info");
      mkdirSync(infoDir, { recursive: true });
      excludePath = resolve(infoDir, "exclude");
    } else {
      const resolved = capture("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: installDir });
      if (resolved.status === 0 && String(resolved.stdout ?? "").trim()) {
        excludePath = resolve(installDir, String(resolved.stdout ?? "").trim());
        mkdirSync(dirname(excludePath), { recursive: true });
      }
    }
  } catch {
    return;
  }
  if (!excludePath) return;

  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf-8") : "";
  const existingLines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = OPSCLI_GIT_EXCLUDES.filter((pattern) => !existingLines.has(pattern));
  if (missing.length === 0) return;
  const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
  writeFileSync(
    excludePath,
    `${existing}${prefix}# OrgOps OpsCLI runtime artifacts\n${missing.join("\n")}\n`,
    "utf-8"
  );
}

function hasDirtyGitTree(installDir: string) {
  ensureGitInfoExclude(installDir);
  const result = capture("git", ["status", "--porcelain"], { cwd: installDir });
  return result.status === 0 && Boolean(String(result.stdout ?? "").trim());
}

export function checkpointDirtyGitTree(installDir: string) {
  if (!hasDirtyGitTree(installDir)) return false;
  runChecked("git", ["add", "-A"], installDir);
  runChecked(
    "git",
    [
      "-c",
      "user.name=OrgOps OpsCLI",
      "-c",
      "user.email=opscli@orgops.local",
      "commit",
      "-m",
      "chore: opscli autosave before update",
    ],
    installDir
  );
  return true;
}

function normalizeGithubArchiveUrl(repoUrl: string, ref: string) {
  const githubMatch = repoUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/.]+)(?:\.git)?$/);
  if (!githubMatch) return null;
  return `https://codeload.github.com/${githubMatch[1]}/${githubMatch[2]}/tar.gz/${encodeURIComponent(ref)}`;
}

function downloadFile(url: string, outputPath: string) {
  return new Promise<void>((resolveDone, reject) => {
    const request = get(url, { headers: { "User-Agent": "orgops-opscli" } }, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        downloadFile(response.headers.location, outputPath).then(resolveDone, reject);
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`download failed for ${url}: HTTP ${response.statusCode}`));
        response.resume();
        return;
      }
      const file = createWriteStream(outputPath);
      response.pipe(file);
      file.on("finish", () => file.close(() => resolveDone()));
      file.on("error", reject);
    });
    request.on("error", reject);
  });
}

function preserveMutablePayload(installDir: string) {
  const preservedRoot = resolve(installDir, "..", `.opscli-preserve-${Date.now()}-${process.pid}`);
  rmSync(preservedRoot, { recursive: true, force: true });
  mkdirSync(preservedRoot, { recursive: true });
  const preserved: string[] = [];
  for (const name of PRESERVED_ARCHIVE_ENTRIES) {
    const source = resolve(installDir, name);
    if (!existsSync(source)) continue;
    const target = resolve(preservedRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true });
    preserved.push(name);
  }
  return { preservedRoot, preserved };
}

function restoreMutablePayload(installDir: string, preservedRoot: string, names: string[]) {
  for (const name of names) {
    const source = resolve(preservedRoot, name);
    if (!existsSync(source)) continue;
    cpSync(source, resolve(installDir, name), { recursive: true, force: true });
  }
  rmSync(preservedRoot, { recursive: true, force: true });
}

function clearDirectoryContents(installDir: string) {
  const currentExec = resolve(process.execPath);
  for (const entry of readdirSync(installDir)) {
    const entryPath = resolve(installDir, entry);
    // Do not try to delete the running opscli executable if the user placed it inside installDir.
    if (sameInstallPath(entryPath, currentExec)) continue;
    rmSync(entryPath, { recursive: true, force: true });
  }
}

// Replaces installDir contents with the archive's single top-level directory, keeping runtime state.
export async function installSourceArchive(archivePath: string, installDir: string) {
  const existingInstall = existsSync(installDir);
  const preserved = existingInstall ? preserveMutablePayload(installDir) : null;
  if (existingInstall) {
    clearDirectoryContents(installDir);
  } else {
    mkdirSync(installDir, { recursive: true });
  }
  await tar.x({ file: archivePath, cwd: installDir, strip: 1 });
  if (preserved) restoreMutablePayload(installDir, preserved.preservedRoot, preserved.preserved);
}

async function downloadSourceArchive(installDir: string, repoUrl: string, repoRef: string) {
  const archiveUrl = normalizeGithubArchiveUrl(repoUrl, repoRef);
  if (!archiveUrl) {
    throw new Error("--no-git archive install currently supports GitHub https repo URLs.");
  }
  const tmpRoot = resolve(installDir, "..", ".opscli-source-downloads");
  mkdirSync(tmpRoot, { recursive: true });
  const archivePath = resolve(tmpRoot, `orgops-${repoRef.replace(/[^a-z0-9._-]+/gi, "-")}.tar.gz`);
  await downloadFile(archiveUrl, archivePath);
  await installSourceArchive(archivePath, installDir);
  writeFileSync(resolve(installDir, ".opscli-source.json"), `${JSON.stringify({ repoUrl, repoRef, mode: "archive" }, null, 2)}\n`, "utf-8");
}

function gitRefExists(installDir: string, ref: string) {
  return capture("git", ["show-ref", "--verify", "--quiet", ref], { cwd: installDir }).status === 0;
}

export type SourceMode = "git" | "archive";

export async function ensureSourceReady(options: {
  installDir: string;
  repoUrl: string;
  repoRef: string;
  noGit?: boolean;
}): Promise<SourceMode> {
  const { installDir, repoUrl, repoRef } = options;
  if (isTruthyEnv(process.env[INSTALL_SMOKE_MOCK])) {
    mkdirSync(installDir, { recursive: true });
    if (!options.noGit) mkdirSync(resolve(installDir, ".git"), { recursive: true });
    writeFileSync(resolve(installDir, "package.json"), `${JSON.stringify({ name: "orgops-install-smoke", private: true }, null, 2)}\n`, "utf-8");
    writeFileSync(resolve(installDir, ".opscli-install-smoke.json"), `${JSON.stringify({ repoUrl, repoRef, mocked: true, noGit: Boolean(options.noGit) }, null, 2)}\n`, "utf-8");
    return options.noGit ? "archive" : "git";
  }

  if (options.noGit) {
    await downloadSourceArchive(installDir, repoUrl, repoRef);
    return "archive";
  }

  if (!commandAvailable("git")) {
    throw new Error("git is required for the default install mode. Re-run with --no-git to install from a source archive instead.");
  }

  if (repoAlreadyPresent(installDir)) {
    ensureGitInfoExclude(installDir);
    runChecked("git", ["fetch", "--all", "--tags"], installDir);
    // Shallow/single-branch clones (including opscli's own `clone --depth 1 --branch`)
    // only fetch one branch unless the requested ref is fetched explicitly.
    if (!gitRefExists(installDir, `refs/remotes/origin/${repoRef}`) && !gitRefExists(installDir, `refs/tags/${repoRef}`)) {
      capture("git", ["fetch", "--tags", "origin", `${repoRef}:refs/remotes/origin/${repoRef}`], { cwd: installDir });
    }
    checkpointDirtyGitTree(installDir);
    const hasRemoteBranch = gitRefExists(installDir, `refs/remotes/origin/${repoRef}`);
    if (hasRemoteBranch) {
      if (gitRefExists(installDir, `refs/heads/${repoRef}`)) {
        runChecked("git", ["checkout", repoRef], installDir);
      } else {
        runChecked("git", ["checkout", "-b", repoRef, "--track", `origin/${repoRef}`], installDir);
      }
      try {
        runChecked("git", ["pull", "--rebase", "--autostash", "origin", repoRef], installDir);
      } catch (error) {
        throw new Error(`Unable to update ${installDir}. Resolve local git changes and retry. ${String(error)}`);
      }
    } else {
      try {
        runChecked("git", ["checkout", repoRef], installDir);
      } catch (error) {
        throw new Error(`Unable to checkout ${repoRef} in ${installDir}. ${String(error)}`);
      }
    }
    return "git";
  }

  mkdirSync(resolve(installDir, ".."), { recursive: true });
  runChecked("git", ["clone", "--depth", "1", "--branch", repoRef, repoUrl, installDir]);
  ensureGitInfoExclude(installDir);
  return "git";
}
