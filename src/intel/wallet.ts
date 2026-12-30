import { erc20Abi, getAddress, type Address } from "viem";
import { readCode, readProxy, type ProxyInfo } from "./bytecode.js";
import { multiRead, val, type IntelContext } from "./client.js";
import { bs, type BsTransfer, type BsTx } from "./indexer.js";
import { derived, has, indexed, unavailable, verified, type Fact } from "./source.js";

// ───────────────────────── profile ─────────────────────────

export type WalletProfile = {
  address: Address;
  block: bigint;
  kind: Fact<"eoa" | "contract" | "delegated">;
  ethBalance: Fact<bigint>;
  nonce: Fact<number>;
  proxy: Fact<ProxyInfo | null>;
  label: Fact<string | null>;
  flagged: Fact<boolean>;
  indexedTxCount: Fact<number>;
  indexedTransferCount: Fact<number>;
};

export async function readWalletProfile(c: IntelContext, address: Address): Promise<WalletProfile> {
  const a = getAddress(address);
  const block = await c.client.getBlockNumber();
  const [code, bal, nonce, info, tabs] = await Promise.all([
    readCode(c, a, block),
    c.client.getBalance({ address: a, blockNumber: block }).then(verified).catch(() => unavailable<bigint>("RPC did not return a balance")),
    c.client.getTransactionCount({ address: a, blockNumber: block }).then((n) => verified(n, "Account nonce: transactions sent from this address")).catch(() => unavailable<number>("RPC did not return a nonce")),
    bs.address(c, a),
    bs.tabCounters(c, a),
  ]);
  const hex = has(code) ? code.value : undefined;
  // EIP-7702: an EOA delegating to code carries the 0xef0100 designator.
  const kind: WalletProfile["kind"] = hex === undefined ? unavailable("Bytecode unreadable") : hex === "0x" ? verified("eoa") : hex.startsWith("0xef0100") ? verified("delegated") : verified("contract");
  const proxy = hex && hex !== "0x" && !hex.startsWith("0xef0100") ? await readProxy(c, a, hex, block).then(verified).catch(() => unavailable<ProxyInfo>("Proxy slots unreadable")) : verified(null);
  return {
    address: a,
    block,
    kind,
    ethBalance: bal,
    nonce,
    proxy,
    label: info ? indexed(info.name ?? null) : unavailable("Not available from the indexer"),
    flagged: info ? indexed(!!info.is_scam || info.reputation === "scam") : unavailable("Not available from the indexer"),
    indexedTxCount: tabs?.transactions_count !== undefined ? indexed(tabs.transactions_count, "Indexer tab counter (may be capped or lagging)") : unavailable(tabs?.coverage ? "SOREYA indexes only transactions that moved an ERC-20 token, so it has no full transaction count" : "Indexer has no counter"),
    indexedTransferCount: tabs?.token_transfers_count !== undefined ? indexed(tabs.token_transfers_count, tabs.coverage?.note) : unavailable(tabs?.coverage?.note ?? "Indexer has no counter"),
  };
}

// ───────────────────────── holdings ─────────────────────────

export type Holding = { token: Address; symbol: string | null; name: string | null; decimals: number; balance: bigint; verified: boolean; holders: number | null; reputation: string | null };

/** ERC-20 holdings discovered by the indexer, each balance re-read over RPC. NFTs are excluded. */
export async function readHoldings(c: IntelContext, a: Address, block: bigint): Promise<Fact<Holding[]>> {
  const res = await bs.tokenBalances(c, a);
  if (!res) return unavailable("Indexer unreachable, so token holdings cannot be discovered");
  if (res.coverage && res.coverage.from === null) return unavailable(res.coverage.note);
  const erc20 = res.items.filter((t) => t.token.type === "ERC-20");
  const r = await multiRead(c, erc20.map((t) => ({ address: getAddress(t.token.address_hash), abi: erc20Abi, functionName: "balanceOf", args: [a] })), block);
  const out = erc20
    .map((t, i): Holding => {
      const v = val<bigint>(r[i]);
      return { token: getAddress(t.token.address_hash), symbol: t.token.symbol, name: t.token.name, decimals: Number(t.token.decimals ?? 18), balance: v ?? BigInt(t.value), verified: v !== undefined, holders: t.token.holders_count ? Number(t.token.holders_count) : null, reputation: t.token.reputation ?? null };
    })
    .filter((h) => h.balance > 0n);
  return verified(out, `Indexer discovery, balances re-read via balanceOf${res.coverage ? `. Tokens found in the indexed range only. ${res.coverage.note}` : ""}`);
}

// ───────────────────────── activity ─────────────────────────

