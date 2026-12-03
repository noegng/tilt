import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Usage } from "../src/usage.ts";

describe("usage store", () => {
  test("counts visitors' wallets and signed mandates apart from our own runs", () => {
    const u = new Usage(null);
    u.wallet("A", "browser", 1);
    u.wallet("B", "browser", 2);
    u.wallet("E", "automated", 3);
    expect(u.waitingForMandate().sort()).toEqual(["A", "B", "E"]);
    u.mandate("A", 10);
    u.mandate("E", 11);
    u.mandate("A", 12); // counted once
    expect(u.waitingForMandate()).toEqual(["B"]);
    expect(u.summary()).toEqual({ visitors: { wallets: 2, mandates: 1 }, ours: { wallets: 1, mandates: 1 } });
  });

  test("survives a restart (and so a demo network reset)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "usage-")), "usage.json");
    const a = new Usage(path);
    a.wallet("A", "browser", 1);
    a.mandate("A", 2);
    expect(new Usage(path).summary().visitors).toEqual({ wallets: 1, mandates: 1 });
  });
});
