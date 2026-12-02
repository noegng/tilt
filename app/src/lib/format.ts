const nf = (d: number) => new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

/** "$1,000.00", "-$12.40" */
export const usd = (x: number, d = 2) => `${x < 0 ? "-" : ""}$${nf(d).format(Math.abs(x))}`;
export const price = (x: number) => usd(x, x >= 1_000 ? 0 : x >= 10 ? 2 : 4);
export const pctBps = (bps: number) => `${nf(2).format(bps / 100)}%`;
export const lev = (x100: number) => `${nf(1).format(x100 / 100)}x`;
export const qty = (x: number, maxDecimals = 4) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals }).format(x);
export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export function clock(unix: number): string {
  return new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function countdown(secs: number): string {
  if (secs <= 0) return "now";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`;
  return `${m} min ${String(s).padStart(2, "0")} s`;
}

/** "10 min" on the demo network, "24 h" with real days. */
export function duration(secs: number): string {
  if (secs % 86_400 === 0) return `${secs / 86_400 === 1 ? "24 h" : `${secs / 86_400} days`}`;
  if (secs % 3600 === 0) return `${secs / 3600} h`;
  if (secs % 60 === 0) return `${secs / 60} min`;
  return `${secs} s`;
}

/** Signed percentage, e.g. "+0.012%" or "-23.4%". */
export const pctSigned = (x: number, decimals = 3) => {
  const r = Math.round(x * 10 ** decimals) / 10 ** decimals;
  if (r === 0) return "0%";
  return `${r > 0 ? "+" : ""}${new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: decimals }).format(r)}%`;
};
