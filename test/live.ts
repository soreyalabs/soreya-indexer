// Reads real X Layer over its public RPC: checks an index against the chain itself. Sends nothing.
import assert from "node:assert/strict";
import { erc20Abi, getAddress } from "viem";
import { close, embedded, index, intelContext, open, rpc, sync, TRANSFER } from "../src/index.js";

// The token that moved most in the last minutes, unless one is named.
const head = Number(await rpc<string>("eth_blockNumber", [])), moved = new Map<string, number>();
for (let n = 0; n < 3; n++)
  for (const l of await rpc<{ address: string; topics: string[] }[]>("eth_getLogs", [{ fromBlock: `0x${(head - 199 - n * 100).toString(16)}`, toBlock: `0x${(head - 100 - n * 100).toString(16)}`, topics: [TRANSFER] }]))
    if (l.topics.length === 3) moved.set(l.address, (moved.get(l.address) ?? 0) + 1);
const token = getAddress(process.argv[2] ?? [...moved].sort((a, b) => b[1] - a[1])[0][0]);
await open(embedded());
let c = await sync("token", token, 15_000);
for (let n = 0; n < 4 && !c.from; n++) c = await sync("token", token, 15_000); // the first run may only find where the token began
console.log(c.note);
assert.ok(c.from && c.to && BigInt(c.to) > BigInt(c.from));
const [t] = (await index.tokenTransfers(token)).items;
assert.ok(t, "a token that just moved has transfers in the index");
const { client } = intelContext();
const r = await client.getTransactionReceipt({ hash: t.transaction_hash as `0x${string}` });
assert.ok(r.logs.some((l) => l.logIndex === t.log_index && getAddress(l.address) === token && BigInt(l.data) === BigInt(t.total.value)));
console.log(`newest indexed transfer of ${await client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" })} matches its receipt: ${t.transaction_hash}`);
await close();
