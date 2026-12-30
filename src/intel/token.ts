import { erc20Abi, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { capabilitiesIn, pushedSelectors, readCode, readProxy, type CapabilityId, type ProxyInfo } from "./bytecode.js";
import { multiRead, val, type IntelContext } from "./client.js";
import { bs, type BsTransfer } from "./indexer.js";
import { derived, has, indexed, unavailable, verified, type Fact } from "./source.js";

const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;
const OWNABLE = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;
const PAIR = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
  { type: "function", name: "liquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
  { type: "function", name: "slot0", stateMutability: "view", inputs: [], outputs: [{ type: "uint160" }, { type: "int24" }, { type: "uint16" }, { type: "uint16" }, { type: "uint16" }, { type: "uint8" }, { type: "bool" }] },
] as const;

// ───────────────────────── identity ─────────────────────────

export type TokenIdentity = {
  address: Address;
  block: bigint;
  code: Fact<Hex>;
  isContract: boolean;
  isErc20: boolean;
  name: Fact<string>;
  symbol: Fact<string>;
  decimals: Fact<number>;
  totalSupply: Fact<bigint>;
  holderCount: Fact<number>;
  transferCount: Fact<number>;
  reputation: Fact<string>;
};

export async function readTokenIdentity(c: IntelContext, address: Address): Promise<TokenIdentity> {
  const a = getAddress(address);
  const block = await c.client.getBlockNumber();
  const code = await readCode(c, a, block);
  const isContract = has(code) && code.value !== "0x";
  const fns = ["name", "symbol", "decimals", "totalSupply"] as const;
  const [r, info, counters] = await Promise.all([
    isContract ? multiRead(c, fns.map((functionName) => ({ address: a, abi: erc20Abi, functionName })), block) : Promise.resolve([]),
    isContract ? bs.token(c, a) : null,
    isContract ? bs.tokenCounters(c, a) : null,
  ]);
  const name = val<string>(r[0]), symbol = val<string>(r[1]), decimals = val<number>(r[2]), supply = val<bigint>(r[3]);
  const why = isContract ? "Call reverted or returned no data" : "Address has no contract code";
  return {
    address: a,
    block,
    code,
    isContract,
    isErc20: decimals !== undefined && supply !== undefined,
    name: name !== undefined ? verified(name) : unavailable(why),
    symbol: symbol !== undefined ? verified(symbol) : unavailable(why),
    decimals: decimals !== undefined ? verified(Number(decimals)) : unavailable(why),
    totalSupply: supply !== undefined ? verified(supply) : unavailable(why),
    holderCount: counters?.token_holders_count ? indexed(Number(counters.token_holders_count), counters.coverage?.note) : info?.holders_count ? indexed(Number(info.holders_count)) : counters?.coverage && !counters.coverage.complete ? unavailable(`Needs the full history. ${counters.coverage.note}`) : unavailable("Indexer has no holder count for this token"),
    // Shown as "all time", so a partial history gives no count rather than an undercount.
    transferCount: counters?.coverage && !counters.coverage.complete ? unavailable(`Counted once the full history is indexed. ${counters.coverage.note}`) : counters?.transfers_count ? indexed(Number(counters.transfers_count), counters.coverage?.note) : unavailable("Indexer has no transfer count for this token"),
    reputation: info?.reputation ? indexed(info.reputation) : unavailable("Indexer has no reputation flag"),
  };
}

// ───────────────────────── contract signals ─────────────────────────

export type SignalState = "clear" | "present" | "unknown";
export type Signal = { id: string; label: string; state: SignalState; detail: string; evidence?: string[]; source: "verified" | "indexed" | "derived" | "unavailable"; /** Short state word for the pad; defaults by state. */ word?: string };

export type ContractProbe = {
  proxy: Fact<ProxyInfo>;
  executedCodeSize: Fact<number>;
  capabilities: Fact<Record<CapabilityId, string[]>>;
  owner: Fact<{ address: Address; renounced: boolean; isContract: boolean } | null>;
  paused: Fact<boolean | null>;
  sourceVerified: Fact<{ verified: boolean; name?: string | null; compiler?: string | null; at?: string | null }>;
  creator: Fact<{ address: string; tx: string | null }>;
  signals: Signal[];
};

export async function probeContract(c: IntelContext, id: Pick<TokenIdentity, "address" | "block" | "code">): Promise<ContractProbe> {
  const { address: a, block } = id;
  if (!has(id.code) || id.code.value === "0x") {
    const na = unavailable<never>("Not a contract");
    return { proxy: na, executedCodeSize: na, capabilities: na, owner: na, paused: na, sourceVerified: na, creator: na, signals: [] };
  }
  const code = id.code.value;
  const [proxy, rs, [addr, sc]] = await Promise.all([
    readProxy(c, a, code, block).then(verified).catch(() => unavailable<ProxyInfo>("Proxy slots unreadable")),
    multiRead(c, [{ address: a, abi: OWNABLE, functionName: "owner" }, { address: a, abi: OWNABLE, functionName: "paused" }], block),
    // Source details exist only for verified contracts; skip the request (and its 404) otherwise.
    bs.address(c, a).then(async (ad) => [ad, ad?.is_verified ? await bs.contract(c, a) : null] as const),
  ]);

  // Scan the code that actually executes: the implementation for proxies.
  let exec: Fact<Hex> = id.code;
  if (!has(proxy)) exec = unavailable("Proxy slots unreadable"); // the code seen may only be a proxy shell
  else if (proxy.value.kind !== "none") {
    exec = proxy.value.implementation ? await readCode(c, proxy.value.implementation, block) : unavailable("Proxy implementation could not be resolved");
  }
  const caps: Fact<Record<CapabilityId, string[]>> = has(exec) && exec.value !== "0x" ? verified(capabilitiesIn(pushedSelectors(exec.value)), "Selectors pushed by the executed bytecode") : unavailable("Executed bytecode unavailable");

  const ownerAddr = val<Address>(rs[0]);
  let owner: ContractProbe["owner"] = verified(null, "No owner() function");
  if (ownerAddr !== undefined) {
    const renounced = ownerAddr === zeroAddress;
    const oc = renounced ? null : await readCode(c, ownerAddr, block);
    owner = verified({ address: ownerAddr, renounced, isContract: !!oc && has(oc) && oc.value !== "0x" });
  }
  const pausedV = val<boolean>(rs[1]);
  const paused: Fact<boolean | null> = pausedV === undefined ? verified(null, "No paused() function") : verified(pausedV);
  const sourceVerified = sc ? indexed({ verified: !!sc.is_verified, name: sc.name, compiler: sc.compiler_version, at: sc.verified_at }) : addr ? indexed({ verified: !!addr.is_verified }) : unavailable<{ verified: boolean }>("Not available from the indexer");
  const creator = addr?.creator_address_hash ? indexed({ address: addr.creator_address_hash, tx: addr.creation_transaction_hash ?? null }) : unavailable<{ address: string; tx: string | null }>("Indexer has no creator record");

  const probe: ContractProbe = { proxy, executedCodeSize: has(exec) ? verified((exec.value.length - 2) / 2) : unavailable("Executed bytecode unavailable"), capabilities: caps, owner, paused, sourceVerified, creator, signals: [] };
  probe.signals = buildSignals(probe);
  return probe;
}

function buildSignals(p: ContractProbe): Signal[] {
  const s: Signal[] = [];
  if (has(p.proxy)) {
    const k = p.proxy.value.kind;
    s.push(
      k === "none"
        ? { id: "proxy", label: "Proxy", word: "None", state: "clear", detail: "No EIP-1967, ZeppelinOS or EIP-1167 proxy was found. The deployed code is the code that runs.", source: "verified" }
        : { id: "proxy", label: "Proxy", word: k === "eip1167" ? "Clone" : "Upgradeable", state: k === "eip1167" ? "clear" : "present", detail: k === "eip1167" ? `Minimal clone of ${p.proxy.value.implementation}. Clones cannot be upgraded.` : `${k === "eip1967-beacon" ? "Beacon proxy" : k === "zeppelinos" ? "ZeppelinOS proxy" : "EIP-1967 proxy"}. Logic lives at ${p.proxy.value.implementation ?? "an unresolved address"} and can be replaced by ${k === "eip1967-beacon" ? `the beacon ${p.proxy.value.beacon} owner` : p.proxy.value.admin ? `admin ${p.proxy.value.admin}` : "its upgrade authority"}.`, source: "verified" },
    );
  } else s.push({ id: "proxy", label: "Proxy", state: "unknown", detail: p.proxy.reason, source: "unavailable" });

  if (has(p.owner)) {
    const o = p.owner.value;
    s.push(
      !o
        ? { id: "owner", label: "Owner", word: "No owner()", state: "clear", detail: "The contract has no owner() function. Admin rights, if any, sit elsewhere (roles, a proxy admin or a beacon).", source: "verified" }
        : o.renounced
          ? { id: "owner", label: "Owner", word: "Renounced", state: "clear", detail: "owner() returns the zero address: ownership is renounced.", source: "verified" }
          : { id: "owner", label: "Owner", word: o.isContract ? "Contract" : "Single key", state: "present", detail: `Owned by ${o.isContract ? "a contract (multisig, timelock or other; not identified)" : "a single externally owned key"}: ${o.address}.`, source: "verified" },
    );
  }

  if (has(p.capabilities)) {
    const isProxy = has(p.proxy) && p.proxy.value.kind !== "none";
    for (const [id, label, what] of [
      ["mint", "Mint", "create new supply"],
      ["pause", "Pause", "halt transfers"],
      ["blocklist", "Blocklist", "block or freeze specific wallets"],
      ["fees", "Fee setter", "set a transfer fee or tax"],
      ["limits", "Tx limits", "cap transaction or wallet size"],
      ["trading", "Trading switch", "gate trading until enabled"],
    ] as const) {
      const ev = p.capabilities.value[id];
      s.push(ev.length ? { id, label, state: "present", detail: `A function that can ${what} exists in the executed bytecode. Who may call it is not shown by bytecode alone.`, evidence: ev, source: "verified" } : { id, label, state: "clear", detail: `No known selector to ${what} was found. Renamed functions are not detected.`, source: "verified" });
    }
    const up = p.capabilities.value.upgrade;
    if (up.length && !isProxy) s.push({ id: "uups", label: "UUPS hooks", state: "present", detail: "Upgrade selectors exist but no proxy slot points here; this is likely an implementation contract.", evidence: up, source: "verified" });
  } else {
    s.push({ id: "caps", label: "Admin functions", state: "unknown", detail: p.capabilities.reason, source: "unavailable" });
  }

  if (has(p.paused) && p.paused.value !== null) s.push({ id: "paused-now", label: "Paused now", word: p.paused.value ? "Paused" : "Live", state: p.paused.value ? "present" : "clear", detail: p.paused.value ? "paused() returns true: transfers are currently halted." : "paused() returns false.", source: "verified" });

  if (has(p.sourceVerified)) {
    const v = p.sourceVerified.value;
    s.push(v.verified ? { id: "source", label: "Source code", word: "Verified", state: "clear", detail: `Verified on the explorer${v.name ? ` as ${v.name}` : ""}${v.compiler ? `, ${v.compiler}` : ""}.`, source: "indexed" } : { id: "source", label: "Source code", word: "Unverified", state: "present", detail: "Not verified on the explorer. Behaviour can only be read from bytecode.", source: "indexed" });
  } else s.push({ id: "source", label: "Source code", state: "unknown", detail: p.sourceVerified.reason, source: "unavailable" });
  return s;
}

// ───────────────────────── holders ─────────────────────────

export type Holder = { address: Address; balance: bigint; share: number; isContract: boolean; name: string | null; verified: boolean; indexerBalance: bigint };
export type HolderReport = {
  holders: Fact<Holder[]>;
  sampleComplete: boolean;
  burned: Fact<bigint>;
  concentration: Fact<{ top1: number; top10: number; top50: number; sample: number }>;
  mismatches: number;
};

/** Top holders from the indexer, each balance re-read over RPC at the scan block. */
export async function readHolders(c: IntelContext, id: Pick<TokenIdentity, "address" | "block" | "totalSupply">): Promise<HolderReport> {
  const { address: a, block } = id;
  const [page, burnR] = await Promise.all([bs.holders(c, a), multiRead(c, [zeroAddress, DEAD].map((h) => ({ address: a, abi: erc20Abi, functionName: "balanceOf", args: [h] })), block)]);
  const burnVals = burnR.map((r) => val<bigint>(r));
  const burned = burnVals.every((v) => v !== undefined) ? verified((burnVals[0] ?? 0n) + (burnVals[1] ?? 0n), "balanceOf(0x0) + balanceOf(0x…dEaD)") : unavailable<bigint>("Burn address balances unreadable");
  if (!page || page.unavailable) return { holders: unavailable(page?.unavailable ?? "Indexer unreachable or holder list not indexed for this token"), sampleComplete: false, burned, concentration: unavailable("Needs the holder list"), mismatches: 0 };

  const rows = page.items;
  const addrs = rows.map((h) => getAddress(h.address.hash));
  const [bals, codes] = await Promise.all([
    multiRead(c, addrs.map((h) => ({ address: a, abi: erc20Abi, functionName: "balanceOf", args: [h] })), block),
    Promise.all(addrs.map((h) => c.client.getCode({ address: h, blockNumber: block }).catch(() => undefined))),
  ]);
  const supply = has(id.totalSupply) ? id.totalSupply.value : 0n;
  let mismatches = 0;
  const holders: Holder[] = rows.map((h, i) => {
    const onchain = val<bigint>(bals[i]);
    const idx = BigInt(h.value);
    if (onchain !== undefined && onchain !== idx) mismatches++;
    const bal = onchain ?? idx;
    const code = codes[i];
    return {
      address: addrs[i],
      balance: bal,
      share: supply > 0n ? Number((bal * 1_000_000n) / supply) / 1e6 : 0,
      isContract: code !== undefined ? code !== "0x" && !!code : !!h.address.is_contract,
      name: h.address.name ?? null,
      verified: onchain !== undefined,
      indexerBalance: idx,
    };
  });
  holders.sort((x, y) => (y.balance > x.balance ? 1 : y.balance < x.balance ? -1 : 0));
  const sum = (n: number) => holders.slice(0, n).reduce((s, h) => s + h.share, 0);
  return {
    holders: verified(holders, `Indexer ranking, balances re-read via balanceOf at the scan block${page.coverage ? `. ${page.coverage.note}` : ""}`),
    sampleComplete: !page.next_page_params,
    burned,
    concentration: supply > 0n ? derived({ top1: sum(1), top10: sum(10), top50: sum(50), sample: holders.length }, "Verified balances ÷ verified totalSupply") : unavailable("Total supply is zero or unreadable"),
    mismatches,
  };
}

// ───────────────────────── liquidity ─────────────────────────

export type Pool = {
  address: Address;
  kind: "v2" | "v3";
  name: string | null;
  quote: { address: Address; symbol: string | null; decimals: number | null };
  tokenReserve: bigint;
  quoteReserve: bigint;
  feeBps: number | null;
  /** Quote tokens per 1 scanned token (decimal-adjusted). V2: reserve ratio. V3: slot0 price. */
  price: number | null;
};
export type LiquidityReport = { pools: Fact<Pool[]>; v4Manager: Fact<{ address: Address; balance: bigint } | null>; scanned: number };

/** Finds AMM pools among contract holders by probing token0/token1, then reads reserves over RPC. */
export async function findLiquidity(c: IntelContext, id: Pick<TokenIdentity, "address" | "block" | "decimals">, holders: Fact<Holder[]>): Promise<LiquidityReport> {
  if (!has(holders)) return { pools: unavailable("Needs the holder list to locate pools"), v4Manager: unavailable("Needs the holder list"), scanned: 0 };
  const { address: a, block } = id;
  const cands = holders.value.filter((h) => h.isContract);
  const v4 = cands.find((h) => /poolmanager/i.test(h.name ?? ""));
  const probes = await multiRead(c, cands.flatMap((h) => (["token0", "token1", "getReserves", "fee", "liquidity", "slot0"] as const).map((functionName) => ({ address: h.address, abi: PAIR, functionName }))), block);
  const pools: Pool[] = [];
  const quoteMeta = new Map<string, { symbol: string | null; decimals: number | null }>();
  const found: { h: Holder; kind: "v2" | "v3"; quote: Address; tokenIs0: boolean; r?: readonly [bigint, bigint, number]; fee?: number; sqrt?: bigint }[] = [];
  cands.forEach((h, i) => {
    const t0 = val<Address>(probes[i * 6]), t1 = val<Address>(probes[i * 6 + 1]);
    if (!t0 || !t1) return;
    const is0 = t0.toLowerCase() === a.toLowerCase(), is1 = t1.toLowerCase() === a.toLowerCase();
    if (!is0 && !is1) return;
    const reserves = val<readonly [bigint, bigint, number]>(probes[i * 6 + 2]);
    const fee = val<number>(probes[i * 6 + 3]);
    const slot0 = val<readonly [bigint, ...unknown[]]>(probes[i * 6 + 5]);
    if (reserves) found.push({ h, kind: "v2", quote: is0 ? t1 : t0, tokenIs0: is0, r: reserves });
    else if (fee !== undefined && slot0) found.push({ h, kind: "v3", quote: is0 ? t1 : t0, tokenIs0: is0, fee: Number(fee), sqrt: slot0[0] });
  });
  const quotes = [...new Set(found.map((f) => f.quote))];
  const qm = await multiRead(c, quotes.flatMap((q) => [{ address: q, abi: erc20Abi, functionName: "symbol" }, { address: q, abi: erc20Abi, functionName: "decimals" }]), block);
  quotes.forEach((q, i) => quoteMeta.set(q, { symbol: val<string>(qm[i * 2]) ?? null, decimals: val<number>(qm[i * 2 + 1]) !== undefined ? Number(val<number>(qm[i * 2 + 1])) : null }));
  const qb = await multiRead(c, found.map((f) => ({ address: f.quote, abi: erc20Abi, functionName: "balanceOf", args: [f.h.address] })), block);
  const dT = has(id.decimals) ? id.decimals.value : 18;
  found.forEach((f, i) => {
    const meta = quoteMeta.get(f.quote)!;
    const dQ = meta.decimals ?? 18;
    let tokenRes = f.h.balance, quoteRes = val<bigint>(qb[i]) ?? 0n, price: number | null = null;
    if (f.kind === "v2" && f.r) {
      tokenRes = f.tokenIs0 ? f.r[0] : f.r[1];
      quoteRes = f.tokenIs0 ? f.r[1] : f.r[0];
      if (tokenRes > 0n) price = Number(quoteRes) / 10 ** dQ / (Number(tokenRes) / 10 ** dT);
    } else if (f.kind === "v3" && f.sqrt && f.sqrt > 0n) {
      const p10 = (Number(f.sqrt) / 2 ** 96) ** 2; // token1 per token0, raw units
      const d0 = f.tokenIs0 ? dT : dQ, d1 = f.tokenIs0 ? dQ : dT;
      const p = p10 * 10 ** (d0 - d1);
      price = f.tokenIs0 ? p : p > 0 ? 1 / p : null;
    }
    pools.push({ address: f.h.address, kind: f.kind, name: f.h.name, quote: { address: f.quote, ...meta }, tokenReserve: tokenRes, quoteReserve: quoteRes, feeBps: f.kind === "v3" && f.fee !== undefined ? f.fee / 100 : null, price: price !== null && Number.isFinite(price) ? price : null });
  });
  return {
    pools: verified(pools, `token0/token1 probed on ${cands.length} contract holders; reserves read via getReserves (V2) or pool balances (V3)`),
    v4Manager: v4 ? indexed({ address: v4.address, balance: v4.balance }, "Holder named PoolManager by the indexer; per-pool split of a v4 singleton is not measured") : verified(null),
    scanned: cands.length,
  };
}

// ───────────────────────── recent transfers ─────────────────────────

export type TransferReport = { items: Fact<BsTransfer[]>; stats: Fact<{ count: number; unique: number; mints: number; burns: number; spanSec: number }> };

export async function readTransfers(c: IntelContext, a: Address): Promise<TransferReport> {
  const p = await bs.tokenTransfers(c, a);
  if (!p) return { items: unavailable("Indexer unreachable"), stats: unavailable("Indexer unreachable") };
  if (p.coverage && p.coverage.from === null) return { items: unavailable(p.coverage.note), stats: unavailable(p.coverage.note) };
  const it = p.items;
  const uniq = new Set(it.flatMap((t) => [t.from?.hash, t.to?.hash]).filter(Boolean));
  const ts = it.map((t) => Date.parse(t.timestamp)).filter(Number.isFinite);
  return {
    items: indexed(it, p.coverage?.note),
    stats: derived({ count: it.length, unique: uniq.size, mints: it.filter((t) => t.type === "token_minting").length, burns: it.filter((t) => t.type === "token_burning").length, spanSec: ts.length > 1 ? (Math.max(...ts) - Math.min(...ts)) / 1000 : 0 }, `Latest ${it.length} indexed transfers${p.coverage ? `. ${p.coverage.note}` : ""}`),
  };
}

/** One-shot report for non-UI consumers (AI Studio, agents). The UI loads each part progressively instead. */
export async function scanToken(c: IntelContext, address: Address) {
  const identity = await readTokenIdentity(c, address);
  const [contract, holders, transfers] = await Promise.all([probeContract(c, identity), readHolders(c, identity), readTransfers(c, identity.address)]);
  const liquidity = await findLiquidity(c, identity, holders.holders);
  return { identity, contract, holders, liquidity, transfers };
}
