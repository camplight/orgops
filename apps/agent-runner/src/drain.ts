import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { ChannelLoopManager, InFlightBatch } from "./channel-loop";
import { getRecoverableEventTypes, handoffOf } from "./orphaned-turns";
import type { Agent, Event } from "./types";

const MARKER_FILES = { draining: "runner-draining", drained: "runner-drained" } as const;
const DEFAULT_SETTLE_MS = 3_000;

let draining = false;
const deferred = new Map<string, { agent: Agent; trigger: Event }>();

export function drainDir(): string {
  return (
    process.env.ORGOPS_RUNNER_DRAIN_DIR ||
    resolve(process.env.ORGOPS_PROJECT_ROOT ?? process.cwd(), ".orgops-data")
  );
}

export function writeDrainMarker(kind: "draining" | "drained"): void {
  if (kind === "draining") draining = true;
  const dir = drainDir();
  const file = join(dir, MARKER_FILES[kind]);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, hostname());
    renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.error(`runner.drain.marker_write_failed ${file}`, error);
  }
}

export function clearDrainMarkers(): void {
  draining = false;
  deferred.clear();
  for (const name of Object.values(MARKER_FILES)) {
    try {
      rmSync(join(drainDir(), name), { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function isRunnerDraining(): boolean {
  return draining;
}

export function deferForRestart(agent: Agent, trigger: Event): void {
  deferred.set(trigger.id, { agent, trigger });
}

export type DrainDeps = {
  loops: Pick<ChannelLoopManager, "awaitIdle" | "inFlightBatches">;
  onDeadlineCut?: (inFlightBatches: InFlightBatch[]) => Promise<void> | void;
  resend?: (agent: Agent, trigger: Event) => Promise<void>;
  recoverableTypes?: Set<string>;
};

async function resendAll(
  deps: DrainDeps,
  turns: Array<{ agent: Agent; trigger: Event | undefined }>,
  sent: Set<string>,
): Promise<void> {
  if (!deps.resend) return;
  for (const { agent, trigger } of turns) {
    if (!trigger || sent.has(trigger.id)) continue;
    sent.add(trigger.id);
    try {
      await deps.resend(agent, trigger);
    } catch (error) {
      console.error(`runner.drain.resend_failed ${trigger.id}`, error);
    }
  }
}

/**
 * Waits up to `drainMs` for in-flight turns to finish naturally on shutdown.
 * Past the deadline, cuts remaining turns, runs plugin drain hooks, and re-sends
 * recoverable triggers idempotently so the next runner instance resumes them cleanly.
 */
export async function drainRunner(
  deps: DrainDeps,
  opts: { drainMs: number; settleMs?: number; startedAt?: number },
): Promise<{ idleBeforeDeadline: boolean; cutCount: number }> {
  const recoverableTypes = deps.recoverableTypes ?? getRecoverableEventTypes();
  const deferredTurns = () => [...deferred.values()];
  const sent = new Set<string>();
  writeDrainMarker("draining");
  try {
    const deadline = (opts.startedAt ?? Date.now()) + Math.max(0, opts.drainMs);
    if (await deps.loops.awaitIdle(deadline)) {
      await resendAll(deps, deferredTurns(), sent);
      return { idleBeforeDeadline: true, cutCount: 0 };
    }
    const cut = deps.loops.inFlightBatches();
    console.warn(`runner.drain.deadline cutting ${cut.length} turn(s)`);
    if (deps.onDeadlineCut) {
      await deps.onDeadlineCut(cut);
    }
    await resendAll(
      deps,
      [
        ...cut.map((batch) => ({
          agent: batch.agent,
          trigger: handoffOf(batch.events, recoverableTypes),
        })),
        ...deferredTurns(),
      ],
      sent,
    );
    const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
    if (settleMs > 0) {
      await deps.loops.awaitIdle(Date.now() + settleMs);
    }
    await resendAll(deps, deferredTurns(), sent);
    return { idleBeforeDeadline: false, cutCount: cut.length };
  } finally {
    writeDrainMarker("drained");
  }
}
