import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkpointDirtyGitTree, ensureSourceReady } from "../src/lib/source.ts";

function git(args: string[], cwd: string) {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test("dirty install trees get an opscli checkpoint commit without committing opscli backups or service scripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "orgops-git-"));
  try {
    git(["init"], dir);
    git(["config", "user.email", "opscli@orgops.local"], dir);
    git(["config", "user.name", "OrgOps OpsCLI"], dir);
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "orgops-git-test" })}\n`);
    git(["add", "package.json"], dir);
    git(["commit", "-m", "init"], dir);

    // OpsCLI runtime/backup files must never be committed even on older checkouts with an outdated .gitignore.
    mkdirSync(join(dir, ".opscli-backups"), { recursive: true });
    mkdirSync(join(dir, ".orgops-runtime"), { recursive: true });
    writeFileSync(join(dir, ".opscli-backups", "upgrade-backup-1.tar.gz"), "secret-backup\n");
    writeFileSync(join(dir, ".opscli-toolchain.json"), '{"mode":"managed"}\n');
    writeFileSync(join(dir, ".orgops-start-api.ps1"), "Start-Process\n");
    writeFileSync(join(dir, ".orgops-api.log"), "log\n");
    writeFileSync(join(dir, ".orgops-runtime", "api.json"), '{"pid":1}\n');
    writeFileSync(join(dir, "opscli-windows.exe"), "bin\n");

    // Only runtime artifacts present => no checkpoint commit should be created.
    assert.equal(checkpointDirtyGitTree(dir), false);

    // Genuine user/agent file change => checkpoint commit created, excluding opscli artifacts.
    writeFileSync(join(dir, "agent-edit.txt"), "local agent change\n");
    const created = checkpointDirtyGitTree(dir);
    assert.equal(created, true);
    const log = git(["log", "-1", "--pretty=%s"], dir);
    assert.match(log, /opscli autosave before update/);
    const committedFiles = git(["show", "--name-only", "--pretty=format:", "HEAD"], dir);
    assert.match(committedFiles, /agent-edit\.txt/);
    assert.doesNotMatch(committedFiles, /\.opscli-backups|\.orgops-start-api\.ps1|\.opscli-toolchain\.json|opscli-windows\.exe/);
    const status = git(["status", "--porcelain"], dir);
    assert.equal(status.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSourceReady upgrades a shallow git checkout cleanly onto upstream commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "orgops-git-upgrade-"));
  const upstream = join(root, "upstream");
  const installDir = join(root, "install");
  const previousMock = process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  delete process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  try {
    mkdirSync(upstream, { recursive: true });
    git(["init", "-b", "main"], upstream);
    git(["config", "user.email", "dev@orgops.local"], upstream);
    git(["config", "user.name", "OrgOps Dev"], upstream);
    writeFileSync(join(upstream, "package.json"), `${JSON.stringify({ name: "orgops", version: "0.0.1" })}\n`);
    writeFileSync(join(upstream, "file.txt"), "v1\n");
    git(["add", "."], upstream);
    git(["commit", "-m", "v1"], upstream);

    // Clone with --depth 1 --branch main (same as opscli install).
    git(["clone", "--depth", "1", "--branch", "main", `file://${upstream}`, installDir], root);
    writeFileSync(join(installDir, ".env"), "ORGOPS_ADMIN_USER=admin\n");
    writeFileSync(join(installDir, ".orgops-start-api.ps1"), "old script\n");

    // Push a new commit upstream.
    writeFileSync(join(upstream, "package.json"), `${JSON.stringify({ name: "orgops", version: "0.0.2" })}\n`);
    writeFileSync(join(upstream, "file.txt"), "v2\n");
    git(["add", "."], upstream);
    git(["commit", "-m", "v2"], upstream);

    const mode = await ensureSourceReady({
      installDir,
      repoUrl: `file://${upstream}`,
      repoRef: "main",
      noGit: false,
    });
    assert.equal(mode, "git");
    assert.equal(readFileSync(join(installDir, "file.txt"), "utf-8").trim(), "v2");
    assert.equal(existsSync(join(installDir, ".env")), true);
    const log = git(["log", "-1", "--pretty=%s"], installDir);
    assert.equal(log.trim(), "v2", ".env and .orgops-start-api.ps1 must not trigger an autosave commit");
  } finally {
    if (previousMock !== undefined) process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = previousMock;
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureSourceReady supports archive smoke mode without creating .git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orgops-archive-"));
  const previous = process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
  process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = "1";
  try {
    const mode = await ensureSourceReady({
      installDir: dir,
      repoUrl: "https://github.com/camplight/orgops.git",
      repoRef: "main",
      noGit: true,
    });
    assert.equal(mode, "archive");
  } finally {
    if (previous === undefined) delete process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK;
    else process.env.ORGOPS_OPSCLI_INSTALL_SMOKE_MOCK = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
