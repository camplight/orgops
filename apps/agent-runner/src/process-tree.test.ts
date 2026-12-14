import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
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
  // A shell that is still starting creates its child after taskkill has listed the tree.
  it.each([0, 50, 1500])(
    "leaves nothing running when a command is stopped %i ms after it starts",
    async (delayMs) => {
      const marker = `orgops-tree-${randomUUID()}`;
      const shell = getShellLaunch(`sleep 30 # ${marker}`);
      const child = spawn(shell.command, shell.args, { stdio: "ignore", windowsHide: true });
      trackProcessTree(child);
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
    },
    30_000,
  );
});
