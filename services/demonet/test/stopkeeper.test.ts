import { describe, expect, test } from "vitest";
import { needsCrank } from "../src/stopkeeper.ts";

const long = { long: true, triggerUsd: 98, trailBps: 0, peakUsd: 100 };
const short = { long: false, triggerUsd: 102, trailBps: 0, peakUsd: 100 };

describe("the keeper only sends a crank when it changes something", () => {
  test("fixed stop: only at (or a hair before) the trigger", () => {
    expect(needsCrank(long, 99)).toBe(false);
    expect(needsCrank(long, 98.1)).toBe(true);
    expect(needsCrank(long, 97)).toBe(true);
    expect(needsCrank(short, 101)).toBe(false);
    expect(needsCrank(short, 102.5)).toBe(true);
  });
  test("trailing stop: when the price made a new best that moves the stop", () => {
    const trail = { ...long, trailBps: 200 }; // 2 % → candidate at 100 is 98: no move
    expect(needsCrank(trail, 100)).toBe(false);
    expect(needsCrank(trail, 101)).toBe(true); // 101 × 0.98 = 98.98 > 98
    const strail = { ...short, trailBps: 200 };
    expect(needsCrank(strail, 100)).toBe(false);
    expect(needsCrank(strail, 99)).toBe(true); // 99 × 1.02 = 100.98 < 102
  });
});

describe("take-profit, trailing from 1R, limit orders", () => {
  test("take-profit: cranked when the price reaches it (a hair before is fine)", () => {
    const tp = { ...long, tpUsd: 104 };
    expect(needsCrank(tp, 103)).toBe(false);
    expect(needsCrank(tp, 103.9)).toBe(true);
    expect(needsCrank({ ...short, tpUsd: 96 }, 96.1)).toBe(true);
    expect(needsCrank({ ...short, tpUsd: 96 }, 97)).toBe(false);
  });
  test("trailing waits for its activation price, then the crank activates it", () => {
    const wait = { ...long, trailBps: 100, activateUsd: 102 };
    expect(needsCrank(wait, 101.5)).toBe(false); // trailing would move, but not before 1R
    expect(needsCrank(wait, 102)).toBe(true);
    expect(needsCrank({ ...short, trailBps: 100, activateUsd: 98 }, 98.5)).toBe(false);
    expect(needsCrank({ ...short, trailBps: 100, activateUsd: 98 }, 97.9)).toBe(true);
  });
  test("a limit buy is cranked at or under its limit, a sell at or above", async () => {
    const { orderReached } = await import("../src/stopkeeper.ts");
    expect(orderReached({ long: true, limitUsd: 100 }, 100.1)).toBe(false);
    expect(orderReached({ long: true, limitUsd: 100 }, 100)).toBe(true);
    expect(orderReached({ long: false, limitUsd: 100 }, 99.9)).toBe(false);
    expect(orderReached({ long: false, limitUsd: 100 }, 100.2)).toBe(true);
  });
});
