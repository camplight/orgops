import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStackLauncherShortcut,
  hasExistingStackLauncherShortcut,
  renderPosixStackLauncherScript,
  renderWindowsStackLauncherScript,
  renderWindowsStackVbs,
  resolvePreferredBrowser,
} from "../src/lib/browser.ts";

test("resolvePreferredBrowser follows Brave > Chrome > Edge > default on Windows", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
  };
  const brave = "C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
  const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

  assert.deepEqual(
    resolvePreferredBrowser({ platform: "win32", env, pathExists: (p) => [brave, chrome, edge].includes(p) }),
    { browser: "brave", executable: brave }
  );
  assert.deepEqual(
    resolvePreferredBrowser({ platform: "win32", env, pathExists: (p) => [chrome, edge].includes(p) }),
    { browser: "chrome", executable: chrome }
  );
  assert.deepEqual(
    resolvePreferredBrowser({ platform: "win32", env, pathExists: (p) => p === edge }),
    { browser: "edge", executable: edge }
  );
  assert.deepEqual(
    resolvePreferredBrowser({ platform: "win32", env, pathExists: () => false }),
    { browser: "default", executable: null }
  );
});

test("resolvePreferredBrowser follows Brave > Chrome > Edge > default on macOS and Linux", () => {
  const env = { HOME: "/Users/alice" };
  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "darwin",
      env,
      pathExists: (p) => p === "/Applications/Brave Browser.app" || p === "/Applications/Google Chrome.app",
    }),
    { browser: "brave", executable: "Brave Browser" }
  );
  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "darwin",
      env,
      pathExists: (p) => p === "/Applications/Google Chrome.app" || p === "/Applications/Microsoft Edge.app",
    }),
    { browser: "chrome", executable: "Google Chrome" }
  );
  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "darwin",
      env,
      pathExists: (p) => p === "/Users/alice/Applications/Microsoft Edge.app",
    }),
    { browser: "edge", executable: "Microsoft Edge" }
  );

  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "linux",
      env,
      commandExists: (cmd) => cmd === "brave-browser" || cmd === "google-chrome",
    }),
    { browser: "brave", executable: "brave-browser" }
  );
  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "linux",
      env,
      commandExists: (cmd) => cmd === "google-chrome" || cmd === "microsoft-edge",
    }),
    { browser: "chrome", executable: "google-chrome" }
  );
  assert.deepEqual(
    resolvePreferredBrowser({
      platform: "linux",
      env,
      commandExists: (cmd) => cmd === "microsoft-edge",
    }),
    { browser: "edge", executable: "microsoft-edge" }
  );
});

test("Windows stack launcher script uses managed Node toolchain and quotes spaced paths safely", () => {
  const ps = renderWindowsStackLauncherScript({
    installDir: "C:\\Users\\John Doe\\orgops",
    componentsCsv: "api,runner,admin-ui,user-ui",
    nodeCommand: "C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64\\node.exe",
    pathValue: "C:\\Users\\John Doe\\.orgops\\toolchains\\node-v22.20.0-win-x64;C:\\Windows\\System32",
  });
  assert.match(ps, /\$env:PATH = 'C:\\Users\\John Doe\\\.orgops\\toolchains\\node-v22\.20\.0-win-x64;/);
  assert.match(ps, /Set-Location -Path 'C:\\Users\\John Doe\\orgops'/);
  assert.match(ps, /& 'C:\\Users\\John Doe\\\.orgops\\toolchains\\node-v22\.20\.0-win-x64\\node\.exe' '--import' 'tsx' 'apps\/opscli\/src\/index\.ts' 'start' '--dir' 'C:\\Users\\John Doe\\orgops' '--components' 'api,runner,admin-ui,user-ui'/);

  const vbs = renderWindowsStackVbs("C:\\Users\\John Doe\\orgops\\.orgops-launch-stack.ps1");
  assert.match(vbs, /WScript\.Shell/);
  assert.match(vbs, /WindowStyle Hidden/);
  assert.match(vbs, /\.orgops-launch-stack\.ps1/);
  assert.match(vbs, /shell\.Run cmd, 0, False/);
});

test("POSIX stack launcher script pins managed Node toolchain and launches start", () => {
  const sh = renderPosixStackLauncherScript({
    installDir: "/Users/John Doe/orgops",
    componentsCsv: "api,runner,admin-ui,user-ui",
    nodeCommand: "/Users/John Doe/.orgops/toolchains/node-v22.20.0-darwin-arm64/bin/node",
    pathValue: "/Users/John Doe/.orgops/toolchains/node-v22.20.0-darwin-arm64/bin:/usr/bin:/bin",
  });
  assert.match(sh, /^#!\/bin\/sh/);
  assert.match(sh, /export PATH='\/Users\/John Doe\/\.orgops\/toolchains/);
  assert.match(sh, /cd '\/Users\/John Doe\/orgops'/);
  assert.match(sh, /apps\/opscli\/src\/index\.ts start --dir '\/Users\/John Doe\/orgops' --components 'api,runner,admin-ui,user-ui'/);
});

test("createStackLauncherShortcut creates a cross-platform desktop launcher and detects it", () => {
  const home = mkdtempSync(join(tmpdir(), "orgops-shortcut-home-"));
  const installDir = mkdtempSync(join(home, "install-"));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    assert.equal(hasExistingStackLauncherShortcut(installDir), false);
    const shortcutPath = createStackLauncherShortcut({
      installDir,
      componentsCsv: "api,runner,admin-ui,user-ui",
    });
    assert.equal(existsSync(shortcutPath), true);
    assert.equal(hasExistingStackLauncherShortcut(installDir), true);
    const contents = readFileSync(shortcutPath, "utf-8");
    assert.ok(contents.length > 0);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    rmSync(home, { recursive: true, force: true });
  }
});
