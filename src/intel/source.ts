/**
 * Provenance for every value the intel modules return. Framework-free so the same reports can feed
 * the UI, a future AI Studio prompt, or an onchain agent without re-labelling.
 *
 * - verified:    read directly from the chain over public JSON-RPC at a known block
 * - indexed:     taken from an indexer, by default SOREYA's own index of Transfer logs (derived from chain data, not re-proven)
 * - derived:     computed by SOREYA from verified or indexed inputs (the inputs are named in `basis`)
 * - unavailable: could not be measured; `reason` says why. Never replaced with an estimate.
 */
export type Provenance = "verified" | "indexed" | "derived" | "unavailable";

export type Fact<T> =
  | { status: "verified" | "indexed" | "derived"; value: T; basis?: string }
  | { status: "unavailable"; value?: undefined; reason: string };

export const verified = <T>(value: T, basis?: string): Fact<T> => ({ status: "verified", value, basis });
export const indexed = <T>(value: T, basis?: string): Fact<T> => ({ status: "indexed", value, basis });
export const derived = <T>(value: T, basis?: string): Fact<T> => ({ status: "derived", value, basis });
export const unavailable = <T = never>(reason: string): Fact<T> => ({ status: "unavailable", reason });

export const has = <T>(f: Fact<T> | undefined): f is Extract<Fact<T>, { value: T }> => !!f && f.status !== "unavailable";

export const PROVENANCE_LABEL: Record<Provenance, string> = {
  verified: "Verified · RPC",
  indexed: "Indexed",
  derived: "Derived",
  unavailable: "Unavailable",
};

export const PROVENANCE_HELP: Record<Provenance, string> = {
  verified: "Read directly from X Layer over public JSON-RPC.",
  indexed: "From SOREYA's own index of X Layer Transfer logs, read over public RPC. Built from chain data; how much history it covers is noted with each value.",
  derived: "Calculated by SOREYA from verified or indexed inputs.",
  unavailable: "Could not be measured. SOREYA shows the reason instead of an estimate.",
};
