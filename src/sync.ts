import { activeChain } from "./config.js";
import { query, tx } from "./db.js";

/**
 * SOREYA's own index of ERC-20 Transfer logs, built from public JSON-RPC only (no explorer API, no paid service).
 * A target (a token, or a wallet) is synced in bounded steps: forward to the head minus a safety margin, then
 * backward to its origin. Every step is checkpointed, so any request can continue where the last one stopped.
 */

export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const CONFIRM = BigInt(15); // blocks behind the head we never index: about 15 seconds on X Layer
const REORG_DEPTH = BigInt(5000); // how far back a detected reorg is rolled back
const CALL_SPAN = BigInt(Number(process.env.INDEXER_LOG_SPAN) || 100); // most blocks per eth_getLogs call: 100 on X Layer's public RPC. Raise it only with an INDEXER_RPC_URL that allows more
const MIN_SPAN = CALL_SPAN < 1_000n ? CALL_SPAN : BigInt(1_000), MAX_SPAN = CALL_SPAN * BigInt(10); // blocks per checkpointed step
const DAY = BigInt(86_400); // blocks, one a second
// shortcut: at 100 blocks a call only about a day of history is affordable for wallets and older tokens, raise with INDEXER_LOG_SPAN
const WINDOW = CALL_SPAN < 1_000n ? DAY : DAY * BigInt(30), WHOLE = WINDOW * BigInt(7); // a token created within WHOLE is indexed from its creation
// Kept small so the index fits beside the ledger in a small database (about 1 KB per transfer with indexes).
const ROW_CAP = Number(process.env.INDEXER_ROW_CAP) || 40_000; // per target; above this only the newest are kept, and the history is marked incomplete
const TOTAL_CAP = Number(process.env.INDEXER_TOTAL_CAP) || 200_000; // across the whole index; above it the targets nobody opened lately are dropped
const MAX_TARGETS = Number(process.env.INDEXER_MAX_TARGETS) || 5_000; // tokens and wallets tracked in all, so empty ones can't pile up
const LEASES = 3; // syncs at once, across all instances, so the shared public RPC sees a small, steady load
const GAP_MS = 120; // at least this long between our calls to the RPC from one instance

export type Kind = "token" | "wallet";
export type Target = { kind: Kind; address: string; origin: bigint; low: bigint | null; high: bigint | null; high_hash: string | null; span: bigint; rows: bigint; capped: boolean; error: string | null; synced_at: Date | null };
export type Coverage = { kind: Kind; from: string | null; to: string | null; origin: string; head: string | null; complete: boolean; capped: boolean; percent: number; note: string };

const rpcUrl = () => process.env.INDEXER_RPC_URL || activeChain.rpcUrls.default.http[0];
let last = 0;
class RpcError extends Error {
  constructor(public kind: "too_many" | "timeout" | "rate" | "other", message: string) {
    super(message);
  }
}

/** One paced JSON-RPC call. Backs off on rate limits and server errors; never hammers. */
export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = last + GAP_MS - Date.now();
    last = Math.max(Date.now(), last + GAP_MS); // taken before waiting, so calls made together still go one by one
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    let kind: RpcError["kind"] = "other", msg = "";
    try {
      const r = await fetch(rpcUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(12_000) });
      if (r.status === 429) kind = "rate";
      else if (r.status === 504 || r.status === 503 || r.status === 502) kind = "timeout";
      else {
        const j = (await r.json().catch(() => null)) as { result?: T; error?: { code: number; message: string } } | null;
        if (j && "result" in j) return j.result as T;
        msg = j?.error?.message ?? `HTTP ${r.status}`;
        kind = /limit exceeded|too many|range/i.test(msg) ? "too_many" : /rate|request limit/i.test(msg) ? "rate" : "other";
      }
    } catch (e) {
      kind = "timeout";
      msg = e instanceof Error ? e.message : "request failed";
    }
    if (kind === "too_many" || attempt >= 3) throw new RpcError(kind, msg || kind);
    await new Promise((r) => setTimeout(r, (kind === "rate" ? 2000 : 600) * 2 ** attempt));
  }
}

