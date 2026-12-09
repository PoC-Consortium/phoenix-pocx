# Integration Test Plan — Regtest (Core RPC + Electrum)

Status: layers A1 and A2 are implemented — see section 0. The sections after
it are the original plan and remain the reference for what is still to come
(layer B, mining).

## 0. Status — what is built (2026-12-09)

Layers A1 and A2 of this plan exist and run locally (Windows) and in GitHub
Actions (`.github/workflows/integration.yml`, Windows runner). Layer B (UI
journeys through the Tauri window) and the mining scenarios are not built.

| What | Where | Size | Run |
|---|---|---|---|
| Regtest kit (stdlib Python) | `web-wallet/regtest/regtest.py`, pins in `versions.json` | node + electrs + optional 2nd node, up in ~12 s | `python regtest/regtest.py up` / `down` / `run -- CMD` |
| Core suite (A2) | `web-wallet/src/testing/regtest/*.integration.spec.ts` | 86 specs, ~70 s | `npm run test:integration` |
| Electrum suite (A1) | `web-wallet/src-tauri/tests/btcx_wallet_regtest.rs` | 19 tests, ~70 s | `npm run test:regtest:electrum` |
| RPC signature snapshot | `web-wallet/regtest/rpc-help.snapshot.json` | 75 methods | `npm run test:rpc-help` |

**Every RPC call is covered, and stays covered.** Three independent nets:

1. `regtest.py rpc-inventory` extracts every `.call('method')` literal from
   `src/app` into `rpc-inventory.generated.ts` (75 methods today; CI fails if
   the file is stale).
2. `10-rpc-contract` sends each of them through the app's own service method
   and asserts every non-optional field of the TypeScript response type.
   `zz-rpc-coverage` fails the run if any inventoried method was never sent,
   was only ever rejected, or is unknown to the node.
3. `rpc-help --check` diffs the node's `help <method>` text against the
   committed snapshot — a renamed argument or changed result shows as a diff
   when the pinned node version is bumped (`rpc-help --update` to accept).

**Bumping the node or electrs:** edit `versions.json` (tag + sha256), run the
three commands above, read the failures. That is the whole procedure.

Deviations from the plan below:

- The kit is one Python script, not a Rust crate — no build step, and both
  the Karma and the cargo suites just read `BTCX_REGTEST_*` from the
  environment `regtest.py run` exports.
- Core tests run in Karma/Chrome with the real Angular services; the browser
  reaches the node through a same-origin Karma proxy. The Tauri HTTP plugin
  transport is therefore NOT exercised (same JSON-RPC body, different pipe).
- The chain runs on a mock clock two weeks in the past (`-mocktime`), which
  is what makes PoCX forging instant; a second node on the real clock stays
  in initial-block-download and is the fixture for the sync-status tests.
- Scenario ids actually implemented: WAL-01…10, RCV-01/02, SEND-01…09,
  FEE-01…06, PSBT-01…07, ASG-01…07, NODE-01…03 (Core); the `regtest_mirror_*`
  tests carry the same ids on the Electrum side.

Environment quirks the kit works around (all in electrs-btcx v0.11.1-btcx.1
unless noted):

- electrs reads blocks over REST from the hardcoded default port
  (`localhost:18443` on regtest) and ignores `--daemon-rpc-addr` for that, so
  the node must sit on 18443 whenever electrs is in the stack.
- electrs panics (`electrum.rs:220`, unwrap on an empty tip) when a client
  subscribes to headers before the first index pass has finished.
- `localhost` resolves to `::1` first on Windows; the node also binds the
  IPv6 loopback or every electrs request costs ~300 ms.
- A brand-new LevelDB directory can lose a race with a virus scanner on
  Windows; the kit retries a failed start once.

## 1. Goal

Prove, automatically and on every PR, that the wallet does the right thing
with real coins on a real chain: create a wallet, receive, send, bump fees,
build PSBTs, create forging assignments — on **both** backends:

- **Core mode** (managed / external): Bitcoin-PoCX Core over JSON-RPC.
- **Remote mode**: local BDK wallet synced over Electrum (`electrs-btcx`).

Every scenario that both backends support is tested against both, with the
same assertions ("the mirror"). The suite must run locally on Windows and
Linux and in GitHub Actions.

Out of scope: mainnet/testnet, Android/iOS device tests, visual regression,
performance, translation checks.

