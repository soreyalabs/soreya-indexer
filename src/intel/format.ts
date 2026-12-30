import { formatUnits } from "viem";

/** Compact, honest number formatting: never rounds a non-zero value down to "0". */
export function fmtAmount(v: bigint | undefined, decimals = 18, digits = 2): string {
  if (v === undefined) return "–";
  if (v === 0n) return "0";
  const n = Number(formatUnits(v, decimals));
  return fmtNum(n, digits);
}

export function fmtNum(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return "–";
  const a = Math.abs(n);
  if (a === 0) return "0";
  if (a >= 1e12) return `${(n / 1e12).toFixed(digits)}T`;
  if (a >= 1e9) return `${(n / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(digits)}M`;
  if (a >= 1e4) return `${(n / 1e3).toFixed(digits)}K`;
  if (a >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: digits });
  if (a >= 1e-6) return n.toPrecision(3);
  return "<0.000001";
}

export const fmtPct = (x: number, digits = 2) => (x > 0 && x < 10 ** -digits / 100 ? `<${(10 ** -digits).toFixed(digits)}%` : `${(x * 100).toFixed(digits)}%`);

export const fmtInt = (n: number) => n.toLocaleString("en-US");

export function fmtAgo(ms: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function fmtSpan(sec: number) {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)} h`;
  return `${(sec / 86400).toFixed(1)} days`;
}

export const fmtUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
