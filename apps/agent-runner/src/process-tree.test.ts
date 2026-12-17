import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { killWindowsProcessTree, trackProcessTree } from "./process-tree";
import { getShellLaunch } from "./tools/shell-launch";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Process ids whose command line holds the marker. */
function processesWith(marker: string): number[] {
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -ne 'powershell.exe' -and $_.CommandLine -like '*${marker}*' } | ForEach-Object { $_.ProcessId }`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return out.split(/\s+/).filter(Boolean).map(Number);
}

describe.skipIf(process.platform !== "win32")("killWindowsProcessTree", () => {
  it("terminates a confirmed descendant but leaves a separate job alive", async () => {
    const wait = "setInterval(() => {}, 1000)";
    const parent = spawn(process.execPath, ["-e", `
      process.once("message", () => {
        const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(wait)}]);
        process.send(child.pid);
      });
    `], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const sibling = spawn(process.execPath, ["-e", wait]);
    let pid: number | undefined;
    try {
      expect(trackProcessTree(parent)).toBe(true);
      expect(trackProcessTree(sibling)).toBe(true);
      const ready = once(parent, "message");
      parent.send("start");
      [pid] = await ready;
      expect(process.kill(pid!, 0)).toBe(true);
      expect(killWindowsProcessTree(parent)).toBe(true);
      await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), { timeout: 5000 });
      expect(process.kill(sibling.pid!, 0)).toBe(true);
    } finally {
      parent.kill();
      sibling.kill();
      if (pid) {
        try { process.kill(pid); } catch { /* Already gone. */ }
      }
    }
  }, 15000);

  // A shell that is still starting creates its child after taskkill has listed the tree.
  it.each([0, 50, 1500])(
    "leaves nothing running when a command is stopped %i ms after it starts",
    async (delayMs) => {
      const marker = `orgops-tree-${randomUUID()}`;
      const shell = getShellLaunch(`sleep 30 # ${marker}`);
      const child = spawn(shell.command, shell.args, { stdio: "ignore", windowsHide: true });
      const assigned = trackProcessTree(child);
      await sleep(delayMs);
      killWindowsProcessTree(child);
      await sleep(1000);
      const survivors = processesWith(marker);
      for (const pid of survivors) {
        try {
          process.kill(pid);
        } catch {
          // Already gone.
        }
      }
      expect(survivors).toEqual([]);
      expect(assigned).toBe(true);
    },
    30_000,
  );
});