## 2. Where we are today

| Area | State |
| --- | --- |
| Frontend unit tests | 13 spec files, 87 tests, ~13 % statement coverage. Pure logic only. |
| Rust unit tests | ~100 `#[test]`s, mostly `btcx_wallet`. **Not run in CI** (CI does fmt, check, clippy). |
| Electrum regtest tests | `src-tauri/tests/btcx_wallet_regtest.rs`: 11 tests, all `#[ignore]`, need a hand-started bitcoind + electrs on fixed ports 18443 / 60401. Never run in CI. |
| Core RPC integration tests | None. The Core path lives in TypeScript (`CoreWalletBackend`, `WalletManagerService`, `DescriptorService`, the RPC services). |
| UI end-to-end tests | None. |

A concrete example of what this costs: Core v31 dropped `startingheight` from
`getpeerinfo` and the sync status silently lost its target. A sync-status test
against the new node would have failed the day the node was bumped.

## 3. Test architecture

Three layers, cheapest first. Most scenarios live in layers A1/A2; layer B is
a small set of user journeys.

| Layer | What runs | Covers | Speed |
| --- | --- | --- | --- |
| **A1 — Electrum backend** | Rust integration tests (`cargo test`), calling the `btcx_wallet` module directly | BDK wallet, Electrum sync, client-side assignments and PSBT | seconds per test |
| **A2 — Core backend** | TypeScript specs with Angular `TestBed`, calling `CoreWalletBackend` and the wallet services against a live node | Core RPC path, descriptor import, PSBT, assignments RPCs | seconds per test |
| **B — App end-to-end** | The real Tauri app driven through WebDriver (`tauri-driver` + WebdriverIO) | UI → seam → IPC → Rust/RPC, in both modes from one spec | tens of seconds per journey |

Three rules hold the layers together:

1. **The node is the oracle.** A test never trusts the wallet's own report of
   what it did. After a send it asks bitcoind (`getrawtransaction`,
   `gettxout`, `getmempoolentry`) what actually happened: recipient amount,
   fee, change, RBF flag, output order.
2. **One scenario catalogue, two implementations.** Section 5 gives every
   scenario an ID. A1 and A2 implement the same ID with the same assertions
   (`SEND-03` in Rust and `SEND-03` in TypeScript). A coverage script fails CI
   if an ID marked for both backends exists in only one suite.
3. **Layer B is written once.** The same journey spec runs twice, with
   `MODE=core` and `MODE=electrum`; only the fixture (node config) differs.

Layer A2 needs one enabling change: the browser test runner cannot reach
bitcoind cross-origin. Preferred fix is a test-only proxy in the test runner
config (`/rpc` → the regtest node); fallback is a headless Chrome launcher
with web security disabled. Tests do not need Tauri — outside Tauri
`RpcClientService` already uses Angular's `HttpClient`.

## 4. Regtest environment

### 4.1 Getting the binaries

Sideload, do not ship. Vendoring would add ~90 MB per platform to the repo.

- **bitcoind**: release assets of `PoC-Consortium/bitcoin` — the same source
  the app's managed-node downloader uses. Assets exist for Linux
  (x86_64, aarch64), Windows (zip) and macOS; the GitHub API publishes a
  SHA-256 digest for each.
- **electrs**: release assets of `PoC-Consortium/electrs-btcx`
  (`electrs-btcx-<ver>-x86_64-linux-gnu.tar.gz`, `…-x86_64-windows.zip`,
  aarch64 Linux). **No macOS build** — macOS runs Core-mode tests only, or
  builds electrs from source.
- **Pinning**: a `versions.toml` holds the release tag and the SHA-256 of
  each asset. The fetcher downloads, verifies, extracts into a cache
  directory (`~/.cache/phoenix-regtest/<tag>/`, `actions/cache` in CI) and
  refuses a mismatched hash.
- **Local override**: `BTCX_BITCOIND` and `BTCX_ELECTRS` point at existing
  binaries (for example the managed-node install) and skip the download.
- **Version canary**: a nightly job ignores the pin and runs against the
  latest *published* node release. Draft releases are not downloadable
  without repo access; to test a node before release it needs a prerelease
  tag, or the node repo's CI triggers this workflow.

### 4.2 The kit

One small Rust crate, `web-wallet/regtest-kit`, used as a library by the A1
tests and as a CLI by A2, B and humans:

