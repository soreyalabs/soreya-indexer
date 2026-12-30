import { getAddress, toFunctionSelector, type Address, type Hex } from "viem";
import { multiRead, val, type IntelContext } from "./client.js";
import { unavailable, verified, type Fact } from "./source.js";

/** Every 4-byte PUSH4 operand in runtime bytecode (skipping other push data). The dispatcher's selectors live here. */
export function pushedSelectors(code: Hex): Set<string> {
  const out = new Set<string>();
  const b = code.slice(2);
  for (let i = 0; i < b.length; ) {
    const op = parseInt(b.slice(i, i + 2), 16);
    if (op === 0x63) out.add(b.slice(i + 2, i + 10).toLowerCase());
    i += 2 + (op >= 0x60 && op <= 0x7f ? (op - 0x5f) * 2 : 0);
  }
  return out;
}

/** EIP-1167 minimal proxy: returns the target, or null. */
export function minimalProxyTarget(code: Hex): Address | null {
  const m = code.toLowerCase().match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/);
  return m ? getAddress(`0x${m[1]}`) : null;
}

const SLOT = {
  impl: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
  // ZeppelinOS proxies, older than EIP-1967. Circle's USDC is one.
  oldImpl: "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3",
  oldAdmin: "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b",
} as const;
const slotAddr = (h?: Hex | null): Address | null => {
  if (!h || /^0x0*$/.test(h)) return null;
  return getAddress(`0x${h.slice(-40)}`);
};

export type ProxyInfo = { kind: "none" | "eip1967" | "zeppelinos" | "eip1967-beacon" | "eip1167"; implementation: Address | null; admin: Address | null; beacon: Address | null };

/** Reads the standard proxy slots and resolves the implementation the token actually executes. */
export async function readProxy(c: IntelContext, a: Address, code: Hex, blockNumber?: bigint): Promise<ProxyInfo> {
  const clone = minimalProxyTarget(code);
  if (clone) return { kind: "eip1167", implementation: clone, admin: null, beacon: null };
  const [impl, admin, beacon, oldImpl, oldAdmin] = await Promise.all(
    (Object.values(SLOT) as Hex[]).map((slot) => c.client.getStorageAt({ address: a, slot, blockNumber }).catch(() => null)),
  );
  const b = slotAddr(beacon);
  if (b) {
    const [r] = await multiRead(c, [{ address: b, abi: BEACON_ABI, functionName: "implementation" }], blockNumber);
    return { kind: "eip1967-beacon", implementation: val<Address>(r) ?? null, admin: slotAddr(admin), beacon: b };
  }
  const i = slotAddr(impl);
  if (i) return { kind: "eip1967", implementation: i, admin: slotAddr(admin), beacon: null };
  const old = slotAddr(oldImpl);
  if (old) return { kind: "zeppelinos", implementation: old, admin: slotAddr(oldAdmin), beacon: null };
  if (!impl || !beacon || !oldImpl) throw new Error("a proxy slot could not be read"); // unread is not "no proxy"
  return { kind: "none", implementation: null, admin: null, beacon: null };
}
const BEACON_ABI = [{ type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

/**
 * Admin capabilities a token contract can expose. Detection is a factual bytecode check: the selector of
 * at least one listed signature is pushed by the dispatcher. It proves a function with that signature exists;
 * it cannot prove what the function does, and renamed functions are not caught.
 */
export const CAPABILITIES = [
  { id: "mint", label: "Mint", what: "Can create new supply", sigs: ["mint(address,uint256)", "mint(uint256)", "mintTo(address,uint256)", "issue(uint256)"] },
  { id: "pause", label: "Pause", what: "Can halt transfers", sigs: ["pause()", "unpause()", "setPaused(bool)"] },
  { id: "blocklist", label: "Blocklist", what: "Can block or freeze specific wallets", sigs: ["blacklist(address)", "addToBlacklist(address)", "setBlacklist(address,bool)", "blacklistAddress(address,bool)", "addBlacklist(address)", "isBlacklisted(address)", "freeze(address)", "freezeAccount(address,bool)", "setBots(address[],bool)", "blockAddress(address)", "addToBlocklist(address)", "isBlocked(address)"] },
  { id: "fees", label: "Fee setter", what: "Can set or change a transfer fee or tax", sigs: ["setFee(uint256)", "setFees(uint256,uint256)", "setTaxFee(uint256)", "setBuyTax(uint256)", "setSellTax(uint256)", "setTax(uint256)", "setTaxes(uint256,uint256)", "updateFees(uint256,uint256)", "setBuyFee(uint256)", "setSellFee(uint256)", "setTransferFee(uint256)", "updateBuyFees(uint256,uint256,uint256)", "updateSellFees(uint256,uint256,uint256)"] },
  { id: "limits", label: "Tx limits", what: "Can cap transaction or wallet size", sigs: ["setMaxTxAmount(uint256)", "setMaxWallet(uint256)", "setMaxWalletSize(uint256)", "setMaxTx(uint256)", "updateMaxTxnAmount(uint256)", "updateMaxWalletAmount(uint256)", "removeLimits()"] },
  { id: "trading", label: "Trading switch", what: "Trading can be gated until enabled", sigs: ["enableTrading()", "openTrading()", "setTradingEnabled(bool)", "startTrading()", "setTrading(bool)"] },
  { id: "upgrade", label: "Self-upgrade", what: "Implementation can be swapped (UUPS)", sigs: ["upgradeTo(address)", "upgradeToAndCall(address,bytes)"] },
  { id: "roles", label: "Role control", what: "Uses role-based permissions", sigs: ["grantRole(bytes32,address)", "hasRole(bytes32,address)"] },
] as const;
export type CapabilityId = (typeof CAPABILITIES)[number]["id"];

const SEL = new Map<string, string>(CAPABILITIES.flatMap((c) => c.sigs.map((s) => [toFunctionSelector(s).slice(2), s] as [string, string])));

export function capabilitiesIn(selectors: Set<string>) {
  return Object.fromEntries(
    CAPABILITIES.map((cap) => {
      const found = cap.sigs.filter((s) => selectors.has(toFunctionSelector(s).slice(2)));
      return [cap.id, found];
    }),
  ) as Record<CapabilityId, string[]>;
}
export const knownSignature = (sel: string) => SEL.get(sel.replace(/^0x/, "").toLowerCase());

/** Runtime code of an address at a block, as a Fact. Empty code is a verified "no code". */
export async function readCode(c: IntelContext, a: Address, blockNumber?: bigint): Promise<Fact<Hex>> {
  try {
    const code = await c.client.getCode({ address: a, blockNumber });
    return verified((code ?? "0x") as Hex);
  } catch {
    return unavailable("RPC did not return bytecode");
  }
}