/**
 * Several reads as JSON-RPC batches. The public RPC allows about 10 calls a second, so batches hold at most 10
 * calls, are sent about a second apart, and only items refused for the rate limit are retried. Failures come back as null.
 */
export async function rpcBatch<T>(calls: { method: string; params: unknown[] }[]): Promise<(T | null)[]> {
  const out: (T | null)[] = calls.map(() => null);
  let todo = calls.map((_, i) => i);
  for (let attempt = 0; todo.length && attempt < 3; attempt++) {
    const again: number[] = [];
    for (let k = 0; k < todo.length; k += 10) {
      const part = todo.slice(k, k + 10);
      const wait = last + (k || attempt ? 1000 : GAP_MS) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      try {
        const r = await fetch(rpcUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(part.map((id) => ({ jsonrpc: "2.0", id, ...calls[id] }))), signal: AbortSignal.timeout(15_000) });
        const j = r.ok ? ((await r.json()) as { id: number; result?: T; error?: { message: string } }[]) : null;
        if (!Array.isArray(j)) {
          again.push(...part);
          continue;
        }
        const seen = new Set<number>();
        for (const x of j) {
          seen.add(x.id);
          if (x.result !== undefined) out[x.id] = x.result;
          else if (/rate|request limit/i.test(x.error?.message ?? "")) again.push(x.id);
        }
        again.push(...part.filter((id) => !seen.has(id)));
      } catch {
        again.push(...part);
      }
    }
    todo = again;
    if (todo.length) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  return out;
}

const hex = (n: bigint) => `0x${n.toString(16)}`;
const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
type Log = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; blockTimestamp?: string; removed?: boolean };

async function headBlock(): Promise<bigint> {
  return BigInt(await rpc<string>("eth_blockNumber", [])) - CONFIRM;
}
async function blockHash(n: bigint): Promise<string> {
  const b = await rpc<{ hash: string } | null>("eth_getBlockByNumber", [hex(n), false]);
  if (!b) throw new RpcError("other", `block ${n} not found`);
  return b.hash;
}
const timeCache = new Map<string, number>();
async function blockTime(n: string): Promise<number> {
  const c = timeCache.get(n);
  if (c !== undefined) return c;
  const b = await rpc<{ timestamp: string }>("eth_getBlockByNumber", [n, false]);
  const t = Number(BigInt(b.timestamp));
  if (timeCache.size > 5000) timeCache.clear();
  timeCache.set(n, t);
  return t;
}