```
regtest-kit fetch                 # download + verify + cache binaries
regtest-kit up [--electrs N]      # start stack on free ports, print JSON
regtest-kit mine <n>              # forge n blocks
regtest-kit fund <address> <amt>  # send from the miner wallet + confirm
regtest-kit down                  # stop and delete the data dir
```

`up` prints the RPC port, cookie path, Electrum URL(s) and data dir as JSON,
so every layer reads its endpoints from one place. Requirements:

- **Free ports, temp dirs.** Never 18443 / 60401, never the user's data. The
  existing tests' hardcoded endpoints become defaults that the kit overrides.
- **App data isolation.** Each test gets its own `PHOENIX_DATA_DIR` (the
  override already exists in `lib.rs`).
- **Clean teardown**, including on test failure; logs (bitcoind `debug.log`,
  electrs log) are kept and uploaded as CI artifacts when a job fails.

### 4.3 Chain recipe (measured 2026-12-09, node v31.3.0, Windows)

- Node start to first RPC answer: ~0.6 s.
- PoCX regtest refuses to forge without help: "block not yet forgeable, wait
  120 seconds or enable setmocktime". With mock time enabled it forges at
  once, and **every block advances the tip timestamp by exactly 120 s**.
- The existing helper sets mock time to `now + 3600` per block, so the chain
  runs hours ahead of the wall clock. Avoid that: start the node with
  `-mocktime=<now − 14 days>` and `-maxtipage=<1 year>`. Verified: 150 blocks
  forged in a single `generatetoaddress` call (9.4 s), `initialblockdownload`
  false, tip still 13.8 days behind the wall clock — headroom for roughly
  10,000 more blocks before the chain reaches "now".
