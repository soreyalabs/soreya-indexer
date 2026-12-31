<p align="center">
  <a href="https://soreya.run/scanner"><img src=".github/assets/banner.png" alt="SOREYA Indexer. Every holder, from public logs. Transfer index and readers for X Layer." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/soreyalabs/soreya-indexer/actions/workflows/test.yml"><img src="https://github.com/soreyalabs/soreya-indexer/actions/workflows/test.yml/badge.svg" alt="Test status"></a>
  <a href="https://www.okx.com/xlayer"><img src="https://img.shields.io/badge/X_Layer-chain_196-55E6A5?style=flat-square&labelColor=171717" alt="X Layer: chain 196"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-20%2B-F5F5F5?style=flat-square&labelColor=171717" alt="Node.js: 20 or newer"></a>
</p>

**$SORE contract address on X Layer**

```
0xBE8BD43cF1258C0Eb0fFB162c68c2De209434d9f
```

An index of ERC-20 transfers on X Layer, and the token and wallet readers that sit on top of it. It needs only the chain's public RPC: no explorer API, no key, no paid service. [Token Scanner](https://soreya.run/scanner) and [Wallet Intelligence](https://soreya.run/wallet) run on this code.

[Try it](#try-it) · [How it indexes](#how-it-indexes) · [Use it in code](#use-it-in-code) · [HTTP API](#http-api) · [Configuration](#configuration) · [Limits](#limits)

## Try it

```bash
git clone https://github.com/soreyalabs/soreya-indexer
cd soreya-indexer
npm install
npx soreya-indexer token 0xB6CEceAB302E2E4948951eE7843FC24E92933061
```

There is no database to install. By default the index lives in an embedded PostgreSQL in `.soreya-index`.

| Command | Does |
|---|---|
| `sync token\|wallet <address> [seconds]` | Indexes, 60 seconds unless told, and prints how far it got |
| `token <address>` | Full token report as JSON |
| `wallet <address>` | Full wallet report as JSON |
| `serve [port]` | Answers over HTTP on this computer |

## How it indexes

```mermaid
flowchart LR
    A[Address] --> B["Find where it starts, or drop blocks a reorg replaced"]
    B --> C["Read new blocks, then older ones"]
    C --> D[(PostgreSQL)]
    D -- history complete --> E[Holders and counts]
    D -- still partial --> F["Transfers so far; holders unavailable, with the reason"]
```

- **Reorgs.** The hash of the newest stored block is checked on every sync. If it changed, the last 5,000 blocks are dropped and read again. Indexing stays 15 blocks behind the head.
- **Small steps.** X Layer's public RPC reads 100 blocks at a time. Each step is saved, so any later call continues where the last one stopped.
- **Patient at first.** That RPC also limits how often it answers. Finding a token's creation takes up to half a minute, and a busy history several more. Run `sync` again to continue.
- **One sync per target.** A lease row keeps two processes from indexing the same address, and works behind a connection pooler.
- **Partial never passes for complete.** Every answer carries `coverage`: which blocks are indexed, and whether that is all of them.

## Use it in code

Install the release:

```bash
npm install https://github.com/soreyalabs/soreya-indexer/releases/download/v0.1.0/soreya-indexer-0.1.0.tgz
```

```ts
import { close, index, sync } from "soreya-indexer";

const token = "0xBE8BD43cF1258C0Eb0fFB162c68c2De209434d9f";
const coverage = await sync("token", token, 90_000); // milliseconds to spend at most
const holders = await index.holders(token);
console.log(coverage.note, holders.items);
await close();
```

`scanToken()` and `analyzeWallet()` build full reports. They work without an index too; whatever needs one is then marked unavailable. Every value says where it came from:

| `status` | Meaning |
|---|---|
| `verified` | Read from the chain at the report's block |
| `indexed` | Taken from the index |
| `derived` | Computed from the two above; `basis` says how |
| `unavailable` | Couldn't be measured; `reason` says why |

A holder list is ranked from the index, then each balance is read again with `balanceOf`. Differences are counted in `holders.mismatches`.

[`examples/holders.ts`](examples/holders.ts) prints the largest holders of a token, once its whole history is indexed.

## HTTP API

`soreya-indexer serve` answers part of the Blockscout v2 API under `http://127.0.0.1:4196/v2`:

| Path | Returns |
|---|---|
| `/tokens/{address}/holders` | Top 50 holders |
| `/tokens/{address}/counters` | Holder and transfer counts |
| `/tokens/{address}/transfers` | Latest 50 transfers |
| `/addresses/{address}/token-balances` | Tokens the wallet moved |
| `/addresses/{address}/token-transfers` | Its latest 50 transfers |
| `/addresses/{address}/transactions` | Its token transactions; `before_block` pages back |
| `/addresses/{address}/tabs-counters` | Its transfer count |

It listens on `127.0.0.1` and has no log-in or rate limit. Put your own in front before exposing it.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `CHAIN_ID` | `196` | `1952` for X Layer Testnet. Any other number is refused |
| `RPC_URL` | X Layer's public RPC | Used for every read |
| `INDEXER_RPC_URL` | `RPC_URL` | A separate RPC for indexing |
| `INDEXER_LOG_SPAN` | `100` | Blocks per log request. Raise it only if your RPC allows more |
| `DATABASE_URL` | none | A PostgreSQL server. Needed when several processes share the index |
| `INDEX_DIR` | `.soreya-index` | Folder of the embedded database |
| `INDEXER_URL` | `http://127.0.0.1:4196/v2` | Where the readers look for the index |
| `INDEXER_ROW_CAP` | `40000` | Transfers kept per address |
| `INDEXER_TOTAL_CAP` | `200000` | Transfers kept in all |

A database holds one network. Opening it with another chain id is refused.

## Limits

- **History.** At 100 blocks a request, a token created in the last week is indexed from its creation. Older tokens and wallets get about one day.
- **ERC-20 only.** NFTs, plain OKB transfers, labels, source verification and creators aren't indexed.
- **Probes aren't verdicts.** A function found in bytecode exists; that says nothing about who can call it. There is no risk score.
- **No USD prices or transfer taxes.** Both are reported as unavailable.

## Tests

```bash
npm test            # against a stand-in chain, no network
npm run test:live   # against X Layer: an indexed transfer must match its receipt
```

`soreya-indexer/testing` exports the stand-in chain for use in your own tests.

## Security

The package reads the chain and never signs or sends. Names and symbols come from contracts anyone can deploy, so treat them as untrusted text. Report a vulnerability privately through this repository's Security tab, not in an issue.

## Links

[soreya.run](https://soreya.run) · [Documentation](https://github.com/soreyalabs/soreya-docs) · [App source](https://github.com/soreyalabs/soreya-app) · [x.com/soreyarun](https://x.com/soreyarun)

No licence is granted for this code. All rights reserved.
