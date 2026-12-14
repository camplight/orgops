import { spawnSync, type ChildProcess } from "node:child_process";

// A tree this young may still be starting: a shell can create its child after taskkill has
// listed the tree, and that child then outlives it.
const YOUNG_TREE_MS = 5000;
const SWEEP_ROUNDS = 3;
const startedAt = new WeakMap<ChildProcess, number>();

/** Call right after spawning a process that `killWindowsProcessTree` may have to stop. */
export function trackProcessTree(child: ChildProcess) {
  if (process.platform === "win32") startedAt.set(child, Date.now());
}

/**
 * Ends processes that were created under the given, already ended, processes after taskkill
 * looked. Runs while the caller still holds the root's handle, so its pid cannot be in use by
 * another process; `since` keeps unrelated older processes out for the other pids.
 */
function sweepOrphans(parentPids: number[], since: number) {
  const script = [
    `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${since}).LocalDateTime`,
    `$parents = @(${parentPids.join(",")})`,
    `for ($i = 0; $i -lt ${SWEEP_ROUNDS} -and $parents.Count -gt 0; $i++) {`,
    "  $kids = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate |",
    "    Where-Object { $parents -contains $_.ParentProcessId -and $_.CreationDate -ge $since } |",
    "    ForEach-Object { $_.ProcessId })",
    "  foreach ($kid in $kids) { taskkill /pid $kid /T /F *> $null }",
    "  $parents = $kids",
    "}",
  ].join("\n");
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 10_000,
  });
}

/**
 * Windows has no process groups to signal, and killing a shell there leaves the processes it
 * started running. taskkill ends the process and everything below it, always by force.
 */
export function killWindowsProcessTree(child: ChildProcess): boolean {
  if (process.platform !== "win32" || !child.pid) return false;
  const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  const started = startedAt.get(child);
  if (started !== undefined && (result.status !== 0 || Date.now() - started < YOUNG_TREE_MS)) {
    const named = `${result.stdout ?? ""}${result.stderr ?? ""}`.matchAll(/PID (\d+)/g);
    const pids = new Set([child.pid, ...[...named].map((match) => Number(match[1]))]);
    // One second of slack: the start time was taken just after the process was created.
    sweepOrphans([...pids], started - 1000);
  }
  return result.status === 0;
}
