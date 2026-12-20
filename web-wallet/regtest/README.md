# Regtest kit

A throw-away Bitcoin-PoCX regtest chain for the integration suites: a real
`bitcoind`, optionally `electrs` and a second (still-syncing) node. The
binaries are the published releases pinned in `versions.json`, downloaded to
`.cache/` and checksum-verified. Needs Python 3.10+ (stdlib only).

```text
npm run test:integration        Core suite   (Angular services → node RPC)
npm run test:regtest:electrum   Electrum suite (Rust/BDK → electrs → node)
npm run test:rpc-help           node `help` of every used RPC vs. snapshot

python regtest/regtest.py up [--electrs N] [--peer]   start, print endpoints
python regtest/regtest.py status | mine N | fund ADDR AMOUNT | down
python regtest/regtest.py run [--electrs N] [--peer] -- CMD...
python regtest/regtest.py rpc-inventory [--write|--check]
python regtest/regtest.py rpc-help --check|--update
```

`run` starts a stack, exports `BTCX_REGTEST_*` (RPC URL/credentials, miner
wallet, Electrum URLs, data dir), runs the command, and tears the stack down;
logs are kept under `.run/` when the command fails.

To test a locally built node or electrs, point `BTCX_BITCOIND` / `BTCX_ELECTRS`
at the executable. To move to a new release, edit `versions.json`.

Background, scenario catalogue and known quirks: `docs/INTEGRATION-TEST-PLAN.md`.
