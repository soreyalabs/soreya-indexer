import { activeChain } from "./config.js";
import { query } from "./db.js";
import { coverage, rpc, rpcBatch, target, type Coverage } from "./sync.js";

/** Read side of SOREYA's index, in the shapes of the Blockscout v2 subset the intel readers use, plus `coverage`. */

const ZERO = "0x0000000000000000000000000000000000000000";
const C = () => activeChain.id;
type Row = { block_number: bigint; tx_hash: string; log_index: number; token: string; from: string; to: string; value: string; at: Date };

async function tokenInfo(addrs: string[]) {
  const out = new Map<string, { name: string | null; symbol: string | null; decimals: string | null }>();
  if (!addrs.length) return out;
  const known = await query<{ address: string; name: string | null; symbol: string | null; decimals: number | null }>("select address, name, symbol, decimals from idx_tokens where chain_id=$1 and address = any($2)", [C(), addrs]);
  for (const k of known) out.set(k.address, { name: k.name, symbol: k.symbol, decimals: k.decimals === null ? null : String(k.decimals) });
  for (const a of addrs.filter((x) => !out.has(x)).slice(0, 20)) {
    const call = (data: string) => rpc<string>("eth_call", [{ to: a, data }, "latest"]).catch(() => "0x");
    const str = (h: string) => {
      try {
        if (h.length < 130) return null;
        const len = Number(BigInt(`0x${h.slice(66, 130)}`));
        return Buffer.from(h.slice(130, 130 + len * 2), "hex").toString("utf8").replace(/\0/g, "").slice(0, 64) || null;
      } catch {
        return null;
      }
    };
    const [n, s, d] = await Promise.all([call("0x06fdde03"), call("0x95d89b41"), call("0x313ce567")]);
    const dec = d.length >= 66 ? Number(BigInt(d.slice(0, 66))) : null;
    const v = { name: str(n), symbol: str(s), decimals: dec !== null && dec <= 255 ? dec : null };
    await query("insert into idx_tokens(chain_id, address, name, symbol, decimals) values($1,$2,$3,$4,$5) on conflict (chain_id, address) do update set name=$3, symbol=$4, decimals=$5, checked_at=now()", [C(), a, v.name, v.symbol, v.decimals]);
    out.set(a, { name: v.name, symbol: v.symbol, decimals: v.decimals === null ? null : String(v.decimals) });
  }
  return out;
}

const ref = (h: string) => ({ hash: h });
async function transfers(rows: Row[]) {
  const info = await tokenInfo([...new Set(rows.map((r) => r.token))]);
  return rows.map((r) => {
    const t = info.get(r.token);
    return {
      transaction_hash: r.tx_hash,
      log_index: r.log_index,
      timestamp: r.at.toISOString(),
      block_number: Number(r.block_number),
      from: ref(r.from),
      to: ref(r.to),
      total: { value: String(r.value), decimals: t?.decimals ?? null },
      method: null,
      type: r.from === ZERO ? "token_minting" : r.to === ZERO ? "token_burning" : "token_transfer",
      token: { address_hash: r.token, name: t?.name ?? null, symbol: t?.symbol ?? null, decimals: t?.decimals ?? null, holders_count: null, total_supply: null, type: "ERC-20" },
    };
  });
}

async function cov(kind: "token" | "wallet", a: string): Promise<{ c: Coverage; low: bigint; high: bigint } | null> {
  const t = await target(kind, a);
  if (!t || t.low === null || t.high === null) return null;
  return { c: coverage(t, null, kind), low: t.low, high: t.high };
}
const none = (kind: "token" | "wallet", a: string) => target(kind, a).then((t) => coverage(t, null, kind));

export async function tokenCounters(a: string) {
  a = a.toLowerCase();
  const v = await cov("token", a);
  if (!v) return { coverage: await none("token", a) };
  const [r] = await query<{ transfers: number }>("select count(*)::int as transfers from idx_transfers where chain_id=$1 and token=$2 and block_number between $3 and $4", [C(), a, v.low, v.high]);
  const holders = v.c.complete ? (await holderBalances(a, v.low, v.high, null)).count : null;
  return { transfers_count: String(r.transfers), token_holders_count: holders === null ? null : String(holders), coverage: v.c };
}

