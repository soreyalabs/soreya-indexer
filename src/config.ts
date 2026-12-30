import type { Chain } from "viem";
import { xLayer, xLayerTestnet } from "viem/chains";

/** X Layer mainnet (196) or testnet (1952). Any other number stops at once instead of guessing. */
const id = Number(process.env.CHAIN_ID || xLayer.id);
if (id !== xLayer.id && id !== xLayerTestnet.id) throw new Error(`CHAIN_ID is ${id}; use ${xLayer.id} (X Layer) or ${xLayerTestnet.id} (X Layer Testnet).`);
const main = id === xLayer.id;

export const activeChain: Chain = {
  ...(main ? xLayer : xLayerTestnet),
  name: main ? "X Layer" : "X Layer Testnet",
  rpcUrls: { default: { http: [process.env.RPC_URL || (main ? "https://rpc.xlayer.tech" : "https://testrpc.xlayer.tech/terigon")] } },
  blockExplorers: { default: { name: "OKLink", url: main ? "https://www.oklink.com/xlayer" : "https://www.oklink.com/x-layer-testnet" } },
};