- `-maxtipage` also removes the known electrs stall ("waiting for 0 blocks
  (IBD)") after a node restart.
- Coinbase is 10 BTCX and matures after 100 blocks; 150 blocks give the miner
  wallet 500 spendable BTCX.
- Node flags: `-regtest -server -rest -txindex -fallbackfee=0.0001
  -rpcbind=127.0.0.1 -rpcallowip=127.0.0.1 -listen=0` (`-rest` and `-txindex`
  are for electrs).

Optional later speed-up: cache the pre-mined data dir as a snapshot.

### 4.4 Electrum stack

- `electrs --network regtest --daemon-dir <node datadir> --db-dir <temp>`
  with its Electrum address on a free port; it authenticates with the node's
  cookie.
- **Readiness**: the kit polls `blockchain.headers.subscribe` until the
  electrs height equals the node height. Every "mine" helper waits for this
  before returning, so tests never race the indexer.
- **Failover tests**: `up --electrs 2` starts two electrs instances on the
  same node; the test kills the primary.
- **Reorg and sync tests** need a second bitcoind (`up --nodes 2`), connected
  with `addnode`, so that one node can be held back or fed a competing chain.

### 4.5 Test isolation on a shared chain

- One stack per test binary / spec file, not per test (startup + 150 blocks
  is ~10 s).
- Every test creates its own wallets from fresh seeds and funds them from the
  miner wallet; assertions are relative to that wallet only.
- Tests that depend on block height or mempool state (assignment delays, RBF,
  CPFP, locktime, reorg) run serially; reorg tests get a private stack.

## 5. Scenario catalogue

Columns: **C** = Core suite (A2), **E** = Electrum suite (A1), **U** = part of
a UI journey (B). ✔ = exists today, ● = planned, – = not applicable (the
backend's capability matrix switches the feature off; the test then asserts
the action is hidden or rejected cleanly).

### 5.1 Wallet lifecycle (`WAL`)

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| WAL-01 | Create wallet, 24-word seed | Wallet opens; first address has the regtest prefix `rpocx1q…`; balance 0 | ● | ✔ | ● |
| WAL-02 | Create with BIP39 passphrase (25th word) | Addresses differ from the same seed without passphrase; restore with passphrase recovers funds, without it shows 0 | ● | ● | ● |
| WAL-03 | Restore from 12 and from 24 words | Funded wallet restored: balance and history match the original | ● | ● | ● |
| WAL-04 | Restore picks the funded derivation branch | Probe selects the branch that holds coins | – | ✔ | |
| WAL-05 | **Cross-backend derivation parity** | Same mnemonic → identical first address, identical address at index n, on Core and Electrum | ● | ● | |
| WAL-06 | Import descriptor wallet | Balance and history appear | ● | ✔ | |
| WAL-07 | Import WIF (single address) | Funds visible and spendable | ● | ✔ | |
| WAL-08 | Watch-only wallet | Balance visible; signing refused | ● | – | ● |
| WAL-09 | Multisig 2-of-3 wallet, incl. 25th word | Address matches independent derivation; spend needs two signers | ● | – | |
| WAL-10 | Several named wallets; switch, close | Balances stay separate; only one open at a time in remote mode | ● | ✔ | ● |
| WAL-11 | Rename wallet / group | Funds and history preserved | – | ✔ | |
| WAL-12 | Delete wallet | Moves to `.trash`, never erased; name reusable | – | ● | |
| WAL-13 | At-rest encryption: lock, unlock, wrong passphrase | Signing blocked while locked; error on wrong passphrase; Core: `encryptwallet`, change passphrase | ● | ● | ● |
| WAL-14 | Wallet survives app restart | Reopen shows same balance, history, current address | ● | ● | ● |
| WAL-15 | **Upgrade fixture** | A wallet database written by the previous release opens and shows the right balance | | ● | |

### 5.2 Receive (`RCV`)

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| RCV-01 | New address | Valid for the network; never repeats | ● | ● | ● |
| RCV-02 | Current address stable until used | Same address until it receives or the user asks for a new one | ● | ✔ | |
| RCV-03 | Receive unconfirmed → confirmed | Pending balance first, trusted after 1 block; tx list entry updates | ● | ✔ | ● |
| RCV-04 | Address types | Legacy, P2SH-SegWit, Bech32, Bech32m each receive and spend | ● | – | |
| RCV-05 | Labels | Label stored and listed | ● | – | |
| RCV-06 | Address enumeration | All used/exposed addresses listed, including after restore | ● | ● | |
| RCV-07 | Coinbase maturity | Mining reward shows as immature for 100 blocks, then spendable | ● | ● | |

### 5.3 Send (`SEND`) — node is the oracle for every row

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| SEND-01 | Basic send | Recipient output = amount exactly; balance drops by amount + fee | ● | ✔ | ● |
| SEND-02 | Prepare → confirm → commit | The broadcast tx equals the prepared one: same inputs, outputs, fee as shown in the dialog | ● | ● | ● |
| SEND-03 | Subtract fee from amount (#222) | Recipient gets amount − fee; change output kept; wallet is **not** swept | ● | ✔ | ● |
| SEND-04 | Send entire balance | Zero balance afterwards, no change output | ● | ● | |
| SEND-05 | Custom fee rate, incl. 0.1 sat/vB | Achieved rate within rounding of the requested rate | ● | ● | |
| SEND-06 | Fee presets | Presets never go below the 1 sat/vB floor | ● | ● | |
| SEND-07 | RBF flag on/off | Input sequence numbers as requested | ● | ● | |
| SEND-08 | To every output type | P2PKH, P2SH, P2WPKH, P2WSH, P2TR recipients all confirm | ● | ● | |
| SEND-09 | Insufficient funds | Backend error surfaces verbatim; nothing broadcast | ● | ● | ● |
| SEND-10 | Dust amount | Backend error surfaces verbatim (no client-side pre-check) | ● | ● | |
| SEND-11 | Wrong-network or malformed address | Rejected before any tx is built | ● | ● | ● |
| SEND-12 | Spend unconfirmed change | Second send works before the first confirms | ● | ● | |
| SEND-13 | Many small UTXOs | Coin selection succeeds; fee matches size | ● | ● | |
| SEND-14 | Send while locked | Unlock prompt first; cancel leaves nothing broadcast | ● | ● | ● |
| SEND-15 | Send to self | Balance drops by fee only | ● | ● | |
| SEND-16 | Chain-only broadcast | Tx broadcast over Electrum without the wallet open | – | ✔ | |

### 5.4 Fee bumping (`FEE`)

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| FEE-01 | RBF bump | Replacement in mempool, original gone, recipient unchanged, new rate ≥ requested | ● | ● | ● |
| FEE-02 | Bump a non-RBF tx | Clean error | ● | ● | |
| FEE-03 | CPFP | Parent + child package rate = target (not double-counted) | ● | – | ● |
| FEE-04 | Abandon transaction | Inputs spendable again | ● | – | |

### 5.5 History, coins, sync (`SYNC`)

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| SYNC-01 | Transaction list pagination | Limit/offset stable, no duplicates or gaps | ● | ✔ | |
| SYNC-02 | Transaction detail | Amounts, fee, confirmations match the node | ● | ● | ● |
| SYNC-03 | Coins list | UTXO set equals `scantxoutset` for the wallet's descriptors; change flags correct | ● | ● | |
| SYNC-04 | Reorg, 1 and 3 blocks deep | Confirmed tx returns to pending; balances correct; re-confirms on the new chain | ● | ● | |
| SYNC-05 | Double-spent by reorg | Conflicted tx no longer counted | ● | ● | |
| SYNC-06 | Chain info | Height and base target match the node | ● | ● | |
| SYNC-11 | Chain verification before trust | Server with the right genesis and unpruned history is accepted on sync and restore (exists); a wrong-chain server is rejected (to add) | – | ✔ | |
| SYNC-07 | Sync status during initial sync | Two nodes: fresh node syncing from a 500-block peer reports header → block phases with a non-zero target (regression for the v31 `startingheight` removal) | ● | – | ● |
| SYNC-08 | Electrum failover | Primary killed → wallet keeps syncing on the secondary; health indicator reflects it | – | ● | ● |
| SYNC-09 | Backend restart | Node or electrs restarted mid-session → wallet recovers without restart | ● | ● | |
| SYNC-10 | Sync event drives refresh | New block → `btcx-wallet:sync` → balance updates with no polling | – | ● | ● |

### 5.6 PSBT (`PSBT`)

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| PSBT-01 | Create funded → sign → finalize → broadcast | Tx confirms; equals the decoded PSBT | ● | ● | ● |
| PSBT-02 | Decode and analyze | Fields match the node's `decodepsbt` | ● | ● | |
| PSBT-03 | Advanced options | Coin control, OP_RETURN data, locktime, subtract-fee honoured | ● | ● | |
| PSBT-04 | Combine partial signatures | Two signers' PSBTs combine and finalize | ● | ● | |
| PSBT-05 | **Cross-backend interop** | PSBT created in Core, signed by the Electrum wallet of the same seed, and the reverse | ● | ● | |
| PSBT-06 | Foreign PSBT | Wallet refuses to sign inputs it does not own; reports them correctly | ● | ● | |
| PSBT-07 | Join PSBTs, test mempool accept | Work in Core; hidden in remote | ● | – | |

### 5.7 Forging assignments (`ASG`) — regtest delays: 4 blocks to activate, 8 to revoke

| ID | Scenario | Key assertions | C | E | U |
| --- | --- | --- | --- | --- | --- |
| ASG-01 | Create assignment | Tx has `POCX <plot><forge>` OP_RETURN at output 0, spends a plot-address UTXO, is RBF; state: assigning → assigned after 4 blocks | ● | ● | ● |
| ASG-02 | Revoke assignment | `XCOP <plot>`; state: revoking → revoked after 8 blocks | ● | ● | ● |
| ASG-03 | **Status parity** | At every height through the lifecycle, the Electrum-derived status equals the node's `get_assignment` | | ● | |
| ASG-04 | No UTXO at plot address | Clear error, nothing broadcast | ● | ● | |
| ASG-05 | Cross-backend | Assignment created in Core is seen by the Electrum wallet of the same seed, and the reverse | ● | ● | |
| ASG-06 | Plot address parity | `btcx_wallet_first_address` equals the Core path's plot address | ● | ● | |
| ASG-07 | Reorg across activation | Status falls back and recovers | ● | ● | |

### 5.8 Node and mining (`NODE`, `MINE`)

| ID | Scenario | Key assertions | Layer |
| --- | --- | --- | --- |
| NODE-01 | External node, cookie auth and user/password auth | App connects, shows height | B |
| NODE-02 | Managed node download | Release fetched, hash verified, extracted, node starts and stops cleanly (network-dependent → nightly only) | Rust |
| NODE-03 | Node goes away | Connection-lost state shown; recovers when it returns | B |
| MINE-01 | Solo mining on regtest | A tiny plot forges a block through the real miner, reward reaches the wallet | spike first |
| MINE-02 | Mining with an active assignment | Reward goes to the forging address | spike first |

MINE needs a spike before it is planned: smallest usable plot size and
whether a regtest node accepts real deadline submissions fast enough for CI.

### 5.9 UI journeys (layer B)

Six journeys, each run in `core` and `electrum` mode:

1. **First run**: node setup → create wallet → write down and verify words → dashboard.
2. **Receive and send**: copy address → fund → balance updates → send → confirm dialog shows real fee → tx in history.
3. **Restore**: restore the journey-1 seed → same balance and history.
4. **Fee bump**: send low-fee RBF tx → bump from the transaction list.
5. **PSBT**: build → sign → broadcast in the PSBT page.
6. **Assignment**: create → watch state change over 4 blocks → revoke.

`tauri-driver` supports Windows and Linux; macOS is not supported. The first
task of the phase is a one-journey spike to confirm it works with this app on
`ubuntu-latest` under `xvfb`.

## 6. CI

New workflow `integration.yml`, separate from `ci.yml` so the fast checks stay
fast.

| Job | Runner | Trigger | Content |
| --- | --- | --- | --- |
| `rust-unit` | ubuntu | every PR (add to `ci.yml`) | `cargo test --features mining,wallet --lib` — the ~100 tests that run nowhere today |
| `regtest-electrum` | ubuntu | every PR | kit `up`, `cargo test --test btcx_wallet_regtest -- --ignored --test-threads=1` |
| `regtest-core` | ubuntu | every PR | kit `up`, TypeScript integration specs |
| `parity` | ubuntu | every PR | Cross-backend IDs (WAL-05, PSBT-05, ASG-05) + catalogue coverage check |
| `e2e` | ubuntu + windows | nightly, and on PRs labelled `e2e` | Build app, six journeys × two modes |
| `canary` | ubuntu | nightly | Electrum + Core suites against the latest published node release, unpinned |

Binaries are cached by release tag; failure uploads node and electrs logs and,
for `e2e`, screenshots. The PR-blocking jobs should stay under about ten
minutes each; anything slower moves to nightly.

## 7. Rollout

| Phase | Deliverable | Result |
| --- | --- | --- |
| 0 | `rust-unit` job in CI | Existing unit tests protect PRs |
| 1 | `regtest-kit` (fetch, up, mine, fund, down) + `regtest-electrum` job running the 11 existing tests, ported to kit endpoints and the past-anchored chain | Electrum path covered in CI |
| 2 | Extend Electrum suite: SEND, FEE, SYNC, PSBT, ASG rows marked ● | Electrum column complete |
| 3 | Core suite: test-runner proxy, wallet helpers, then the same IDs | Core column complete |
| 4 | Parity tests and the catalogue coverage check | The mirror is enforced |
| 5 | Reorg, failover, two-node sync, upgrade fixtures; nightly canary | Resilience and node-drift coverage |
| 6 | Layer B: spike, then six journeys × two modes | End-to-end coverage |
| 7 | Mining spike, then MINE rows if feasible | Mining coverage |

Phases 0 and 1 are small and deliver most of the early value. Phase 3 is the
largest single block of work, because no Core-side integration test exists.

## 8. Open decisions

1. **Core suite runner**: Karma with a proxy now, or migrate unit tests to
   Vitest first (Angular 22 offers the migration) and build A2 on that.
   Recommendation: Karma now; do not couple this plan to a runner migration.
2. **Kit language**: Rust crate (recommended — A1 links it directly, one
   toolchain) versus a Node script.
3. **Pre-release node testing**: publish prerelease tags in
   `PoC-Consortium/bitcoin`, or have the node repo trigger this workflow.
4. **macOS**: accept Core-only coverage, or add a macOS electrs build to
   `electrs-btcx` releases.
5. **E2E on PRs**: nightly + label (recommended) versus every PR.

## 9. Risks

- **Flakiness from timing.** Mitigation: every wait is a poll on a condition
  (electrs height, mempool entry, balance) with a timeout, never a sleep.
- **Shared-chain interference.** Mitigation: per-test wallets, relative
  assertions, serial execution for height-sensitive tests.
- **Node drift.** The pinned version protects PRs; the canary reports drift
  without blocking them.
- **Two implementations of one scenario diverge.** Mitigation: the catalogue
  coverage check, and keeping assertions in terms of the node's view.