export type Counterparty = { address: string; name: string | null; isContract: boolean; txs: number; out: number; in: number; ethOut: bigint; ethIn: bigint };
export type Activity = {
  sample: number;
  complete: boolean;
  first: number | null;
  last: number | null;
  sent: number;
  received: number;
  failed: number;
  contractCalls: number;
  deployments: number;
  feesPaid: bigint;
  ethOut: bigint;
  ethIn: bigint;
  /** Transactions per UTC day, keyed YYYY-MM-DD. */
  days: Record<string, number>;
  /** Transactions per UTC hour 0..23. */
  hours: number[];
  methods: { method: string; count: number }[];
  counterparties: Counterparty[];
};
export type ActivityReport = { txs: Fact<BsTx[]>; activity: Fact<Activity>; transfers: Fact<BsTransfer[]> };

export function analyze(me: string, txs: BsTx[], complete: boolean): Activity {
  const m = me.toLowerCase();
  const days: Record<string, number> = {};
  const hours = Array(24).fill(0) as number[];
  const methods = new Map<string, number>();
  const cps = new Map<string, Counterparty>();
  const a: Activity = { sample: txs.length, complete, first: null, last: null, sent: 0, received: 0, failed: 0, contractCalls: 0, deployments: 0, feesPaid: 0n, ethOut: 0n, ethIn: 0n, days, hours, methods: [], counterparties: [] };
  for (const t of txs) {
    const ts = Date.parse(t.timestamp);
    if (Number.isFinite(ts)) {
      a.first = a.first === null ? ts : Math.min(a.first, ts);
      a.last = a.last === null ? ts : Math.max(a.last, ts);
      const d = new Date(ts);
      const key = d.toISOString().slice(0, 10);
      days[key] = (days[key] ?? 0) + 1;
      hours[d.getUTCHours()]++;
    }
    const out = t.from?.hash?.toLowerCase() === m;
    const value = BigInt(t.value ?? "0");
    if (out) {
      a.sent++;
      a.ethOut += value;
      a.feesPaid += BigInt(t.fee?.value ?? "0");
    } else {
      a.received++;
      a.ethIn += value;
    }
    if (t.status === "error" || (t.result && t.result !== "success")) a.failed++;
    if (t.created_contract) a.deployments++;
    if (t.to?.is_contract) a.contractCalls++;
    const method = t.method ?? (value > 0n ? "transfer OKB" : "unknown");
    methods.set(method, (methods.get(method) ?? 0) + 1);
    const other = out ? (t.to ?? t.created_contract) : t.from;
    if (!other?.hash) continue;
    const k = other.hash.toLowerCase();
    const cp = cps.get(k) ?? { address: getAddress(other.hash), name: other.name ?? null, isContract: !!other.is_contract || !!t.created_contract, txs: 0, out: 0, in: 0, ethOut: 0n, ethIn: 0n };
    cp.txs++;
    if (out) {
      cp.out++;
      cp.ethOut += value;
    } else {
      cp.in++;
      cp.ethIn += value;
    }
    cps.set(k, cp);
  }
  a.methods = [...methods.entries()].map(([method, count]) => ({ method, count })).sort((x, y) => y.count - x.count);
  a.counterparties = [...cps.values()].sort((x, y) => y.txs - x.txs);
  return a;
}

export async function readActivity(c: IntelContext, a: Address, pages = 4): Promise<ActivityReport> {
  const [txs, tr] = await Promise.all([bs.txs(c, a, pages), bs.addressTransfers(c, a)]);
  if (!txs) return { txs: unavailable("Indexer unreachable; RPC alone cannot list an address's history"), activity: unavailable("Needs indexed transaction history"), transfers: tr ? indexed(tr.items) : unavailable("Indexer unreachable") };
  return {
    txs: indexed(txs.items, `Latest ${txs.items.length} indexed transactions${txs.coverage ? `. ${txs.coverage.note}` : ""}`),
    activity: derived(analyze(a, txs.items, txs.complete), `${txs.items.length} indexed transactions${txs.complete ? " (full indexed history)" : " (most recent only)"}${txs.coverage ? `. ${txs.coverage.note}` : ""}`),
    transfers: tr ? indexed(tr.items, tr.coverage?.note) : unavailable("Indexer unreachable"),
  };
}

/** One-shot report for non-UI consumers (AI Studio, agents). */
export async function analyzeWallet(c: IntelContext, address: Address) {
  const profile = await readWalletProfile(c, address);
  const [holdings, activity] = await Promise.all([readHoldings(c, profile.address, profile.block), readActivity(c, profile.address)]);
  return { profile, holdings, ...activity };
}