async function holderBalances(a: string, low: bigint, high: bigint, limit: number | null) {
  const sql = `with t as (
      select "to" as h, value as v from idx_transfers where chain_id=$1 and token=$2 and block_number between $3 and $4
      union all select "from", -value from idx_transfers where chain_id=$1 and token=$2 and block_number between $3 and $4)
    select h, sum(v)::text as bal from t where h <> '${ZERO}' group by h having sum(v) > 0`;
  const [cnt] = await query<{ n: number }>(`select count(*)::int as n from (${sql}) x`, [C(), a, low, high]);
  const top = limit ? await query<{ h: string; bal: string }>(`${sql} order by sum(v) desc limit ${limit}`, [C(), a, low, high]) : [];
  return { count: cnt.n, top };
}

export async function holders(a: string) {
  a = a.toLowerCase();
  const v = await cov("token", a);
  if (!v || !v.c.complete) return { items: [], next_page_params: null, unavailable: v?.c.capped ? "This token's history is too large for SOREYA's lightweight index, so its holder list can't be built." : "The holder list needs this token's full history, which SOREYA is still indexing.", coverage: v?.c ?? (await none("token", a)) };
  const r = await holderBalances(a, v.low, v.high, 50);
  return { items: r.top.map((x) => ({ address: ref(x.h), value: x.bal })), next_page_params: r.count > 50 ? { more: 1 } : null, holders_count: r.count, coverage: v.c };
}

export async function tokenTransfers(a: string) {
  a = a.toLowerCase();
  const v = await cov("token", a);
  if (!v) return { items: [], next_page_params: null, coverage: await none("token", a) };
  const rows = await query<Row>('select block_number, tx_hash, log_index, token, "from", "to", value::text as value, at from idx_transfers where chain_id=$1 and token=$2 and block_number between $3 and $4 order by block_number desc, log_index desc limit 50', [C(), a, v.low, v.high]);
  return { items: await transfers(rows), next_page_params: null, coverage: v.c };
}

export async function addressTransfers(a: string) {
  a = a.toLowerCase();
  const v = await cov("wallet", a);
  if (!v) return { items: [], next_page_params: null, coverage: await none("wallet", a) };
  const rows = await query<Row>('select block_number, tx_hash, log_index, token, "from", "to", value::text as value, at from idx_transfers where chain_id=$1 and ("from"=$2 or "to"=$2) and block_number between $3 and $4 order by block_number desc, log_index desc limit 50', [C(), a, v.low, v.high]);
  return { items: await transfers(rows), next_page_params: null, coverage: v.c };
}

export async function tokenBalances(a: string) {
  a = a.toLowerCase();
  const v = await cov("wallet", a);
  if (!v) return { items: [], coverage: await none("wallet", a) };
  const rows = await query<{ token: string; bal: string }>(
    `with t as (select token, value as v from idx_transfers where chain_id=$1 and "to"=$2 and block_number between $3 and $4
      union all select token, -value from idx_transfers where chain_id=$1 and "from"=$2 and block_number between $3 and $4)
     select token, sum(v)::text as bal from t group by token order by token limit 200`,
    [C(), a, v.low, v.high],
  );
  const info = await tokenInfo(rows.map((r) => r.token));
  // Every token this wallet touched in the indexed range. The reader re-reads each balance on-chain.
  return {
    items: rows.map((r) => ({ token: { address_hash: r.token, ...(info.get(r.token) ?? { name: null, symbol: null, decimals: null }), holders_count: null, total_supply: null, type: "ERC-20" }, value: BigInt(r.bal) > 0n ? r.bal : "0", token_id: null })),
    coverage: v.c,
  };
}

/**
 * Transactions this wallet sent or was the direct target of, among those in which it sent or received an ERC-20 token.
 * Transfer logs name token holders, not senders, so calls that moved other addresses' tokens, plain OKB transfers and
 * calls that moved no token aren't found; the coverage note says so.
 */
