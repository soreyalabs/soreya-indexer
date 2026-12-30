import { createServer, type Server } from "node:http";
import { isAddress } from "viem";
import * as read from "./read.js";
import { IndexerBusy, sync, target, type Kind } from "./sync.js";

/**
 * The index over HTTP, answering the part of the Blockscout v2 API the readers use. Anything not indexed (labels,
 * source verification, creators) answers 404, which the readers show as unavailable.
 */
const NOPE = { status: 404, body: { message: "Not indexed" } as unknown };
const ok = (body: unknown) => ({ status: 200, body });

/** A short catch-up before reading, if the target is new or more than 30 s behind. */
async function fresh(k: Kind, a: string) {
  const t = await target(k, a);
  if (t?.synced_at && Date.now() - t.synced_at.getTime() < 30_000) return;
  await sync(k, a, 5_000).catch((e) => {
    if (!(e instanceof IndexerBusy)) throw e;
  });
}

export async function answer(url: string): Promise<{ status: number; body: unknown }> {
  const u = new URL(url, "http://index");
  const [root, kind, raw, sub, ...rest] = u.pathname.split("/").filter(Boolean);
  if (root !== "v2" || !raw || !sub || rest.length || !isAddress(raw, { strict: false })) return NOPE;
  const a = raw.toLowerCase();
  try {
    if (kind === "tokens" && ["counters", "holders", "transfers"].includes(sub)) {
      await fresh("token", a);
      return ok(await (sub === "counters" ? read.tokenCounters(a) : sub === "holders" ? read.holders(a) : read.tokenTransfers(a)));
    }
    if (kind === "addresses" && ["tabs-counters", "token-balances", "transactions", "token-transfers"].includes(sub)) {
      await fresh("wallet", a);
      const before = u.searchParams.get("before_block");
      return ok(
        await (sub === "tabs-counters" ? read.tabCounters(a)
          : sub === "token-balances" ? read.tokenBalances(a)
          : sub === "token-transfers" ? read.addressTransfers(a)
          : read.transactions(a, before && /^\d{1,18}$/.test(before) ? BigInt(before) : null)),
      );
    }
    return NOPE;
  } catch (e) {
    return { status: 503, body: { message: e instanceof IndexerBusy ? e.message : "Indexer error" } };
  }
}

/** Listens on this computer only. It has no log-in or rate limit, so put your own in front before exposing it. */
export function serve(port = 4196, host = "127.0.0.1"): Promise<Server> {
  const s = createServer(async (req, res) => {
    const r = req.method === "GET" ? await answer(req.url ?? "/").catch(() => ({ status: 400, body: { message: "Bad request" } })) : { status: 405, body: { message: "GET only" } };
    res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
  });
  return new Promise((done, fail) => s.once("error", fail).listen(port, host, () => done(s)));
}
