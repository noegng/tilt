// Real usage of the public demo, kept apart from our own test runs, and kept across
// demo network resets (its own file, not the per-genesis ops state).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type Client = "browser" | "automated";
type Data = { wallets: Record<string, { client: Client; at: number }>; mandates: Record<string, number> };
export type UsageSummary = { visitors: { wallets: number; mandates: number }; ours: { wallets: number; mandates: number } };

export class Usage {
  private data: Data = { wallets: {}, mandates: {} };
  private readonly pending = new Set<string>();
  private readonly path: string | null;

  constructor(path: string | null) {
    this.path = path;
    if (path && existsSync(path)) {
      try {
        this.data = JSON.parse(readFileSync(path, "utf8")) as Data;
      } catch {
        /* unreadable: start a new count rather than crash the demo */
      }
    }
    for (const owner of Object.keys(this.data.wallets)) {
      if (!(owner in this.data.mandates)) this.pending.add(owner);
    }
  }

  wallet(owner: string, client: Client, at: number): void {
    if (this.data.wallets[owner]) return;
    this.data.wallets[owner] = { client, at };
    this.pending.add(owner);
    this.save();
  }

  mandate(owner: string, at: number): void {
    if (this.data.mandates[owner] || !this.data.wallets[owner]) return;
    this.data.mandates[owner] = at;
    this.pending.delete(owner);
    this.save();
  }

  waitingForMandate(limit = 100): string[] {
    const batch: string[] = [];
    for (const owner of this.pending) {
      if (batch.length >= limit) break;
      batch.push(owner);
    }
    for (const owner of batch) {
      this.pending.delete(owner);
      this.pending.add(owner);
    }
    return batch;
  }

  summary(): UsageSummary {
    const s: UsageSummary = { visitors: { wallets: 0, mandates: 0 }, ours: { wallets: 0, mandates: 0 } };
    for (const [owner, w] of Object.entries(this.data.wallets)) {
      const k = w.client === "browser" ? s.visitors : s.ours;
      k.wallets += 1;
      if (this.data.mandates[owner]) k.mandates += 1;
    }
    return s;
  }

  private save(): void {
    if (!this.path) return;
    const temp = this.path + ".tmp";
    writeFileSync(temp, JSON.stringify(this.data));
    renameSync(temp, this.path);
  }
}