export async function transactions(a: string, before: bigint | null) {
  a = a.toLowerCase();
  const v = await cov("wallet", a);
  if (!v) return { items: [], next_page_params: null, coverage: await none("wallet", a) };
  const hi = before !== null && before - 1n < v.high ? before - 1n : v.high;
  const hashes = await query<{ tx_hash: string; block_number: bigint }>('select tx_hash, max(block_number) as block_number from idx_transfers where chain_id=$1 and ("from"=$2 or "to"=$2) and block_number between $3 and $4 group by tx_hash order by 2 desc limit 50', [C(), a, v.low, hi]);
  const have = new Map((await query<{ hash: string; block_number: bigint; at: Date; from: string; to: string | null; created: string | null; value: string; fee: string | null; status: string | null; method: string | null }>('select hash, block_number, at, "from", "to", created, value::text as value, fee::text as fee, status, method from idx_txs where chain_id=$1 and hash = any($2)', [C(), hashes.map((h) => h.tx_hash)])).map((r) => [r.hash, r]));
  const missing = hashes.filter((x) => !have.has(x.tx_hash));
  // One batched request for every missing transaction and receipt, instead of a call each.
  const got = await rpcBatch<Record<string, string | null>>(missing.flatMap((h) => [{ method: "eth_getTransactionByHash", params: [h.tx_hash] }, { method: "eth_getTransactionReceipt", params: [h.tx_hash] }]));
  for (const [i, h] of missing.entries()) {
    const t = got[i * 2] as { from: string; to: string | null; value: string; input: string } | null, r = got[i * 2 + 1] as { status: string; gasUsed: string; effectiveGasPrice: string; l1Fee?: string; contractAddress: string | null } | null;
    if (!t || !r) continue;
    const at = (await query<{ at: Date }>("select at from idx_transfers where chain_id=$1 and tx_hash=$2 limit 1", [C(), h.tx_hash]))[0].at;
    const row = { hash: h.tx_hash, block_number: h.block_number, at, from: t.from.toLowerCase(), to: t.to?.toLowerCase() ?? null, created: r.contractAddress?.toLowerCase() ?? null, value: BigInt(t.value).toString(), fee: (BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? "0x0") + BigInt(r.l1Fee ?? "0x0")).toString(), status: r.status === "0x1" ? "ok" : "error", method: t.input && t.input.length >= 10 ? t.input.slice(0, 10) : null };
    await query('insert into idx_txs(chain_id, hash, block_number, at, "from", "to", created, value, fee, status, method) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing', [C(), row.hash, row.block_number, row.at, row.from, row.to, row.created, row.value, row.fee, row.status, row.method]);
    have.set(row.hash, row);
  }
  const items = hashes
    .map((h) => have.get(h.tx_hash))
    .filter((t): t is NonNullable<typeof t> => !!t && (t.from === a || t.to === a))
    .map((t) => ({ hash: t.hash, timestamp: t.at.toISOString(), block_number: Number(t.block_number), from: ref(t.from), to: t.to ? ref(t.to) : null, value: t.value, fee: t.fee === null ? null : { value: t.fee }, status: t.status as "ok" | "error", method: t.method, result: t.status === "ok" ? "success" : "failed", created_contract: t.created ? ref(t.created) : null }));
  const oldest = hashes.at(-1)?.block_number;
  return { items, next_page_params: hashes.length === 50 && oldest !== undefined ? { before_block: oldest.toString() } : null, coverage: { ...v.c, note: `${v.c.note} Only transactions in which this address itself sent or received an ERC-20 token are listed; plain OKB transfers and other calls aren't indexed.` } };
}

export async function tabCounters(a: string) {
  a = a.toLowerCase();
  const v = await cov("wallet", a);
  if (!v) return { coverage: await none("wallet", a) };
  const [r] = await query<{ transfers: number }>('select count(*)::int as transfers from idx_transfers where chain_id=$1 and ("from"=$2 or "to"=$2) and block_number between $3 and $4', [C(), a, v.low, v.high]);
  // No transaction counter: only token-moving transactions are indexed, so a count would undercount and mislead.
  return { token_transfers_count: r.transfers, coverage: v.c };
}
