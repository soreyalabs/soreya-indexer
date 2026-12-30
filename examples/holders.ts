// The largest holders of a token:   npx tsx examples/holders.ts <token> [seconds]
import { formatUnits } from "viem";
import { close, index, sync } from "../src/index.js";

const [token = "0xBE8BD43cF1258C0Eb0fFB162c68c2De209434d9f", seconds = "90"] = process.argv.slice(2);
console.log((await sync("token", token, Number(seconds) * 1000)).note);
const h = await index.holders(token);
if ("unavailable" in h && h.unavailable) console.log(h.unavailable);
for (const x of h.items.slice(0, 10)) console.log(x.address.hash, formatUnits(BigInt(x.value), 18));
await close();
