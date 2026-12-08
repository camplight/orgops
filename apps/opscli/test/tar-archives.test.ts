import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as tar from "tar";
import { installSourceArchive } from "../src/lib/source.ts";
import { extractNodeTarball } from "../src/lib/toolchain.ts";
import { extractBundledOrgOps } from "../src/lib/bundle.ts";

// These tests pin the behavior opscli relies on from the `tar` package across
// major upgrades: gzip round-trips, `strip: 1`, file modes and symlinks.

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>) {
  // realpath: macOS tmpdir is a /var -> /private/var symlink and process.cwd() reports the real path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeTree(root: string, files: Record<string, string>) {
  for (const [relPath, contents] of Object.entries(files)) {
    const target = join(root, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
}

async function packDir(cwd: string, topLevel: string, archivePath: string) {
  await tar.c({ gzip: true, cwd, file: archivePath, portable: true }, [topLevel]);
}

test("installSourceArchive strips the GitHub top-level dir from a source tarball", () =>
  withTempDir("orgops-tar-source-", async (dir) => {
    const staging = join(dir, "staging");
    writeTree(staging, {
      "orgops-main/package.json": `${JSON.stringify({ name: "orgops" })}\n`,
      "orgops-main/apps/api/src/app.ts": "export {};\n",
    });
    const archivePath = join(dir, "orgops-main.tar.gz");
    await packDir(staging, "orgops-main", archivePath);

    const installDir = join(dir, "install");
    await installSourceArchive(archivePath, installDir);

    assert.equal(existsSync(join(installDir, "orgops-main")), false, "top-level dir must be stripped");
    assert.deepEqual(JSON.parse(readFileSync(join(installDir, "package.json"), "utf-8")), { name: "orgops" });
    assert.equal(readFileSync(join(installDir, "apps/api/src/app.ts"), "utf-8"), "export {};\n");
  }));

test("installSourceArchive upgrades an existing install in-place without losing mutable data", () =>
  withTempDir("orgops-tar-upgrade-", async (dir) => {
    const installDir = join(dir, "existing-orgops");
    writeTree(installDir, {
      "package.json": `${JSON.stringify({ name: "orgops", version: "0.0.1" })}\n`,
      "old-file.txt": "obsolete\n",
      ".env": "ORGOPS_ADMIN_USER=admin\nORGOPS_MASTER_KEY=secret\n",
      ".orgops-data/orgops.sqlite": "sqlite-bytes\n",
      "files/doc.txt": "uploaded\n",
      ".agent-runner-id": "runner-win-123\n",
      ".opscli-toolchain.json": '{"mode":"managed"}\n',
      ".opscli-backups/upgrade-backup-old.tar.gz": "backup\n",
    });

    const staging = join(dir, "staging");
    writeTree(staging, {
      "orgops-main/package.json": `${JSON.stringify({ name: "orgops", version: "0.0.2" })}\n`,
      "orgops-main/new-file.txt": "updated\n",
    });
    const archivePath = join(dir, "orgops-v2.tar.gz");
    await packDir(staging, "orgops-main", archivePath);

    await installSourceArchive(archivePath, installDir);

    assert.deepEqual(JSON.parse(readFileSync(join(installDir, "package.json"), "utf-8")), {
      name: "orgops",
      version: "0.0.2",
    });
    assert.equal(existsSync(join(installDir, "new-file.txt")), true);
    assert.equal(existsSync(join(installDir, "old-file.txt")), false);
    assert.equal(readFileSync(join(installDir, ".env"), "utf-8"), "ORGOPS_ADMIN_USER=admin\nORGOPS_MASTER_KEY=secret\n");
    assert.equal(readFileSync(join(installDir, ".orgops-data/orgops.sqlite"), "utf-8"), "sqlite-bytes\n");
    assert.equal(readFileSync(join(installDir, "files/doc.txt"), "utf-8"), "uploaded\n");
    assert.equal(readFileSync(join(installDir, ".agent-runner-id"), "utf-8"), "runner-win-123\n");
    assert.equal(readFileSync(join(installDir, ".opscli-toolchain.json"), "utf-8"), '{"mode":"managed"}\n');
    assert.equal(readFileSync(join(installDir, ".opscli-backups/upgrade-backup-old.tar.gz"), "utf-8"), "backup\n");
  }));

test(
  "extractNodeTarball strips the release dir and keeps executable bits and symlinks",
  { skip: process.platform === "win32" ? "managed Node uses Expand-Archive on Windows" : false },
  () =>
    withTempDir("orgops-tar-node-", async (dir) => {
      const staging = join(dir, "staging");
      const top = "node-v22.20.0-linux-x64";
      writeTree(staging, {
        [`${top}/bin/node`]: "#!/bin/sh\necho node\n",
        [`${top}/lib/node_modules/npm/bin/npm-cli.js`]: "#!/usr/bin/env node\n",
      });
      chmodSync(join(staging, top, "bin/node"), 0o755);
      symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(staging, top, "bin/npm"));
      const archivePath = join(dir, `${top}.tar.gz`);
      await tar.c({ gzip: true, cwd: staging, file: archivePath }, [top]);

      const rootDir = join(dir, "toolchain");
      mkdirSync(rootDir, { recursive: true });
      await extractNodeTarball(archivePath, rootDir);

      const nodePath = join(rootDir, "bin/node");
      assert.equal(statSync(nodePath).mode & 0o111, 0o111, "node binary must stay executable");
      const npmPath = join(rootDir, "bin/npm");
      assert.equal(lstatSync(npmPath).isSymbolicLink(), true, "bin/npm must stay a symlink");
      assert.equal(readlinkSync(npmPath), "../lib/node_modules/npm/bin/npm-cli.js");
      assert.equal(existsSync(npmPath), true, "bin/npm symlink must resolve");
    })
);

test("extractBundledOrgOps unpacks the bundled archive and honors force", () =>
  withTempDir("orgops-tar-bundle-", async (dir) => {
    const staging = join(dir, "staging");
    writeTree(staging, { "orgops/package.json": `${JSON.stringify({ name: "orgops-bundle" })}\n` });
    const workDir = join(dir, "work");
    const assetsDir = join(workDir, "apps/opscli/assets");
    mkdirSync(assetsDir, { recursive: true });
    await packDir(staging, "orgops", join(assetsDir, "orgops-bundle.tar.gz"));

    const previousCwd = process.cwd();
    process.chdir(workDir);
    try {
      const { extractedRoot } = await extractBundledOrgOps();
      assert.equal(resolve(extractedRoot), resolve(workDir, "orgops"));
      const packagePath = join(extractedRoot, "package.json");
      assert.deepEqual(JSON.parse(readFileSync(packagePath, "utf-8")), { name: "orgops-bundle" });

      writeFileSync(join(extractedRoot, "local-edit.txt"), "edited\n");
      await extractBundledOrgOps();
      assert.equal(existsSync(join(extractedRoot, "local-edit.txt")), true, "no re-extract without force");

      await extractBundledOrgOps({ force: true });
      assert.equal(existsSync(join(extractedRoot, "local-edit.txt")), false, "force re-extracts cleanly");
      assert.equal(existsSync(packagePath), true);
    } finally {
      process.chdir(previousCwd);
    }
  }));
