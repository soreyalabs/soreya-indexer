import type { IntelContext } from "./client.js";

/**
 * Minimal typed client for a Blockscout v2 style API: SOREYA's own indexer by default. Returns null on any failure;
 * callers mark data unavailable. SOREYA's answers add `coverage`: which blocks are indexed and whether history is complete.
 */
export type Coverage = { from: string | null; to: string | null; complete: boolean; capped: boolean; percent: number; note: string };

export type BsAddressRef = { hash: string; is_contract?: boolean; name?: string | null; is_verified?: boolean; is_scam?: boolean };
export type BsHolder = { address: BsAddressRef; value: string };
export type BsTokenInfo = { address_hash: string; name: string | null; symbol: string | null; decimals: string | null; holders_count: string | null; total_supply: string | null; type: string; reputation?: string };
export type BsTransfer = {
  transaction_hash: string;
  timestamp: string;
  block_number: number;
  from: BsAddressRef;
  to: BsAddressRef;
  total: { value?: string; decimals?: string | null } | null;
  method: string | null;
  type: string;
  token: BsTokenInfo;
};
export type BsTx = {
  hash: string;
  timestamp: string;
  block_number: number;
  from: BsAddressRef;
  to: BsAddressRef | null;
  value: string;
  fee: { value: string } | null;
  status: "ok" | "error" | null;
  method: string | null;
  result: string;
  transaction_types?: string[];
  created_contract?: BsAddressRef | null;
};
export type BsAddress = {
  hash: string;
  is_contract: boolean;
  is_verified?: boolean;
  name?: string | null;
  is_scam?: boolean;
  reputation?: string;
  creator_address_hash?: string | null;
  creation_transaction_hash?: string | null;
  proxy_type?: string | null;
  implementations?: { address_hash: string; name?: string | null }[];
  coin_balance?: string | null;
  block_number_balance_updated_at?: number | null;
  token?: BsTokenInfo | null;
};
export type BsContract = { is_verified?: boolean; is_fully_verified?: boolean; name?: string | null; compiler_version?: string | null; verified_at?: string | null; license_type?: string | null; optimization_enabled?: boolean };
export type BsTokenBalance = { token: BsTokenInfo; value: string; token_id: string | null };
export type Page<T> = { items: T[]; next_page_params: Record<string, string | number> | null; coverage?: Coverage; unavailable?: string };

async function get<T>(c: IntelContext, path: string, params?: Record<string, string | number>): Promise<T | null> {
  if (!c.indexer) return null;
  const qs = params ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : "";
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const r = await fetch(`${c.indexer}${path}${qs}`, { signal: ctrl.signal, headers: { accept: "application/json" } });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Follows next_page_params up to `pages` pages. */
async function pages<T>(c: IntelContext, path: string, max: number): Promise<{ items: T[]; complete: boolean; coverage?: Coverage } | null> {
  const items: T[] = [];
  let params: Record<string, string | number> | undefined;
  let coverage: Coverage | undefined;
  for (let i = 0; i < max; i++) {
    const p = await get<Page<T>>(c, path, params);
    if (!p) return i === 0 ? null : { items, complete: false, coverage };
    coverage ??= p.coverage;
    items.push(...p.items);
    // "Complete" means the whole history, so a partial index never counts as complete.
    if (!p.next_page_params) return { items, complete: !coverage || coverage.complete, coverage };
    params = p.next_page_params;
  }
  return { items, complete: false, coverage };
}

export const bs = {
  address: (c: IntelContext, a: string) => get<BsAddress>(c, `/addresses/${a}`),
  tabCounters: (c: IntelContext, a: string) => get<Record<string, number> & { coverage?: Coverage }>(c, `/addresses/${a}/tabs-counters`),
  contract: (c: IntelContext, a: string) => get<BsContract>(c, `/smart-contracts/${a}`),
  token: (c: IntelContext, a: string) => get<BsTokenInfo>(c, `/tokens/${a}`),
  tokenCounters: (c: IntelContext, a: string) => get<{ token_holders_count?: string | null; transfers_count?: string; coverage?: Coverage }>(c, `/tokens/${a}/counters`),
  holders: (c: IntelContext, a: string) => get<Page<BsHolder>>(c, `/tokens/${a}/holders`),
  tokenTransfers: (c: IntelContext, a: string) => get<Page<BsTransfer>>(c, `/tokens/${a}/transfers`),
  tokenBalances: (c: IntelContext, a: string) =>
    get<BsTokenBalance[] | { items: BsTokenBalance[]; coverage?: Coverage }>(c, `/addresses/${a}/token-balances`).then((r) => (r === null ? null : Array.isArray(r) ? { items: r, coverage: undefined } : r)),
  txs: (c: IntelContext, a: string, max = 4) => pages<BsTx>(c, `/addresses/${a}/transactions`, max),
  addressTransfers: (c: IntelContext, a: string) => get<Page<BsTransfer>>(c, `/addresses/${a}/token-transfers`),
};
