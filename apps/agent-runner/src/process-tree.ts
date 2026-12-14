import { spawnSync } from "node:child_process";

/**
 * Windows has no process groups to signal, and killing a shell there leaves the processes it
 * started running. taskkill ends the process and everything below it, always by force.
 */
export function killWindowsProcessTree(pid: number): boolean {
  if (process.platform !== "win32") return false;
  const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 5000,
  });
  return result.status === 0;
}
