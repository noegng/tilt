import { address } from "@solana/kit";
import { afterEach, expect, it, vi } from "vitest";
import { prepareInQueue } from "../src/server.ts";
import type { Ops } from "../src/ops.ts";

const owner = address("11111111111111111111111111111111");
afterEach(() => vi.useRealTimers());

it("returns 503 for a queued request and skips it when capacity returns", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prepare = vi.fn<Ops["prepare"]>();
  const ops = { log: vi.fn(), serial: <T>(work: () => Promise<T>) => gate.then(work), prepare };
  const failed = expect(prepareInQueue(ops, owner, () => false)).rejects.toMatchObject({ status: 503 });
  await vi.advanceTimersByTimeAsync(15_000);
  await failed;
  release();
  await gate;
  expect(prepare).not.toHaveBeenCalled();
});

it("allows preparation already in progress to finish beyond the queue deadline", async () => {
  vi.useFakeTimers();
  const prepare = vi.fn<Ops["prepare"]>().mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 16_000));
    throw new Error("validator unavailable");
  });
  const ops = { log: vi.fn(), serial: <T>(work: () => Promise<T>) => Promise.resolve().then(work), prepare };
  const failed = expect(prepareInQueue(ops, owner, () => false)).rejects.toThrow("validator unavailable");
  await vi.advanceTimersByTimeAsync(16_000);
  await failed;
  expect(prepare).toHaveBeenCalledTimes(1);
});