/** The first block at which `a` has code, by binary search over historical state. 0 if the node can't tell. */
async function creationBlock(a: string, head: bigint): Promise<bigint> {
  const code = (n: bigint) => rpc<string>("eth_getCode", [a, hex(n)]).then((c) => c !== "0x").catch(() => null);
  if ((await code(head)) !== true) return 0n;
  if ((await code(0n)) !== false) return 0n;
  let lo = 0n, hi = head;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const has = await code(mid);
    if (has === null) return 0n;
    if (has) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Transfer logs in [from, to] for a target. ERC-721 shares the event but indexes a fourth topic; it is skipped. */
async function logs(t: Target, from: bigint, to: bigint): Promise<Log[]> {
  const calls: object[] = [];
  for (let f = from; f <= to; f += CALL_SPAN) {
    const e = f + CALL_SPAN - 1n, range = { fromBlock: hex(f), toBlock: hex(e < to ? e : to) };
    if (t.kind === "token") calls.push({ ...range, address: t.address, topics: [TRANSFER] });
    else calls.push({ ...range, topics: [TRANSFER, pad(t.address)] }, { ...range, topics: [TRANSFER, null, pad(t.address)] });
  }
  const out = await Promise.all(calls.map((c) => rpc<Log[]>("eth_getLogs", [c])));
  return out.flat().filter((l) => !l.removed && l.topics.length === 3 && l.data.length >= 66);
}

async function store(rows: Log[]): Promise<number> {
  if (!rows.length) return 0;
  const cols: string[][] = [[], [], [], [], [], [], [], [], []];
  for (const l of rows) {
    const at = l.blockTimestamp ? Number(BigInt(l.blockTimestamp)) : await blockTime(l.blockNumber);
    const v = [BigInt(l.blockNumber).toString(), l.blockHash.toLowerCase(), l.transactionHash.toLowerCase(), String(Number(BigInt(l.logIndex))), l.address.toLowerCase(), `0x${l.topics[1].slice(26)}`.toLowerCase(), `0x${l.topics[2].slice(26)}`.toLowerCase(), BigInt(l.data.slice(0, 66)).toString(), new Date(at * 1000).toISOString()];
    v.forEach((x, i) => cols[i].push(x));
  }
  const r = await query<{ n: number }>(
    `with ins as (insert into idx_transfers(chain_id, block_number, block_hash, tx_hash, log_index, token, "from", "to", value, at)
       select $1, * from unnest($2::bigint[], $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::numeric[], $10::timestamptz[])
       on conflict do nothing returning 1) select count(*)::int as n from ins`,
    [activeChain.id, ...cols],
  );
  return r[0].n;
}

/** Fetches a range, shrinking it when the RPC refuses it. Returns the range actually covered. */
async function fetchRange(t: Target, from: bigint, to: bigint, dir: "up" | "down"): Promise<{ from: bigint; to: bigint; logs: Log[] }> {
  let span = to - from + 1n;
  for (;;) {
    const f = dir === "up" ? from : to - span + 1n, e = dir === "up" ? from + span - 1n : to;
    try {
      const l = await logs(t, f, e);
      const n = BigInt(l.length);
      t.span = n < 2500n ? (span * 2n > MAX_SPAN ? MAX_SPAN : span * 2n) : n > 7000n ? (span / 2n < MIN_SPAN ? MIN_SPAN : span / 2n) : span;
      return { from: f, to: e, logs: l };
    } catch (err) {
      if (!(err instanceof RpcError) || (err.kind !== "too_many" && err.kind !== "timeout") || span <= MIN_SPAN) throw err;
      span = span / 4n < MIN_SPAN ? MIN_SPAN : span / 4n;
      t.span = span;
    }
  }
}

const KEY = (k: Kind, a: string) => [activeChain.id, k, a.toLowerCase()] as const;

async function load(k: Kind, a: string): Promise<Target | undefined> {
  return (await query<Target>("select kind, address, origin, low, high, high_hash, span, rows, capped, error, synced_at from idx_targets where chain_id=$1 and kind=$2 and address=$3", [...KEY(k, a)]))[0];
}
async function save(t: Target, extra = "") {
  await query(`update idx_targets set low=$4, high=$5, high_hash=$6, span=$7, rows=$8, capped=$9, error=$10, synced_at=now() ${extra} where chain_id=$1 and kind=$2 and address=$3`, [...KEY(t.kind, t.address), t.low, t.high, t.high_hash, t.span, t.rows, t.capped, t.error]);
}

/** A reorg below a stored checkpoint: drop everything above a safe depth, for every target, and let sync redo it. */
async function rollback(at: bigint) {
  const keep = at > REORG_DEPTH ? at - REORG_DEPTH : 0n;
  await tx(async (c) => {
    await c.query("delete from idx_transfers where chain_id=$1 and block_number > $2", [activeChain.id, keep]);
    await c.query("delete from idx_txs where chain_id=$1 and block_number > $2", [activeChain.id, keep]);
    // A target whose whole range sits above the cut starts again; the others end at the cut.
    await c.query("update idx_targets set low=null, high=null, high_hash=null, rows=0, capped=false where chain_id=$1 and low > $2", [activeChain.id, keep]);
    await c.query("update idx_targets set high=$2, high_hash=null where chain_id=$1 and high > $2", [activeChain.id, keep]);
  });
}

export function coverage(t: Target | undefined, head: bigint | null, kind: Kind): Coverage {
  if (!t || t.high === null || t.low === null || t.low > t.high) return { kind, from: null, to: null, origin: t ? t.origin.toString() : "0", head: head?.toString() ?? null, complete: false, capped: false, percent: 0, note: "Not indexed yet." };
  const complete = t.low <= t.origin;
  const total = Number((head ?? t.high) - t.origin) || 1;
  const done = Number(t.high - (complete ? t.origin : t.low));
  const percent = Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
  const range = `blocks ${t.low.toLocaleString("en-US")} to ${t.high.toLocaleString("en-US")}`;
  const note = complete
    ? `SOREYA's index of X Layer Transfer logs, complete from ${t.kind === "token" ? "the token's creation" : "block 0"} to block ${t.high.toLocaleString("en-US")}.`
    : t.capped
      ? `SOREYA's index covers ${range} only. Earlier history is too large for this lightweight index.`
      : `SOREYA's index covers ${range} so far. Earlier history is still being indexed.`;
  return { kind, from: t.low.toString(), to: t.high.toString(), origin: t.origin.toString(), head: head?.toString() ?? null, complete, capped: t.capped, percent, note };
}

export class IndexerBusy extends Error {}

/** Deletes a target's transfers below `cut`, except those another target also covers. */
const dropSql = (k: Kind) => `delete from idx_transfers x where x.chain_id=$1 and ${k === "token" ? "x.token=$2" : '(x."from"=$2 or x."to"=$2)'} and x.block_number < $3
  and not exists (select 1 from idx_targets o where o.chain_id=x.chain_id and not (o.kind='${k}' and o.address=$2)
    and ((o.kind='token' and o.address=x.token) or (o.kind='wallet' and o.address in (x."from", x."to"))))`;

/** Keeps only the newest ROW_CAP transfers of a busy target. The checkpoint moves first, so no reader counts on a deleted row. */
async function trim(t: Target) {
  if (t.rows <= BigInt(Math.ceil(ROW_CAP * 1.25))) return;
  const [r] = await query<{ b: bigint }>(`select block_number as b from idx_transfers where chain_id=$1 and ${t.kind === "token" ? "token=$2" : '("from"=$2 or "to"=$2)'} and block_number between $3 and $4 order by block_number desc offset ${ROW_CAP} limit 1`, [activeChain.id, t.address, t.low, t.high]);
  if (r) {
    t.low = r.b + 1n;
    t.capped = true;
  }
  t.rows = BigInt(ROW_CAP);
  await save(t);
  if (r) await query(dropSql(t.kind), [activeChain.id, t.address, t.low]);
}

/** Makes room under the index-wide limits by dropping the targets opened longest ago, never one used in the last ten minutes. */
async function makeRoom(): Promise<boolean> {
  for (;;) {
    const [{ n, m }] = await query<{ n: number; m: number }>("select (select count(*)::int from idx_transfers where chain_id=$1) as n, (select count(*)::int from idx_targets where chain_id=$1) as m", [activeChain.id]);
    if (n < TOTAL_CAP && m < MAX_TARGETS) return true;
    const dropped = await tx(async (c) => {
      const [o] = (await c.query(`delete from idx_targets where (chain_id, kind, address) in (select chain_id, kind, address from idx_targets
        where chain_id=$1 and (lease_until is null or lease_until < now()) and coalesce(synced_at, created_at) < now() - interval '10 minutes'
        order by coalesce(synced_at, created_at) limit 1 for update skip locked) returning kind, address`, [activeChain.id])).rows as { kind: Kind; address: string }[];
      if (!o) return false;
      await c.query(dropSql(o.kind), [activeChain.id, o.address, "9223372036854775807"]);
      await c.query("delete from idx_txs x where x.chain_id=$1 and not exists (select 1 from idx_transfers t where t.chain_id=x.chain_id and t.tx_hash=x.hash)", [activeChain.id]);
      return true;
    });
    if (!dropped) return false;
  }
}

/**
 * Advances one target within `budgetMs`. Only one sync runs per target (a lease row, safe behind a connection pooler),
 * and at most LEASES across the index. Returns the coverage afterwards.
 */
export async function sync(k: Kind, address: string, budgetMs: number): Promise<Coverage> {
  const a = address.toLowerCase();
  const end = Date.now() + budgetMs;
  let t = await load(k, a);
  if (!t) {
    if (!(await makeRoom())) throw new IndexerBusy("SOREYA's index is full, so new tokens and wallets can't be added right now.");
    await query("insert into idx_targets(chain_id, kind, address) values($1,$2,$3) on conflict do nothing", [...KEY(k, a)]);
  }
  // Counted and claimed under one lock, or visitors arriving together would all see a free slot.
  const got = await tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(774412)");
    return (await c.query("update idx_targets set lease_until = now() + make_interval(secs => $4) where chain_id=$1 and kind=$2 and address=$3 and (lease_until is null or lease_until < now()) and (select count(*) from idx_targets where lease_until > now()) < $5 returning 1", [...KEY(k, a), Math.ceil(budgetMs / 1000) + 20, LEASES])).rows.length;
  });
  if (!got) return coverage(await load(k, a), null, k);
  let head: bigint | null = null;
  try {
    t = (await load(k, a))!;
    if (t.span > MAX_SPAN) t.span = MAX_SPAN;
    head = await headBlock();
    // A checkpoint that no longer matches the chain means a reorg: roll back, then carry on from what is left.
    if (t.high !== null && t.high_hash && (await blockHash(t.high)) !== t.high_hash) {
      await rollback(t.high);
      t = (await load(k, a))!;
    }
    // Away for longer than a capped history covers: the new blocks would replace all of it, so start again at the head.
    if (t.capped && t.high !== null && head - t.high > t.high - t.low!) {
      t.high = null;
      t.capped = false;
      await query("update idx_targets set low=null, high=null, high_hash=null, rows=0, capped=false where chain_id=$1 and kind=$2 and address=$3", [...KEY(k, a)]);
      await query(dropSql(k), [activeChain.id, a, head + 1n]);
    }
    // Where history starts. Asked again while unknown: a token scanned seconds after launch isn't in the confirmed state yet.
    if (k === "token" && t.origin === 0n) {
      t.origin = await creationBlock(a, head);
      await query("update idx_targets set origin=$4 where chain_id=$1 and kind=$2 and address=$3", [...KEY(k, a), t.origin]);
    }
    if (t.high === null) {
      // First visit: begin at the head and work back.
      t.high = head;
      t.low = head + BigInt(1);
      t.high_hash = await blockHash(head);
      t.rows = 0n;
      await save(t);
    }
    if (!t.high_hash) t.high_hash = await blockHash(t.high!);
    // Forward: new blocks first, so recent activity is always current.
    while (t.high! < head && Date.now() < end) {
      const to = t.high! + t.span < head ? t.high! + t.span : head;
      const r = await fetchRange(t, t.high! + 1n, to, "up");
      t.rows += BigInt(await store(r.logs));
      t.high = r.to;
      t.high_hash = await blockHash(r.to);
      await save(t);
      await trim(t);
    }
    // Backward: older history, down to the origin, unless the target is capped.
    while (t.low! > t.origin && !t.capped && Date.now() < end) {
      const from = t.low! - t.span > t.origin ? t.low! - t.span : t.origin;
      const r = await fetchRange(t, from, t.low! - 1n, "down");
      t.rows += BigInt(await store(r.logs));
      t.low = r.from;
      if (t.rows >= BigInt(ROW_CAP) || ((k === "wallet" || t.high! - t.origin > WHOLE) && t.low > t.origin && t.high! - t.low >= WINDOW)) t.capped = true;
      await save(t);
    }
    t.error = null;
    await save(t);
    await trim(t);
    await makeRoom();
  } catch (e) {
    if (t) {
      t.error = e instanceof Error ? e.message.slice(0, 200) : "sync failed";
      await save(t).catch(() => {});
    }
  } finally {
    await query("update idx_targets set lease_until=null where chain_id=$1 and kind=$2 and address=$3", [...KEY(k, a)]).catch(() => {});
  }
  return coverage(await load(k, a), head, k);
}

export async function target(k: Kind, a: string) {
  return load(k, a);
}
