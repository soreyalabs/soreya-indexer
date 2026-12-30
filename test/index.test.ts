import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import { Chain, ZERO } from "../src/testing.js";

const chain = new Chain();
process.env.RPC_URL = await chain.listen();
process.env.INDEXER_ROW_CAP = "10";
const { answer, close, embedded, index, intelContext, open, scanToken, serve, sync, target } = await import("../src/index.js");
await open(embedded());
after(close);

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const [TOKEN, BUSY, LATE] = [addr(0xaaa1), addr(0xaaa2), addr(0xaaa3)], [ann, bob, cat] = [addr(1), addr(2), addr(3)];
chain.created.set(TOKEN, 700).set(BUSY, 500).set(LATE, 900);
chain.moves.push(
  { block: 700, token: TOKEN, from: ZERO, to: ann, value: 1_000n },
  { block: 801, token: TOKEN, from: ann, to: bob, value: 300n },
  { block: 950, token: TOKEN, from: bob, to: cat, value: 300n },
  { block: 951, token: TOKEN, from: ann, to: bob, value: 7n, nft: true },
);
for (let i = 0; i < 40; i++) chain.moves.push({ block: 600 + i * 10, token: BUSY, from: i ? ann : ZERO, to: i ? bob : ann, value: 1n });

const rows = async (r: Promise<{ items: { address: { hash: string }; value: string }[] }>) => Object.fromEntries((await r).items.map((x) => [x.address.hash, x.value]));

test("a token is indexed from the block that created it", async () => {
  const c = await sync("token", TOKEN, 30_000);
  assert.equal((await target("token", TOKEN))!.origin, 700n);
  assert.equal(c.complete, true);
  assert.equal(c.to, "1000", "stays 15 blocks behind the head");
  assert.equal(chain.widest, 100, "never asks for more than 100 blocks at once");
});

test("holders are the sum of every transfer, and an emptied wallet drops out", async () => {
  assert.deepEqual(await rows(index.holders(TOKEN)), { [ann]: "700", [cat]: "300" });
  const c = await index.tokenCounters(TOKEN);
  assert.deepEqual(await index.tokenCounters(TOKEN.toUpperCase().replace("0X", "0x")), c, "in any letter case");
  assert.equal(c.token_holders_count, "2");
  assert.equal(c.transfers_count, "3", "the ERC-721 transfer isn't counted");
});

test("a later sync adds only new blocks and stores nothing twice", async () => {
  chain.moves.push({ block: 1_020, token: TOKEN, from: cat, to: bob, value: 50n });
  chain.head += 30;
  const c = await sync("token", TOKEN, 30_000);
  assert.equal(c.to, "1030");
  await sync("token", TOKEN, 30_000);
  assert.deepEqual(await rows(index.holders(TOKEN)), { [ann]: "700", [cat]: "250", [bob]: "50" });
});

test("a reorg drops what no longer matches and indexes it again", async () => {
  chain.forkAt = 1_010;
  chain.moves.find((m) => m.block === 1_020)!.value = 20n;
  await sync("token", TOKEN, 30_000);
  assert.deepEqual(await rows(index.holders(TOKEN)), { [ann]: "700", [cat]: "280", [bob]: "20" });
});

test("a history over the row limit is cut, and its holder list is refused, not guessed", async () => {
  const c = await sync("token", BUSY, 30_000);
  assert.equal(c.capped, true);
  assert.equal(c.complete, false);
  const h = await index.holders(BUSY);
  assert.deepEqual(h.items, []);
  assert.match((h as { unavailable: string }).unavailable, /too large/);
});

test("a wallet's tokens and transactions come from its transfers", async () => {
  await sync("wallet", cat, 30_000);
  const t = await index.tokenBalances(cat);
  assert.deepEqual(t.items.map((x) => [x.token.address_hash, x.token.symbol, x.value]), [[TOKEN, "TEST", "280"]]);
  const x = await index.transactions(cat, null);
  assert.deepEqual(x.items.map((i) => [i.from.hash, i.status, i.method]), [[cat, "ok", "0xa9059cbb"]]);
});

test("the report tags each value with its source", async () => {
  const s = await serve(0);
  const r = await scanToken({ ...intelContext(), indexer: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v2` }, TOKEN as `0x${string}`);
  s.close();
  s.closeAllConnections();
  assert.deepEqual([r.identity.symbol.status, r.identity.symbol.value], ["verified", "TEST"]);
  assert.deepEqual([r.identity.holderCount.status, r.identity.holderCount.value], ["indexed", 3]);
  assert.equal(r.holders.mismatches, 0, "every listed balance was re-read with balanceOf");
  assert.equal(r.contract.creator.status, "unavailable");
});

test("without an index, holders are unavailable with a reason", async () => {
  const r = await scanToken({ ...intelContext(), indexer: undefined }, TOKEN as `0x${string}`);
  assert.equal(r.identity.totalSupply.value, 1_000n);
  assert.equal(r.holders.holders.status, "unavailable");
});

test("functions are read from the code behind a proxy, in both slot styles", async () => {
  const logic = `0x${"e".repeat(40)}`, mint = "0x6340c10f1914"; // PUSH4 mint(address,uint256) EQ
  chain.created.set(logic, 1);
  chain.codes.set(logic, mint);
  for (const slot of ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3"]) {
    const at = `${TOKEN} ${slot}`;
    chain.storage.set(at, `0x${"0".repeat(24)}${logic.slice(2)}`);
    const r = await scanToken({ ...intelContext(), indexer: undefined }, TOKEN as `0x${string}`);
    chain.storage.delete(at);
    assert.equal(r.contract.signals.find((s) => s.id === "proxy")?.word, "Upgradeable", slot);
    assert.equal(r.contract.signals.find((s) => s.id === "mint")?.state, "present", slot);
  }
});

test("a proxy slot that cannot be read leaves the functions unknown, not absent", async () => {
  const c = { ...intelContext(), indexer: undefined };
  const client = { ...c.client, getStorageAt: async () => { throw new Error("rpc down"); } } as unknown as typeof c.client;
  const r = await scanToken({ ...c, client }, TOKEN as `0x${string}`);
  for (const id of ["proxy", "caps"]) assert.equal(r.contract.signals.find((s) => s.id === id)?.state, "unknown", id);
});

test("the HTTP API answers only what it indexes", async () => {
  for (const p of ["/", "/v2/tokens/nope/holders", `/v2/tokens/${TOKEN}`, `/v2/tokens/${TOKEN}/owners`, `/v2/blocks/${TOKEN}/holders`]) assert.equal((await answer(p)).status, 404, p);
  assert.equal((await answer(`/v2/tokens/${TOKEN}/holders`)).status, 200);
});
