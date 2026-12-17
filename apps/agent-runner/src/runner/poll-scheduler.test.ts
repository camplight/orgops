import { expect, it, vi } from "vitest";
import { createPollScheduler } from "./poll-scheduler";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

it("dispatches another agent's socket wakeup while wrapped startup is blocked", async () => {
  const startup = gate();
  const healthy = gate();
  const poll = vi.fn(async (name: string) => {
    if (name === "wrapped") await startup.wait;
    else healthy.release();
  });
  const scheduler = createPollScheduler(poll, vi.fn());
  scheduler.schedule("wrapped");
  await Promise.resolve();
  scheduler.schedule("wrapped", new Set(["a"]));
  scheduler.schedule("healthy", new Set(["b"]));
  await healthy.wait;
  expect(poll.mock.calls).toEqual([["wrapped", undefined], ["healthy", new Set(["b"])]]);
  startup.release();
  await scheduler.close();
  expect(poll).toHaveBeenCalledTimes(2);
});

it.each([true, false])("coalesces wakeups after a failed poll (full refresh: %s)", async (full) => {
  const startup = gate();
  const followUp = gate();
  const onError = vi.fn();
  const poll = vi.fn()
    .mockImplementationOnce(async () => {
      await startup.wait;
      throw new Error("timeout");
    })
    .mockImplementationOnce(followUp.release);
  const scheduler = createPollScheduler(poll, onError);
  scheduler.schedule("agent");
  await Promise.resolve();
  scheduler.schedule("agent", new Set(["a"]));
  if (full) scheduler.schedule("agent");
  scheduler.schedule("agent", new Set(["a", "b"]));
  expect(poll).toHaveBeenCalledTimes(1);
  startup.release();
  await followUp.wait;
  await scheduler.close();
  expect(onError).toHaveBeenCalledWith("agent", expect.any(Error));
  expect(poll).toHaveBeenCalledTimes(2);
  expect(poll).toHaveBeenLastCalledWith("agent", full ? undefined : new Set(["a", "b"]));
});
