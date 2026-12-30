import { erc20Abi, toFunctionSelector, type Abi, type AbiFunction } from "viem";
import { CAPABILITIES } from "./bytecode.js";

/** Local selector dictionary (no external signature service). Turns indexer hex methods into names when known. */
const DICT = new Map<string, string>();
for (const abi of [erc20Abi as Abi]) {
  for (const f of abi.filter((x): x is AbiFunction => x.type === "function")) DICT.set(toFunctionSelector(f), f.name);
}
for (const cap of CAPABILITIES) for (const s of cap.sigs) DICT.set(toFunctionSelector(s), s.split("(")[0]);
for (const s of ["multicall(bytes[])", "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))", "exactInput((bytes,address,uint256,uint256))", "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)", "swapExactETHForTokens(uint256,address[],address,uint256)", "addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)", "deposit()", "withdraw(uint256)", "execute(bytes,bytes[],uint256)", "transferOwnership(address)"])
  DICT.set(toFunctionSelector(s), s.split("(")[0]);

export function methodName(m: string | null | undefined): { name: string; decoded: boolean } {
  if (!m) return { name: "unknown", decoded: false };
  if (/^0x[0-9a-f]{8}$/i.test(m)) {
    const n = DICT.get(m.toLowerCase());
    return n ? { name: n, decoded: true } : { name: m, decoded: false };
  }
  return { name: m, decoded: true };
}
