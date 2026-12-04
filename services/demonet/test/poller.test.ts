import { afterEach, expect, it, vi } from "vitest";
import { startPoller } from "../src/poller.ts";

afterEach(() => vi.useRealTimers());

it("maintains two independent cadences and resumes after a rejected tick", async () => {
  vi.useFakeTimers();
  const keeper = vi.fn(async () => {});
  const price = vi.fn(async () => {}).mockRejectedValueOnce(new Error("feed unavailable"));
  const onError = vi.fn();
  startPoller(30, keeper, onError);
  startPoller(10, price, onError);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(keeper).toHaveBeenCalledTimes(4);
  expect(price).toHaveBeenCalledTimes(12);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(2);
});
