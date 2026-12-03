import { describe, expect, test } from "vitest";
import { Ops } from "../src/ops.ts";

// A chain where every fixture account already exists: what an interrupted seeding leaves behind.
const chain = { exists: async () => true } as never;
const quiet = () => {};

describe("seeding is only 'done' once it finished", () => {
  test("accounts alone (seeding cut off half-way) do not count as seeded", async () => {
    const ops = new Ops(chain, {} as never, null, quiet);
    ops.state.genesisHash = "g";
    expect(await ops.isSeeded()).toBe(false);
  });
  test("a seeding that ran to the end on this genesis counts", async () => {
    const ops = new Ops(chain, {} as never, null, quiet);
    ops.state.genesisHash = "g";
    ops.state.seededGenesis = "g";
    expect(await ops.isSeeded()).toBe(true);
  });
});
