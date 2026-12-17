import { execFile, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import type { Job } from "@seydx/win-job";

const require = createRequire(import.meta.url);
const jobs = new WeakMap<ChildProcess, Job>();
const stopping = new WeakSet<ChildProcess>();

/** Assign immediately after spawn: only descendants created after assignment inherit the job. */
export function trackProcessTree(child: ChildProcess): boolean {
  if (process.platform !== "win32" || !child.pid) return false;
  let job: Job | undefined;
  try {
    const binding: typeof import("@seydx/win-job") = require("@seydx/win-job");
    // A successful shell exit is not a request to stop its background processes.
    job = new binding.Job({ killOnClose: false });
    job.assign(child.pid);
  } catch {
    job?.close();
    return false;
  }
  jobs.set(child, job);
  child.once("close", () => {
    jobs.delete(child);
    job.close();
  });
  return true;
}

/** Returns whether a tree stop was requested; callers observe completion via child exit. */
export function killWindowsProcessTree(child: ChildProcess): boolean {
  if (process.platform !== "win32" || !child.pid) return false;
  const job = jobs.get(child);
  if (job) {
    try {
      job.terminate();
      return true;
    } catch {
      // Fall back to the OS utility if the host restricts job control.
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return false;
  if (stopping.has(child)) return true;
  stopping.add(child);
  execFile("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], {
    windowsHide: true, timeout: 1500,
  }, (error) => {
    stopping.delete(child);
    if (error && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
    }
  });
  return true;
}
