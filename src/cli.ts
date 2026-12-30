#!/usr/bin/env node
import type { AddressInfo } from "node:net";
import { getAddress, isAddress } from "viem";
import { activeChain } from "./config.js";
import { close } from "./db.js";
import { serve } from "./http.js";
import { analyzeWallet, intelContext, scanToken } from "./intel/index.js";
import { sync, type Coverage } from "./sync.js";

const USAGE = `soreya-indexer, for ${activeChain.name} (chain ${activeChain.id})

  sync token|wallet <address> [seconds]   index Transfer logs, 60 seconds unless told
  token <address>                         full token report as JSON
  wallet <address>                        full wallet report as JSON
  serve [port]                            answer over HTTP on 127.0.0.1, port 4196 unless told`;

const [cmd, ...args] = process.argv.slice(2);
const json = (v: unknown) => console.log(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
const usage = (): never => {
  console.error(USAGE);
  process.exit(2);
};
const address = (s?: string) => (s && isAddress(s, { strict: false }) ? getAddress(s) : usage());

if (cmd === "serve") {
  const s = await serve(Number(args[0]) || 4196);
  console.log(`http://127.0.0.1:${(s.address() as AddressInfo).port}/v2`);
} else if (cmd === "sync" && (args[0] === "token" || args[0] === "wallet")) {
  const a = address(args[1]), end = Date.now() + (Number(args[2]) || 60) * 1000;
  let c: Coverage;
  do {
    c = await sync(args[0], a, Math.min(10_000, end - Date.now()));
    console.error(`${c.percent}%  ${c.note}`);
  } while (!c.complete && !c.capped && Date.now() < end);
  json(c);
  await close();
} else if (cmd === "token" || cmd === "wallet") {
  const a = address(args[0]);
  const s = await serve(0);
  const ctx = { ...intelContext(), indexer: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v2` };
  json(await (cmd === "token" ? scanToken(ctx, a) : analyzeWallet(ctx, a)));
  s.close();
  s.closeAllConnections();
  await close();
} else usage();
