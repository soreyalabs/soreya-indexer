/** A small stand-in chain with a JSON-RPC endpoint, so tests need no network. It refuses wide log ranges like X Layer does. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeFunctionData, encodeFunctionResult, erc20Abi, multicall3Abi, type Hex } from "viem";

export const ZERO = `0x${"0".repeat(40)}`;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
type Move = { block: number; token: string; from: string; to: string; value: bigint; nft?: boolean };

export class Chain {
  head = 1_015;
  /** Changes the hash of every block from here up, as a reorg does. */
  forkAt = Infinity;
  created = new Map<string, number>();
  /** A token's symbol, if not TEST. */
  symbols = new Map<string, string>();
  /** What a spender may move, by "owner spender". */
  allowances = new Map<string, bigint>();
  /** Storage, by "address slot". */
  storage = new Map<string, Hex>();
  /** Bytecode, if not a stub. */
  codes = new Map<string, Hex>();
  moves: Move[] = [];
  widest = 0;
  balance(token: string, who: string) {
    return this.moves.filter((m) => m.token === token && !m.nft).reduce((n, m) => n + (m.to === who ? m.value : 0n) - (m.from === who ? m.value : 0n), 0n);
  }
  hash = (n: number) => `0x${(n >= this.forkAt ? "f" : "a") + n.toString(16).padStart(63, "0")}`;
  tx = (i: number) => `0x${(i + 1).toString(16).padStart(64, "0")}`;

  private answer(method: string, p: any[]): unknown {
    if (method === "eth_chainId") return hex(196);
    if (method === "eth_blockNumber") return hex(this.head);
    if (method === "eth_getBlockByNumber") {
      const n = p[0] === "latest" ? this.head : Number(p[0]);
      return n > this.head ? null : { number: hex(n), hash: this.hash(n), timestamp: hex(1_790_000_000 + n) };
    }
    if (method === "eth_getCode") return Number(p[1] === "latest" ? this.head : p[1]) >= (this.created.get(p[0].toLowerCase()) ?? Infinity) ? (this.codes.get(p[0].toLowerCase()) ?? "0x6001") : "0x";
    if (method === "eth_getLogs") {
      const { fromBlock, toBlock, address, topics } = p[0], from = Number(fromBlock), to = Number(toBlock);
      this.widest = Math.max(this.widest, to - from + 1);
      if (to - from >= 100) throw new Error("block range limit exceeded");
      return this.moves.flatMap((m, i) => {
        const t = [TRANSFER, pad(m.from), pad(m.to), ...(m.nft ? [hex(m.value).padEnd(66, "0")] : [])];
        if (m.block < from || m.block > to || (address && address.toLowerCase() !== m.token) || topics.some((x: string | null, k: number) => x && x !== t[k])) return [];
        return [{ address: m.token, topics: t, data: m.nft ? "0x" : `0x${m.value.toString(16).padStart(64, "0")}`, blockNumber: hex(m.block), blockHash: this.hash(m.block), transactionHash: this.tx(i), logIndex: "0x0" }];
      });
    }
    if (method === "eth_getTransactionByHash") {
      const m = this.moves[Number(BigInt(p[0])) - 1];
      return { from: m.from, to: m.token, value: "0x0", input: "0xa9059cbb00" };
    }
    if (method === "eth_getTransactionReceipt") return { status: "0x1", gasUsed: "0x5208", effectiveGasPrice: "0x1", contractAddress: null };
    if (method === "eth_getBalance") return hex(10n ** 18n);
    if (method === "eth_estimateGas") return "0xb71b";
    if (method === "eth_getTransactionCount") return "0x1";
    if (method === "eth_getStorageAt") return this.storage.get(`${p[0]} ${p[1]}`.toLowerCase()) ?? `0x${"0".repeat(64)}`;
    if (method === "eth_call" && p[0].to.toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11") {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data: p[0].data as Hex });
      const result = (args![0] as unknown as { target: string; callData: Hex }[]).map((c) => {
        try {
          return { success: true, returnData: this.answer("eth_call", [{ to: c.target, data: c.callData }]) as Hex };
        } catch {
          return { success: false, returnData: "0x" as Hex };
        }
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result });
    }
    if (method === "eth_call" && this.created.has(p[0].to.toLowerCase())) {
      const token = p[0].to.toLowerCase(), { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: p[0].data as Hex });
      const result = { name: "Test Token", symbol: this.symbols.get(token) ?? "TEST", decimals: 6, totalSupply: -this.balance(token, ZERO), balanceOf: functionName === "balanceOf" ? this.balance(token, String(args![0]).toLowerCase()) : 0n, allowance: this.allowances.get(`${args?.[0]} ${args?.[1]}`.toLowerCase()) ?? 0n, transfer: true, approve: true }[functionName as "name"];
      if (result !== undefined) return encodeFunctionResult({ abi: erc20Abi, functionName: functionName as "name", result: result as never });
    }
    throw new Error("execution reverted");
  }

  async listen() {
    const one = (q: { id: number; method: string; params: any[] }) => {
      try {
        return { jsonrpc: "2.0", id: q.id, result: this.answer(q.method, q.params ?? []) };
      } catch (e) {
        return { jsonrpc: "2.0", id: q.id, error: { code: 3, message: (e as Error).message } };
      }
    };
    const s = createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d)).on("end", () => {
        const q = JSON.parse(b);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    s.unref();
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }
}
