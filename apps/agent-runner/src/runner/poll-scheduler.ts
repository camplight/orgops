// One active poll and at most one follow-up per agent. An unscoped poll
// covers every channel, including any narrower wakeups already queued.
export function createPollScheduler(
  poll: (name: string, channels?: Set<string>) => Promise<void>,
  onError: (name: string, error: unknown) => void,
) {
  const running = new Map<string, Promise<void>>();
  const pending = new Map<string, Set<string> | undefined>();
  let closed = false;

  async function run(name: string) {
    try {
      while (pending.has(name)) {
        const channels = pending.get(name);
        pending.delete(name);
        try {
          await poll(name, channels);
        } catch (error) {
          onError(name, error);
        }
      }
    } finally {
      running.delete(name);
    }
  }

  function schedule(name: string, channels?: Set<string>) {
    if (closed) return;
    if (!pending.has(name) || !channels) {
      pending.set(name, channels);
    } else {
      const queued = pending.get(name);
      if (queued) for (const id of channels) queued.add(id);
    }
    if (!running.has(name)) {
      running.set(name, Promise.resolve().then(() => run(name)));
    }
  }

  async function close() {
    closed = true;
    pending.clear();
    await Promise.all(running.values());
  }

  return { schedule, close };
}
