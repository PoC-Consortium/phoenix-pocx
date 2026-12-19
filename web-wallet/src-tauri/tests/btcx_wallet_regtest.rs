//! Regtest end-to-end smoke test for the nodeless BTCX wallet backend.
//!
//! Ignored by default — it needs a LOCAL regtest stack already running:
//! - bitcoind (Bitcoin PoCX) with RPC on 127.0.0.1:18443, cookie auth, and
//!   a loaded, funded miner wallet
//! - electrs with its Electrum endpoint on tcp://127.0.0.1:60401
//!
//! Run with:
//! ```text
//! BTCX_REGTEST_COOKIE=<path to .cookie> \
//!   cargo test --test btcx_wallet_regtest -- --ignored --nocapture
//! ```
//!
//! What it exercises (gate M3's send/receive on regtest):
//! 1. fresh seed via seedstore → wallet open (BIP-84 / BTCX coin type)
//! 2. new address carries the regtest BTCX HRP (`rpocx1q...`)
//! 3. background sync completes; fresh balance is 0
//! 4. the node's miner wallet funds the address, a block is mined
//!    (`setmocktime` + `generatetoaddress`), the worker picks it up
//! 5. the wallet sends part of it back (build/sign/broadcast over
//!    Electrum), the spend confirms, the balance drops by amount + fee

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use phoenix_pocx_lib::btcx_wallet::commands::{
    create_wallet_impl, current_address_of, import_descriptor_wallet_impl, rename_wallet_impl,
    restore_wallet_impl, select_wallet_impl, tx_display_address, wallet_transactions_impl,
};
use phoenix_pocx_lib::btcx_wallet::config::{DescriptorKindCfg, DescriptorPolicy, WalletNetwork};
use phoenix_pocx_lib::btcx_wallet::manager::{
    candidate_spks, open_wallet, probe_all_branches, select_restore_policy,
};
use phoenix_pocx_lib::btcx_wallet::state::broadcast_tx_over_electrum;
use phoenix_pocx_lib::btcx_wallet::SharedBtcxWalletState;

/// Endpoints come from the regtest kit (`web-wallet/regtest/regtest.py run`
/// exports them); the fallbacks are the defaults of a hand-started stack.
fn env_or(key: &str, fallback: &str) -> &'static str {
    Box::leak(
        std::env::var(key)
            .unwrap_or_else(|_| fallback.to_string())
            .into_boxed_str(),
    )
}

static ELECTRUM_URL_CELL: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
static RPC_ADDR_CELL: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();

fn electrum_url() -> &'static str {
    ELECTRUM_URL_CELL.get_or_init(|| env_or("BTCX_REGTEST_ELECTRUM_URL", "tcp://127.0.0.1:60401"))
}

fn rpc_addr() -> &'static str {
    RPC_ADDR_CELL.get_or_init(|| {
        let port = env_or("BTCX_REGTEST_RPC_PORT", "18443");
        Box::leak(format!("127.0.0.1:{port}").into_boxed_str())
    })
}

fn cookie_path() -> String {
    std::env::var("BTCX_REGTEST_COOKIE").unwrap_or_else(|_| {
        r"C:\code\pocx\electrum\electrs\testkit\regtest-data\regtest\.cookie".to_string()
    })
}

/// Tiny base64 encoder (RFC 4648) — enough for HTTP basic auth without
/// pulling a crate into the dev-dependencies.
fn base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Minimal JSON-RPC-over-HTTP call to the regtest node (cookie auth,
/// `Connection: close`) — std-only so the test adds no HTTP client dep.
fn rpc(wallet: Option<&str>, method: &str, params: serde_json::Value) -> serde_json::Value {
    let cookie = std::fs::read_to_string(cookie_path())
        .unwrap_or_else(|e| panic!("reading RPC cookie {}: {e}", cookie_path()));
    let auth = base64(cookie.trim().as_bytes());
    let path = match wallet {
        Some(name) => format!("/wallet/{name}"),
        None => "/".to_string(),
    };
    let body = serde_json::json!({
        "jsonrpc": "1.0",
        "id": "btcx-wallet-smoke",
        "method": method,
        "params": params,
    })
    .to_string();
    let rpc_addr = rpc_addr();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {rpc_addr}\r\nAuthorization: Basic {auth}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut stream = TcpStream::connect(rpc_addr)
        .unwrap_or_else(|e| panic!("connecting to bitcoind RPC at {rpc_addr}: {e}"));
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    let response = String::from_utf8_lossy(&response);
    let json_body = response
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .unwrap_or(&response);
    let parsed: serde_json::Value = serde_json::from_str(json_body.trim())
        .unwrap_or_else(|e| panic!("{method}: bad RPC response ({e}): {json_body}"));
    assert!(
        parsed["error"].is_null(),
        "{method} failed: {}",
        parsed["error"]
    );
    parsed["result"].clone()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// Hand the node back its real clock after a test that nudged it. Under the
/// regtest kit the mock clock is the chain's anchor and must stay set.
fn restore_node_clock() {
    if std::env::var_os("BTCX_REGTEST_RPC_URL").is_none() {
        rpc(None, "setmocktime", serde_json::json!([0]));
    }
}

/// Nudge the node's clock past the PoC deadline and mine one block to
/// `miner_addr`. The mock time must beat EVERY consensus clock: the
/// median-time-past rule AND PoCX's monotonic tip-timestamp rule — each
/// mined block escalates the tip timestamp by ~1h, so after a few blocks
/// `now + 3600` alone falls behind the tip (`time-too-old`). The tip's
/// `time` from getblockchaininfo covers that.
fn mine_block(miner_addr: &str) {
    // The regtest kit starts the node on a mock clock anchored in the past,
    // where forging needs no nudge — and nudging to `now + 3600` would throw
    // the anchored chain ahead of the wall clock.
    if std::env::var_os("BTCX_REGTEST_RPC_URL").is_some() {
        rpc(
            None,
            "generatetoaddress",
            serde_json::json!([1, miner_addr]),
        );
        return;
    }
    let info = rpc(None, "getblockchaininfo", serde_json::json!([]));
    let mediantime = info["mediantime"].as_u64().unwrap();
    let tip_time = info["time"].as_u64().unwrap_or(mediantime);
    rpc(
        None,
        "setmocktime",
        serde_json::json!([now_secs().max(mediantime).max(tip_time) + 3600]),
    );
    rpc(
        None,
        "generatetoaddress",
        serde_json::json!([1, miner_addr]),
    );
}

#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_end_to_end() {
    let params = &params_btcx::BTCX_REGTEST;
    let dir = tempfile::tempdir().unwrap();

    // 1. Fresh seed (never-plaintext at rest) → wallet seed → bdk wallet.
    //    24 words — the app's create default (`btcx_wallet_generate_mnemonic`);
    //    the restore-probe test below keeps exercising 12-word seeds.
    let mut store = seedstore::SeedStore::open(dir.path(), None).unwrap();
    let mnemonic = store.create_seed(None, 24).unwrap();
    assert_eq!(mnemonic.split_whitespace().count(), 24);
    let seed = chain_keys::WalletSeed::from_mnemonic(&mnemonic, "").unwrap();

    let db = dir
        .path()
        .join("regtest")
        .join("wallet")
        .join("btcx.sqlite");
    let handle = open_wallet(&db, params, &seed, DescriptorPolicy::default()).unwrap();

    // Pooled-style chain connection for the backend, a private one for the
    // worker — the same split the app runtime uses.
    let chain = Arc::new(chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap());
    let worker_chain =
        Arc::new(chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap());
    let worker = chain_electrum::SyncWorker::spawn("btcx", worker_chain, &handle);
    let backend = chain_wallet::BdkWalletBackend::new(
        params,
        chain,
        Vec::new(),
        Some((handle.clone(), worker.clone())),
    );

    // 2. Fresh receive address: regtest BTCX P2WPKH bech32.
    let address = backend.wallet_new_address().unwrap();
    assert!(
        address.starts_with("rpocx1q"),
        "expected an rpocx1q... address, got {address}"
    );

    // 3. First sync completes against the live electrs; nothing owned yet.
    assert!(
        worker.wait_first_sync(Duration::from_secs(30)),
        "first sync did not complete — is electrs up on {}?",
        electrum_url()
    );
    assert_eq!(backend.wallet_balance().unwrap(), 0);

    // 4. Fund the fresh address from the node's miner wallet and mine a
    //    block. PoCX regtest blocks need the clock nudged past the
    //    deadline, hence setmocktime before generatetoaddress.
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let fund_txid = rpc(
        Some(&wallet_name),
        "sendtoaddress",
        serde_json::json!([address, 0.5]),
    );
    println!("funded {address} with 0.5 BTCX: {fund_txid}");
    mine_block(&miner_addr);

    // The worker's next pass folds the confirmed funding in.
    let mut funded = 0u64;
    for _ in 0..30 {
        worker.poke();
        std::thread::sleep(Duration::from_secs(1));
        funded = backend.wallet_balance().unwrap();
        if funded > 0 {
            break;
        }
    }
    assert_eq!(
        funded, 50_000_000,
        "expected the confirmed 0.5 BTCX funding, balance is {funded} sat"
    );

    // 5. Send 0.1 BTCX back: coin-select, sign, broadcast over Electrum.
    let spend_txid = backend
        .wallet_send(
            &miner_addr,
            10_000_000,
            chain_electrum::SendFee::RatePerKvb(2000),
        )
        .unwrap();
    assert_eq!(spend_txid.len(), 64, "txid: {spend_txid}");
    println!("sent 0.1 BTCX back to the miner: {spend_txid}");

    // Confirm the spend and watch the balance drop by amount + fee.
    mine_block(&miner_addr);
    let mut after = funded;
    for _ in 0..30 {
        worker.poke();
        std::thread::sleep(Duration::from_secs(1));
        after = backend.wallet_balance().unwrap();
        if after != funded && after < funded - 10_000_000 {
            break;
        }
    }
    assert!(
        after < funded - 10_000_000 && after > funded - 10_000_000 - 100_000,
        "balance after the spend should be funded - 0.1 BTCX - a small fee, got {after}"
    );

    // The activity feed shows both movements, newest first.
    let activity = backend.wallet_transactions().unwrap();
    assert_eq!(activity.len(), 2);
    assert_eq!(activity[0].direction, "sent");
    assert_eq!(activity[0].amount_sat, 10_000_000);
    assert_eq!(activity[1].direction, "received");
    assert_eq!(activity[1].amount_sat, 50_000_000);

    // 6. Display addresses (the btcx_wallet_transactions enrichment): the
    //    send shows the counterparty, the receive our funded address.
    {
        let entry = handle.lock().unwrap();
        assert_eq!(
            tx_display_address(
                &entry,
                WalletNetwork::Regtest,
                &activity[0],
                &tx_of(&entry, &activity[0].txid)
            )
            .as_deref(),
            Some(miner_addr.as_str()),
            "sent entry shows the counterparty output address"
        );
        assert_eq!(
            tx_display_address(
                &entry,
                WalletNetwork::Regtest,
                &activity[1],
                &tx_of(&entry, &activity[1].txid)
            )
            .as_deref(),
            Some(address.as_str()),
            "received entry shows our receiving address"
        );
    }

    // 7. Send-all (the mobile MAX path): sweep the rest back to the miner
    //    and the balance must hit zero; the sweep has no change output and
    //    still resolves the counterparty as its display address.
    let sweep_txid = backend
        .wallet_send_all(&miner_addr, chain_electrum::SendFee::RatePerKvb(2000))
        .unwrap();
    assert_eq!(sweep_txid.len(), 64, "sweep txid: {sweep_txid}");
    mine_block(&miner_addr);
    let mut swept = after;
    for _ in 0..30 {
        worker.poke();
        std::thread::sleep(Duration::from_secs(1));
        swept = backend.wallet_balance().unwrap();
        if swept == 0 {
            break;
        }
    }
    assert_eq!(swept, 0, "send-all must sweep the whole balance");
    let activity = backend.wallet_transactions().unwrap();
    assert_eq!(activity.len(), 3);
    assert_eq!(activity[0].direction, "sent");
    {
        let entry = handle.lock().unwrap();
        assert_eq!(
            tx_display_address(
                &entry,
                WalletNetwork::Regtest,
                &activity[0],
                &tx_of(&entry, &activity[0].txid)
            )
            .as_deref(),
            Some(miner_addr.as_str()),
            "sweep entry shows the counterparty output address"
        );
    }

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    worker.shutdown();
    println!("regtest end-to-end smoke: OK (funded {funded}, after spend {after}, swept to 0)");
}

/// Hardened restore probe, live: a fresh seed first gets an HONEST empty
/// verdict from the real electrs; then ONE branch (BIP-86 / BTCX coin
/// type) is funded through the node's miner wallet, and the probe must
/// come back with exactly that branch — selected for the restore and
/// reported in the hit list with the funded index.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_restore_probe_selects_funded_branch() {
    let params = &params_btcx::BTCX_REGTEST;
    let dir = tempfile::tempdir().unwrap();

    // 12 words on purpose: restore must keep accepting 12-word seeds even
    // though create now defaults to 24.
    let mut store = seedstore::SeedStore::open(dir.path(), None).unwrap();
    let mnemonic = store.create_seed(None, 12).unwrap();
    let seed = chain_keys::WalletSeed::from_mnemonic(&mnemonic, "").unwrap();

    let chain = chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap();

    // 1. Brand-new seed: no branch has history — the probe must say so
    //    honestly and the selection must fall back to the fresh default.
    // Probe the mainnet (BTCX) candidate set explicitly: electrs serves by
    // scripthash regardless of network, so the regtest node is valid infra
    // for exercising the real mainnet coin-0'/BTCX probe path even though
    // the wallet config elsewhere runs on regtest (coin type 1').
    let hits = probe_all_branches(&seed, &chain, WalletNetwork::Mainnet)
        .expect("probe against live electrs");
    assert!(
        hits.is_empty(),
        "a fresh seed cannot have history: {hits:?}"
    );
    let (selected, fresh) = select_restore_policy(&hits, WalletNetwork::Mainnet);
    assert!(fresh);
    assert_eq!(selected, DescriptorPolicy::default());

    // 2. Fund external index 0 of the BIP-86 / BTCX branch via the miner
    //    wallet (bech32m address with the regtest BTCX HRP).
    let funded_policy = DescriptorPolicy {
        kind: DescriptorKindCfg::Bip86,
        coin_type: params_btcx::COIN_BTCX,
    };
    let spk = candidate_spks(&seed, funded_policy, 0, 1).unwrap()[0].clone();
    let output_key =
        bitcoin::XOnlyPublicKey::from_slice(&spk.as_bytes()[2..]).expect("p2tr program");
    let address = params.p2tr_address(&output_key).unwrap();
    assert!(
        address.starts_with("rpocx1p"),
        "expected a taproot rpocx1p... address, got {address}"
    );
    assert_eq!(
        params.parse_address(&address).unwrap(),
        spk,
        "address round-trips to the derived scriptPubKey"
    );

    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let fund_txid = rpc(
        Some(&wallet_name),
        "sendtoaddress",
        serde_json::json!([address, 0.25]),
    );
    println!("funded BIP-86/BTCX {address} with 0.25 BTCX: {fund_txid}");
    mine_block(&miner_addr);

    // Wait for electrs to index the confirmed funding.
    let mut indexed = false;
    for _ in 0..30 {
        std::thread::sleep(Duration::from_secs(1));
        let histories = chain.histories(std::slice::from_ref(&spk)).unwrap();
        if !histories[0].is_empty() {
            indexed = true;
            break;
        }
    }
    assert!(indexed, "electrs did not index the funding tx in time");

    // 3. The probe now finds EXACTLY the funded branch, selects it, and
    //    reports the funded index in the hit list.
    let hits = probe_all_branches(&seed, &chain, WalletNetwork::Mainnet)
        .expect("probe against live electrs");
    assert_eq!(
        hits.len(),
        1,
        "only the funded branch has history: {hits:?}"
    );
    assert_eq!(hits[0].policy, funded_policy);
    assert_eq!(hits[0].deepest_external, Some(0));
    assert_eq!(hits[0].deepest_internal, None);
    let (selected, fresh) = select_restore_policy(&hits, WalletNetwork::Mainnet);
    assert!(!fresh);
    assert_eq!(selected, funded_policy);

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    println!(
        "restore-probe smoke: OK (selected {:?} 0x{:x}, hits {})",
        selected.kind,
        selected.coin_type,
        hits.len()
    );
}

/// F3 (audit Batch A), live: the chain a wallet syncs/restores against is
/// now VERIFIED before it is trusted, not only behind the manual "Test"
/// button. Against the healthy regtest electrs:
/// - a direct `verify_chain()` passes (right genesis, unpruned);
/// - `verified_probe_chain` (the seam restore probing rides) elects the
///   healthy server and returns a usable backend;
/// - a fresh restore over that verified server opens the runtime — which
///   itself now runs `elect_verified_home` before the first sync — and
///   reports the honest "fresh" verdict.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_verify_chain_runs_on_home_and_restore() {
    let params = &params_btcx::BTCX_REGTEST;

    // 1. A direct backend against the real electrs must verify: the genesis
    //    hashes match and the server is not pruned.
    let chain = chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap();
    chain
        .verify_chain()
        .expect("healthy regtest electrs must verify (right genesis, unpruned)");

    // 2. Through the state seam restore rides: verified_probe_chain elects
    //    the healthy electrs and hands back a verified backend.
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();
    let verified = state
        .verified_probe_chain()
        .expect("verified_probe_chain must elect the healthy electrs");
    verified
        .verify_chain()
        .expect("the elected chain re-verifies (cached verdict)");

    // 3. A fresh restore over the verified server opens the runtime (which
    //    runs elect_verified_home before its first sync) and reports fresh.
    let seed_dir = tempfile::tempdir().unwrap();
    let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
    let mnemonic = scratch.create_seed(None, 24).unwrap();
    let result = restore_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("verified".into()),
        None,
    )
    .expect("restore over a verified server");
    assert!(result.fresh, "a brand-new seed must restore as fresh");
    assert!(
        result.status.wallet_active,
        "the runtime must open after a verified restore"
    );

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("verify-chain-on-home/restore smoke: OK (verify_chain passed, fresh restore opened)");
}

/// The wallet's copy of `txid` (for the display-address helper, which
/// reads the outputs off the transaction itself).
fn tx_of(entry: &chain_electrum::WalletEntry, txid: &str) -> bitcoin::Transaction {
    let txid: bitcoin::Txid = txid.parse().unwrap();
    entry
        .wallet
        .get_tx(txid)
        .expect("tx in wallet")
        .tx_node
        .tx
        .as_ref()
        .clone()
}

/// Fund `address` from the node's miner wallet and confirm it with one
/// mined block (PoCX regtest needs the clock nudged past the deadline).
fn fund_and_mine(address: &str, amount_btcx: f64) {
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let txid = rpc(
        Some(&wallet_name),
        "sendtoaddress",
        serde_json::json!([address, amount_btcx]),
    );
    println!("funded {address} with {amount_btcx} BTCX: {txid}");
    mine_block(&miner_addr);
}

/// Poke the open wallet's sync worker until its total balance reaches
/// `expected_sat` (or the attempts run out — then assert loudly).
fn wait_for_balance(state: &SharedBtcxWalletState, expected_sat: u64, what: &str) {
    let mut balance = u64::MAX;
    for _ in 0..30 {
        state.poke().unwrap();
        std::thread::sleep(Duration::from_secs(1));
        balance = state
            .backend()
            .unwrap()
            .wallet_balance()
            .unwrap_or_default();
        if balance == expected_sat {
            return;
        }
    }
    panic!("{what}: expected {expected_sat} sat, still {balance} sat");
}

/// The mobile multi-wallet feature, live: two NAMED wallets over the SAME
/// mnemonic — "alpha" on BIP-84 (`rpocx1q...`) and "beta" on BIP-86
/// (`rpocx1p...`) — switching between them with independent balances, and
/// the dual-restore flow: after funding both branches, one plain restore
/// (opens the BIP-84 winner and reports BOTH hits) plus one kind-forced
/// restore (opens the BIP-86 branch), exactly what the mobile "create both
/// wallets" flow drives through `btcx_wallet_restore`.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_named_dual_kind_wallets() {
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    // Never touch the developer's real OS keychain from a test.
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // A FRESH mnemonic every run — the shared regtest chain must not leak
    // history from earlier runs into the probe.
    let seed_dir = tempfile::tempdir().unwrap();
    let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
    let mnemonic = scratch.create_seed(None, 24).unwrap();

    // 1. Wallet A: named create, default kind → BIP-84, rpocx1q addresses.
    let status = create_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("alpha".into()),
        None,
    )
    .expect("create alpha");
    assert_eq!(status.wallet_name, "alpha");
    assert!(status.wallet_active);
    let alpha_addr = state.backend().unwrap().wallet_new_address().unwrap();
    assert!(
        alpha_addr.starts_with("rpocx1q"),
        "BIP-84 wallet must hand out rpocx1q... addresses, got {alpha_addr}"
    );

    // 2. Wallet B: SAME mnemonic, named create with kind=bip86 → taproot,
    //    rpocx1p addresses. Two wallets over one seed is legal — each has
    //    its own data dir and descriptor branch.
    let status = create_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("beta".into()),
        Some(DescriptorKindCfg::Bip86),
    )
    .expect("create beta");
    assert_eq!(status.wallet_name, "beta");
    let beta_addr = state.backend().unwrap().wallet_new_address().unwrap();
    assert!(
        beta_addr.starts_with("rpocx1p"),
        "BIP-86 wallet must hand out rpocx1p... addresses, got {beta_addr}"
    );

    // 3. Fund each branch with a DIFFERENT amount and watch the balances
    //    stay independent across switches (one open wallet at a time).
    let status = select_wallet_impl(&state, None, "alpha").expect("switch to alpha");
    assert_eq!(status.wallet_name, "alpha");
    fund_and_mine(&alpha_addr, 0.3);
    wait_for_balance(&state, 30_000_000, "alpha after funding");

    let status = select_wallet_impl(&state, None, "beta").expect("switch to beta");
    assert_eq!(status.wallet_name, "beta");
    fund_and_mine(&beta_addr, 0.2);
    wait_for_balance(&state, 20_000_000, "beta after funding");

    // Switching back re-opens alpha's own store with alpha's own balance.
    select_wallet_impl(&state, None, "alpha").expect("switch back to alpha");
    wait_for_balance(&state, 30_000_000, "alpha after switching back");

    // 4. Dual-restore flow, as the mobile UI drives it. First the plain
    //    restore: BOTH funded branches must be reported, the BIP-84 one
    //    opens (priority order), and its balance is alpha's.
    let result = restore_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("gamma".into()),
        None,
    )
    .expect("plain restore");
    assert!(!result.fresh);
    assert_eq!(
        result.hits.len(),
        2,
        "both funded branches must be reported: {:?}",
        result.hits
    );
    assert_eq!(
        result.selected,
        DescriptorPolicy {
            kind: DescriptorKindCfg::Bip84,
            coin_type: WalletNetwork::Regtest.asset_coin_type(),
        },
        "priority order opens BIP-84 at the regtest coin type (1')"
    );
    assert_eq!(result.status.wallet_name, "gamma");
    wait_for_balance(&state, 30_000_000, "gamma (restored BIP-84 branch)");

    // The taproot branch is funded too, so the restore MATERIALIZED its
    // compartment as the group sibling `gamma-taproot` (wallet compartments
    // v2) — a second, kind-forced restore under that name is now refused.
    let dup = restore_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("gamma-taproot".into()),
        Some(DescriptorKindCfg::Bip86),
    );
    assert!(
        dup.as_ref().is_err_and(|e| e.contains("already exists")),
        "the materialized sibling must block a same-name restore: {dup:?}"
    );
    let status =
        select_wallet_impl(&state, None, "gamma-taproot").expect("open the taproot sibling");
    assert_eq!(status.wallet_name, "gamma-taproot");
    wait_for_balance(&state, 20_000_000, "gamma-taproot (restored BIP-86 branch)");
    let gamma_taproot_addr = state.backend().unwrap().wallet_new_address().unwrap();
    assert!(
        gamma_taproot_addr.starts_with("rpocx1p"),
        "restored BIP-86 wallet must hand out rpocx1p... addresses, got {gamma_taproot_addr}"
    );

    // 5. The registry lists all four named wallets on regtest.
    let config = state.get_config();
    let names = config.wallet_names(WalletNetwork::Regtest);
    for name in ["alpha", "beta", "gamma", "gamma-taproot"] {
        assert!(
            names.contains(&name.to_string()),
            "missing {name}: {names:?}"
        );
    }

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("named dual-kind wallets smoke: OK (alpha/beta/gamma/gamma-taproot)");
}

/// The receive page's current-address semantics (feedback round 4, a7),
/// live: `current_address_of` — the peek behind `btcx_wallet_current_address`
/// — is STABLE across calls (it reveals a fresh address only when nothing
/// unused is outstanding), while `wallet_new_address` (the explicit
/// "new address" button AND the mining wizard's address fetch, #115) keeps
/// revealing fresh addresses under the handout cap, unaffected. Once the
/// current address sees funds on-chain, the peek moves to the next unused.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_current_address_stable_until_used_or_new() {
    use phoenix_pocx_lib::btcx_wallet::config::WalletNetwork;

    let params = &params_btcx::BTCX_REGTEST;
    let dir = tempfile::tempdir().unwrap();

    // Fresh seed → open wallet, same skeleton as regtest_end_to_end.
    let mut store = seedstore::SeedStore::open(dir.path(), None).unwrap();
    let mnemonic = store.create_seed(None, 24).unwrap();
    let seed = chain_keys::WalletSeed::from_mnemonic(&mnemonic, "").unwrap();
    let db = dir
        .path()
        .join("regtest")
        .join("wallet")
        .join("btcx.sqlite");
    let handle = open_wallet(&db, params, &seed, DescriptorPolicy::default()).unwrap();

    let chain = Arc::new(chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap());
    let worker_chain =
        Arc::new(chain_electrum::ElectrumBackend::new(params, electrum_url()).unwrap());
    let worker = chain_electrum::SyncWorker::spawn("btcx", worker_chain, &handle);
    let backend = chain_wallet::BdkWalletBackend::new(
        params,
        chain,
        Vec::new(),
        Some((handle.clone(), worker.clone())),
    );

    // 1. Entering the receive page twice hands out the SAME address —
    //    the first call reveals index 0 (nothing unused yet), the second
    //    peeks it again instead of burning a fresh one.
    let current = {
        let mut entry = handle.lock().unwrap();
        let first = current_address_of(&mut entry, WalletNetwork::Regtest).unwrap();
        let second = current_address_of(&mut entry, WalletNetwork::Regtest).unwrap();
        assert_eq!(
            first, second,
            "current address must be stable across receive-page visits"
        );
        first
    };
    assert!(
        current.starts_with("rpocx1q"),
        "expected an rpocx1q... address, got {current}"
    );

    // 2. The explicit "new address" button (and the mining wizard's fetch)
    //    still reveals a FRESH address under the cap — unaffected by the
    //    peek — while the current address stays put at the older unused one.
    let fresh = backend.wallet_new_address().unwrap();
    assert_ne!(
        fresh, current,
        "wallet_new_address must keep revealing fresh addresses"
    );
    {
        let mut entry = handle.lock().unwrap();
        let still = current_address_of(&mut entry, WalletNetwork::Regtest).unwrap();
        assert_eq!(
            still, current,
            "an explicit reveal must not move the current (lowest-unused) address"
        );
    }

    // 3. Fund the current address and confirm it: once it is USED, the
    //    peek advances to the next unused one (the explicitly revealed
    //    address from step 2).
    assert!(
        worker.wait_first_sync(Duration::from_secs(30)),
        "first sync did not complete — is electrs up on {}?",
        electrum_url()
    );
    fund_and_mine(&current, 0.2);
    let mut funded = 0u64;
    for _ in 0..30 {
        worker.poke();
        std::thread::sleep(Duration::from_secs(1));
        funded = backend.wallet_balance().unwrap();
        if funded > 0 {
            break;
        }
    }
    assert_eq!(
        funded, 20_000_000,
        "expected the confirmed 0.2 BTCX funding, balance is {funded} sat"
    );
    {
        let mut entry = handle.lock().unwrap();
        let advanced = current_address_of(&mut entry, WalletNetwork::Regtest).unwrap();
        assert_eq!(
            advanced, fresh,
            "after the current address is used, the peek moves to the next unused address"
        );
    }

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    worker.shutdown();
    println!("current-address semantics smoke: OK (current {current}, fresh {fresh})");
}

/// Descriptor import (feature: import a wallet from descriptor strings),
/// live: a fresh tprv-based `wpkh` EXTERNAL descriptor is imported as a NEW
/// named wallet through `import_descriptor_wallet_impl` — the seam behind
/// `btcx_wallet_import_descriptor` — with the internal descriptor INFERRED
/// (`/0/*` → `/1/*`). The wallet opens, syncs, gets funded, and spends part
/// of the funds back (build/sign/broadcast over Electrum). Then the SAME
/// account is imported a second time as an EXPLICIT external+internal pair
/// under another name: the fresh store's first gap scan must find the
/// existing on-chain history (received AND change outputs) without any
/// probe assist.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_import_descriptor_wallet() {
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    // Never touch the developer's real OS keychain from a test.
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // A FRESH key every run — the shared regtest chain must not leak
    // history from earlier runs.
    let secp = bitcoin::secp256k1::Secp256k1::new();
    let seed_bytes: [u8; 32] = {
        use rand::RngCore;
        let mut b = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut b);
        b
    };
    let master =
        bitcoin::bip32::Xpriv::new_master(bitcoin::NetworkKind::Test, &seed_bytes).unwrap();
    let path: Vec<bitcoin::bip32::ChildNumber> = [84u32, 1, 0]
        .iter()
        .map(|&i| bitcoin::bip32::ChildNumber::from_hardened_idx(i).unwrap())
        .collect();
    let account = master.derive_priv(&secp, &path).unwrap();
    let fp = master.fingerprint(&secp);
    let external = format!("wpkh([{fp}/84'/1'/0']{account}/0/*)");
    let internal = format!("wpkh([{fp}/84'/1'/0']{account}/1/*)");

    // 1. Import the external descriptor alone: the internal branch is
    //    inferred, the wallet registers as descriptor-source BIP-84 and
    //    opens.
    let result = import_descriptor_wallet_impl(&state, None, &external, None, Some("desc".into()))
        .expect("import external descriptor");
    assert_eq!(result.status.wallet_name, "desc");
    assert!(result.status.wallet_active);
    assert!(result.inferred_internal);
    assert_eq!(result.policy.kind, DescriptorKindCfg::Bip84);

    // 2. Fresh receive address carries the regtest BTCX segwit-v0 HRP.
    let address = state.backend().unwrap().wallet_new_address().unwrap();
    assert!(
        address.starts_with("rpocx1q"),
        "expected an rpocx1q... address, got {address}"
    );

    // 3. Fund it, watch the background sync pick the coin up.
    fund_and_mine(&address, 0.4);
    wait_for_balance(&state, 40_000_000, "imported wallet after funding");

    // 4. Spend 0.1 BTCX back to the miner: coin-select, sign (from the
    //    imported descriptors), broadcast over Electrum, confirm.
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let spend_txid = state
        .backend()
        .unwrap()
        .wallet_send(
            &miner_addr,
            10_000_000,
            chain_electrum::SendFee::RatePerKvb(2000),
        )
        .expect("send from the imported wallet");
    assert_eq!(spend_txid.len(), 64, "txid: {spend_txid}");
    println!("imported wallet sent 0.1 BTCX back to the miner: {spend_txid}");
    mine_block(&miner_addr);

    let mut after = 0u64;
    for _ in 0..30 {
        state.poke().unwrap();
        std::thread::sleep(Duration::from_secs(1));
        after = state
            .backend()
            .unwrap()
            .wallet_balance()
            .unwrap_or_default();
        if after != 40_000_000 && after < 30_000_000 {
            break;
        }
    }
    assert!(
        after < 30_000_000 && after > 30_000_000 - 100_000,
        "balance after the spend should be 0.4 - 0.1 BTCX - a small fee, got {after}"
    );

    // 5. Import the SAME account as an EXPLICIT pair (both descriptors,
    //    internal first — order must not matter) under a new name: the
    //    fresh store's first gap scan finds the existing history, received
    //    AND change outputs, with no probe assist.
    let pair_input = format!("{internal}\n{external}");
    let result =
        import_descriptor_wallet_impl(&state, None, &pair_input, None, Some("desc-pair".into()))
            .expect("import explicit descriptor pair");
    assert_eq!(result.status.wallet_name, "desc-pair");
    assert!(!result.inferred_internal);
    wait_for_balance(
        &state,
        after,
        "explicit-pair reimport sees the same history",
    );

    // 6. Both named wallets are registered; switching back re-opens the
    //    first one with its balance intact.
    let config = state.get_config();
    let names = config.wallet_names(WalletNetwork::Regtest);
    for name in ["desc", "desc-pair"] {
        assert!(
            names.contains(&name.to_string()),
            "missing {name}: {names:?}"
        );
    }
    let status = select_wallet_impl(&state, None, "desc").expect("switch back to desc");
    assert_eq!(status.wallet_name, "desc");
    wait_for_balance(&state, after, "desc after switching back");

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!(
        "descriptor import smoke: OK (funded 40000000, after spend {after}, pair reimport matched)"
    );
}

/// Single-address `wpkh(WIF)` import (vanity/plot identities), live: a
/// fresh random key wrapped as `wpkh(WIF)` imports as a SINGLE-ADDRESS
/// named wallet — one keychain, no internal descriptor. The wallet opens,
/// its one address is funded, and a partial spend back to the miner must
/// return the CHANGE TO THE SAME ADDRESS (bdk `create_single` semantics,
/// the identity-preserving point of the feature) with exact balance math
/// (change value == funded − sent − fee, verified against the node's view
/// of the tx). A re-import of the same WIF under another name must see the
/// full history on its first sync — over its one revealed script, since a
/// gap scan cannot even terminate on a non-wildcard descriptor.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_import_wif_single_address_wallet() {
    let params = &params_btcx::BTCX_REGTEST;
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    // Never touch the developer's real OS keychain from a test.
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // A FRESH key every run — the shared regtest chain must not leak
    // history from earlier runs. Constructed in the test (cleaner than
    // dumpprivkey, which needs a legacy-enabled node wallet).
    let secp = bitcoin::secp256k1::Secp256k1::new();
    let secret = {
        use rand::RngCore;
        let mut b = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut b);
        bitcoin::secp256k1::SecretKey::from_slice(&b).unwrap()
    };
    let privkey = bitcoin::PrivateKey::new(secret, bitcoin::NetworkKind::Test);
    let wif = privkey.to_wif();
    let our_spk = bitcoin::ScriptBuf::new_p2wpkh(
        &privkey
            .public_key(&secp)
            .wpubkey_hash()
            .expect("compressed key"),
    );

    // 1. Import `wpkh(WIF)`: single-address wallet, BIP-84 class (mining
    //    and assignments stay allowed), no inferred internal.
    let result = import_descriptor_wallet_impl(
        &state,
        None,
        &format!("wpkh({wif})"),
        None,
        Some("wif-single".into()),
    )
    .expect("import wpkh(WIF)");
    assert_eq!(result.status.wallet_name, "wif-single");
    assert!(result.status.wallet_active);
    assert!(result.single_address);
    assert!(result.status.single_address);
    assert!(!result.inferred_internal);
    assert_eq!(result.policy.kind, DescriptorKindCfg::Bip84);

    // 2. Current AND "new" address are THE address of the key — the
    //    wallet's whole address space.
    let address = state
        .with_entry(|entry| current_address_of(entry, WalletNetwork::Regtest))
        .unwrap();
    assert!(address.starts_with("rpocx1q"), "{address}");
    assert_eq!(
        params.parse_address(&address).unwrap(),
        our_spk,
        "the wallet's address must be the WIF key's P2WPKH script"
    );
    let fresh = state.backend().unwrap().wallet_new_address().unwrap();
    assert_eq!(
        fresh, address,
        "single-address: new == current == THE address"
    );

    // 3. Fund it, watch the background sync pick the coin up.
    fund_and_mine(&address, 0.4);
    wait_for_balance(&state, 40_000_000, "WIF wallet after funding");

    // 4. Spend 0.1 BTCX back to the miner and PROVE the change returned to
    //    the same address, against the NODE's view of the transaction.
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let spend_txid = state
        .backend()
        .unwrap()
        .wallet_send(
            &miner_addr,
            10_000_000,
            chain_electrum::SendFee::RatePerKvb(2000),
        )
        .expect("send from the WIF wallet");
    println!("WIF wallet sent 0.1 BTCX back to the miner: {spend_txid}");

    let decoded = rpc(
        None,
        "getrawtransaction",
        serde_json::json!([spend_txid, true]),
    );
    let vout = decoded["vout"].as_array().unwrap();
    assert_eq!(vout.len(), 2, "recipient + change: {decoded}");
    let sat = |v: &serde_json::Value| (v["value"].as_f64().unwrap() * 1e8).round() as u64;
    let spk_hex = |v: &serde_json::Value| v["scriptPubKey"]["hex"].as_str().unwrap().to_string();
    let our_spk_hex = hex::encode(our_spk.as_bytes());
    let change = vout
        .iter()
        .find(|v| spk_hex(v) == our_spk_hex)
        .expect("CHANGE RETURNED TO THE SAME ADDRESS");
    let recipient = vout
        .iter()
        .find(|v| spk_hex(v) != our_spk_hex)
        .expect("recipient output");
    assert_eq!(sat(recipient), 10_000_000);
    let fee = 40_000_000 - sat(recipient) - sat(change);
    assert!(fee > 0 && fee < 10_000, "sane fee, got {fee} sat");
    assert_eq!(
        sat(change),
        40_000_000 - 10_000_000 - fee,
        "exact balance math"
    );

    // 5. Confirm the spend; the wallet's balance must land EXACTLY on the
    //    change value — all of it on the one address.
    mine_block(&miner_addr);
    wait_for_balance(&state, sat(change), "WIF wallet after the spend");
    let still = state
        .with_entry(|entry| current_address_of(entry, WalletNetwork::Regtest))
        .unwrap();
    assert_eq!(still, address, "identity preserved after spending");

    // 6. Re-import the SAME WIF under another name: the fresh store's
    //    first sync (revealed-spk path over the one script) sees the full
    //    history and matches the balance exactly.
    let result = import_descriptor_wallet_impl(
        &state,
        None,
        &format!("wpkh({wif})"),
        None,
        Some("wif-single-2".into()),
    )
    .expect("re-import the same WIF");
    assert!(result.single_address);
    wait_for_balance(&state, sat(change), "re-imported WIF wallet history");

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!(
        "wpkh(WIF) single-address smoke: OK (address {address}, funded 40000000, sent 10000000, \
         fee {fee}, change {} back to the same address)",
        sat(change)
    );
}

/// Chain-only Electrum broadcast (Phase 6a): a raw transaction built and
/// signed by the NODE's wallet — never broadcast by it — goes out through
/// `broadcast_tx_over_electrum`, the seedless path behind the
/// `btcx_broadcast_tx` Tauri command, and must land in the node's mempool.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_chain_only_broadcast() {
    let params = &params_btcx::BTCX_REGTEST;

    // Build a signed-but-unbroadcast spend with the node's miner wallet:
    // walletcreatefundedpsbt + walletprocesspsbt + finalizepsbt yields the
    // raw hex without the node ever relaying it.
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let dest = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    let mut output = serde_json::Map::new();
    output.insert(dest.clone(), serde_json::json!(0.05));
    let funded = rpc(
        Some(&wallet_name),
        "walletcreatefundedpsbt",
        serde_json::json!([[], [output]]),
    );
    let processed = rpc(
        Some(&wallet_name),
        "walletprocesspsbt",
        serde_json::json!([funded["psbt"]]),
    );
    assert_eq!(processed["complete"], true, "psbt should be fully signed");
    let finalized = rpc(
        Some(&wallet_name),
        "finalizepsbt",
        serde_json::json!([processed["psbt"]]),
    );
    let tx_hex = finalized["hex"]
        .as_str()
        .expect("finalizepsbt returns raw hex")
        .to_string();
    let expected_txid = rpc(None, "decoderawtransaction", serde_json::json!([tx_hex]))["txid"]
        .as_str()
        .unwrap()
        .to_string();

    // Error taxonomy first, on the same tx: no server configured, then no
    // server reachable (port 1 refuses fast).
    let err = broadcast_tx_over_electrum(params, &[], &tx_hex).unwrap_err();
    assert!(
        err.contains("No Electrum server configured"),
        "empty server list: {err}"
    );
    let err = broadcast_tx_over_electrum(params, &["tcp://127.0.0.1:1".to_string()], &tx_hex)
        .unwrap_err();
    assert!(
        err.contains("No Electrum server reachable"),
        "unreachable server: {err}"
    );

    // The real broadcast: through electrs, chain-only (no seed, no wallet).
    let txid = broadcast_tx_over_electrum(params, &[electrum_url().to_string()], &tx_hex)
        .expect("chain-only Electrum broadcast");
    assert_eq!(txid, expected_txid);

    // The transaction must be in the NODE's mempool now (rpc() panics on a
    // getmempoolentry error, i.e. if the tx never arrived).
    let entry = rpc(None, "getmempoolentry", serde_json::json!([txid]));
    assert!(entry["vsize"].as_u64().unwrap_or(0) > 0);

    // Re-broadcasting the same tx is a no-op success, not an error.
    let again = broadcast_tx_over_electrum(params, &[electrum_url().to_string()], &tx_hex)
        .expect("already-in-mempool broadcast is a no-op success");
    assert_eq!(again, expected_txid);

    // Confirm it so repeated runs start from a clean mempool, then leave
    // the node's clock alone for whoever runs next.
    mine_block(&dest);
    restore_node_clock();
    println!("chain-only Electrum broadcast smoke: OK ({txid})");
}

/// Fat-wallet pagination (feedback round 8), live: a wallet accumulates
/// ~30 history entries (one funding + 29 small sends back to the miner,
/// mined in batches), then `wallet_transactions_impl` — the seam behind
/// `btcx_wallet_transactions` — must slice it correctly: absent args = the
/// full feed (old behavior), `limit: 0` = a cheap count-only query, pages
/// of 10 concatenate txid-for-txid to the full feed, a tail slice past the
/// end truncates, and an offset beyond the end is empty — with `total`
/// carrying the full size on every shape.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_transactions_limit_offset_pagination() {
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    // Never touch the developer's real OS keychain from a test.
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // A FRESH mnemonic every run — the shared regtest chain must not leak
    // history from earlier runs.
    let seed_dir = tempfile::tempdir().unwrap();
    let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
    let mnemonic = scratch.create_seed(None, 24).unwrap();

    // 1. Create + fund "fat" once (entry #1: received).
    let status = create_wallet_impl(&state, None, &mnemonic, None, "", Some("fat".into()), None)
        .expect("create fat");
    assert_eq!(status.wallet_name, "fat");
    let addr = state.backend().unwrap().wallet_new_address().unwrap();
    fund_and_mine(&addr, 1.0);
    wait_for_balance(&state, 100_000_000, "fat after funding");

    // 2. 29 small sends back to the miner (entries #2..#30). BDK chains
    //    the unconfirmed change, so sends batch between blocks; a block
    //    every 5 keeps the mempool ancestor chains comfortably short.
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    let miner_addr = rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string();
    const SENDS: usize = 29;
    for i in 0..SENDS {
        let txid = state
            .backend()
            .unwrap()
            .wallet_send(
                &miner_addr,
                100_000,
                chain_electrum::SendFee::RatePerKvb(2000),
            )
            .unwrap_or_else(|e| panic!("send #{}: {e:#}", i + 1));
        assert_eq!(txid.len(), 64);
        if (i + 1) % 5 == 0 {
            mine_block(&miner_addr);
        }
    }
    mine_block(&miner_addr);

    // Wait until the whole history is confirmed and visible.
    let total_expected = SENDS + 1;
    let mut confirmed = 0usize;
    for _ in 0..60 {
        state.poke().unwrap();
        std::thread::sleep(Duration::from_secs(1));
        let acts = state.backend().unwrap().wallet_transactions().unwrap();
        confirmed = acts.iter().filter(|t| t.confirmations > 0).count();
        if acts.len() == total_expected && confirmed == total_expected {
            break;
        }
    }
    assert_eq!(
        confirmed, total_expected,
        "all {total_expected} history entries must confirm"
    );

    // 3. Absent limit/offset = the full feed (the pre-round-8 behavior).
    let full = wallet_transactions_impl(&state, None, None).expect("full feed");
    assert_eq!(full.total, total_expected);
    assert_eq!(full.items.len(), total_expected);
    // Newest first: the sorted feed ends with the one funding receive.
    assert_eq!(full.items.last().unwrap().info.direction, "received");
    assert_eq!(full.items.last().unwrap().info.amount_sat, 100_000_000);
    assert!(
        full.items
            .iter()
            .take(SENDS)
            .all(|t| t.info.direction == "sent" && t.info.amount_sat == 100_000),
        "the 29 sends precede the funding receive"
    );

    // 4. limit 0 = count-only: total without items (the txCount query).
    let count = wallet_transactions_impl(&state, Some(0), None).expect("count-only");
    assert_eq!(count.total, total_expected);
    assert!(count.items.is_empty());

    // 5. Pages of 10 concatenate txid-for-txid to the full feed.
    let mut paged = Vec::new();
    for page in 0..3 {
        let p = wallet_transactions_impl(&state, Some(10), Some(page * 10)).expect("page");
        assert_eq!(p.total, total_expected);
        assert_eq!(p.items.len(), 10, "page {page} is full");
        paged.extend(p.items);
    }
    let full_txids: Vec<&str> = full.items.iter().map(|t| t.info.txid.as_str()).collect();
    let paged_txids: Vec<&str> = paged.iter().map(|t| t.info.txid.as_str()).collect();
    assert_eq!(paged_txids, full_txids, "pages must tile the full feed");

    // 6. A tail slice truncates; an offset beyond the end is empty.
    let tail = wallet_transactions_impl(&state, Some(10), Some(25)).expect("tail");
    assert_eq!(tail.total, total_expected);
    assert_eq!(tail.items.len(), 5);
    assert_eq!(tail.items[0].info.txid, full.items[25].info.txid);
    let beyond =
        wallet_transactions_impl(&state, Some(10), Some(total_expected)).expect("beyond the end");
    assert_eq!(beyond.total, total_expected);
    assert!(beyond.items.is_empty());

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!(
        "fat-wallet pagination smoke: OK ({total_expected} entries, 3 pages of 10 tiled, \
         count-only + tail + beyond-end verified)"
    );
}

/// The wallet rename flow (feedback round 6), live: a funded named wallet
/// is closed, renamed (`rename_wallet_impl`, the seam behind
/// `btcx_wallet_rename` — registry move + data-dir rename), and reopens
/// under the new name with its balance intact. Also the guardrails: the
/// OPEN wallet is refused, a case-insensitive name collision is refused,
/// an invalid name is refused, and the active-wallet pointer follows a
/// selected-but-closed wallet across its rename.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_rename_wallet_preserves_funds() {
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    // Never touch the developer's real OS keychain from a test.
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // A FRESH mnemonic every run — the shared regtest chain must not leak
    // history from earlier runs.
    let seed_dir = tempfile::tempdir().unwrap();
    let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
    let mnemonic = scratch.create_seed(None, 24).unwrap();

    // 1. Create + fund "payroll" (BIP-84).
    let status = create_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("payroll".into()),
        None,
    )
    .expect("create payroll");
    assert_eq!(status.wallet_name, "payroll");
    let addr = state.backend().unwrap().wallet_new_address().unwrap();
    fund_and_mine(&addr, 0.25);
    wait_for_balance(&state, 25_000_000, "payroll after funding");

    // 2. Renaming the OPEN wallet is refused (switch-first, like delete).
    let err = rename_wallet_impl(&state, "payroll", "salaries").unwrap_err();
    assert!(
        err.contains("close it first"),
        "open-wallet rename must be refused: {err}"
    );

    // 3. A second wallet (same mnemonic, taproot branch) becomes the open
    //    one; "payroll" is now registered-but-closed.
    let status = create_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "",
        Some("other".into()),
        Some(DescriptorKindCfg::Bip86),
    )
    .expect("create other");
    assert_eq!(status.wallet_name, "other");

    // 4. Collision (case-insensitive) and invalid names are refused.
    let err = rename_wallet_impl(&state, "payroll", "OTHER").unwrap_err();
    assert!(err.contains("already exists"), "collision: {err}");
    let err = rename_wallet_impl(&state, "payroll", "bad name!").unwrap_err();
    assert!(err.contains("may only contain"), "invalid name: {err}");

    // 5. The real rename: registry entry moves, data dir moves.
    rename_wallet_impl(&state, "payroll", "salaries").expect("rename payroll -> salaries");
    let config = state.get_config();
    let names = config.wallet_names(WalletNetwork::Regtest);
    assert!(names.contains(&"salaries".to_string()), "{names:?}");
    assert!(!names.contains(&"payroll".to_string()), "{names:?}");
    let old_root = phoenix_pocx_lib::btcx_wallet::BtcxWalletConfig::wallet_root(
        WalletNetwork::Regtest,
        "payroll",
    );
    let new_root = phoenix_pocx_lib::btcx_wallet::BtcxWalletConfig::wallet_root(
        WalletNetwork::Regtest,
        "salaries",
    );
    assert!(!old_root.exists(), "old dir must be gone");
    assert!(
        new_root.join(seedstore::SEED_FILE).exists(),
        "seed must live under the new dir"
    );
    // The pointer still names the open wallet, untouched by the rename.
    assert_eq!(config.active_wallet_name(), "other");

    // 6. Reopen under the new name: the moved store carries the funds.
    let status = select_wallet_impl(&state, None, "salaries").expect("open renamed wallet");
    assert_eq!(status.wallet_name, "salaries");
    wait_for_balance(&state, 25_000_000, "salaries after rename + reopen");

    // 7. Pointer-follow: a SELECTED-but-closed wallet keeps the selection
    //    across its rename (an absent runtime lifts the open-wallet block).
    state.close_runtime();
    rename_wallet_impl(&state, "salaries", "salaries-2026").expect("rename the selected wallet");
    assert_eq!(state.get_config().active_wallet_name(), "salaries-2026");
    let status = select_wallet_impl(&state, None, "salaries-2026").expect("reopen");
    assert_eq!(status.wallet_name, "salaries-2026");
    wait_for_balance(&state, 25_000_000, "salaries-2026 after second rename");

    // Leave the node's clock alone for whoever runs next.
    restore_node_clock();
    state.close_runtime();
    std::env::remove_var("PHOENIX_DATA_DIR");
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("wallet rename smoke: OK (payroll -> salaries -> salaries-2026, funds intact)");
}

/// The regtest miner wallet's fresh receive address (the counterparty for
/// sends in these tests).
fn miner_address() -> String {
    let wallets = rpc(None, "listwallets", serde_json::json!([]));
    let wallet_name = wallets[0]
        .as_str()
        .expect("a loaded miner wallet on the regtest node")
        .to_string();
    rpc(Some(&wallet_name), "getnewaddress", serde_json::json!([]))
        .as_str()
        .unwrap()
        .to_string()
}

/// Issue #222 — "subtract fee from amount" on the nodeless wallet, live:
/// the Send page's prepare → sign → commit path over the client-side
/// funded PSBT. Before the fix the flag mapped to a whole-wallet sweep for
/// ANY typed amount (the reporter lost ~2000 BTCX sending 200 sat). Now it
/// carries Core's semantics:
///
/// 1. a 200 sat send that cannot carry its own fee is REJECTED by bdk's
///    dust rule — nothing is built, nothing moves;
/// 2. 0.1 BTCX subtract-fee → the recipient gets 0.1 minus the fee, the
///    change comes back, and exactly 0.1 leaves the wallet;
/// 3. the full balance subtract-fee (the MAX button) is still a clean
///    sweep: one output, no change, balance to zero;
/// 4. `commit_tx` folds the spend into the open wallet immediately (the
///    balance drops before the block is mined).
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_subtract_fee_send() {
    use phoenix_pocx_lib::btcx_wallet::psbt::{
        analyze, commit_tx, create_funded_psbt, decode, wallet_process, PsbtComposeOptions,
        PsbtRecipient,
    };

    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", dir.path());
    std::env::set_var("PACT_DISABLE_KEYRING", "1");

    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    let seed_dir = tempfile::tempdir().unwrap();
    let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
    let mnemonic = scratch.create_seed(None, 24).unwrap();
    create_wallet_impl(&state, None, &mnemonic, None, "", Some("sub".into()), None)
        .expect("create wallet");
    let address = state.backend().unwrap().wallet_new_address().unwrap();
    fund_and_mine(&address, 0.5);
    wait_for_balance(&state, 50_000_000, "after funding");
    let miner = miner_address();

    let subtract = |amount_sat: u64, rate: f64| {
        create_funded_psbt(
            &state,
            &[PsbtRecipient {
                address: miner.clone(),
                amount_sat,
            }],
            Some(rate),
            Some(PsbtComposeOptions {
                subtract_fee_output: Some(0),
                ..Default::default()
            }),
        )
    };

    // 1. The reporter's send: 200 sat with the fee taken out of it. The
    //    fee alone (~141 sat at 1 sat/vB) leaves a sub-dust recipient —
    //    bdk refuses, and the wallet is untouched (NOT swept).
    let err = subtract(200, 1.0).expect_err("200 sat minus the fee must be rejected");
    let lower = err.to_lowercase();
    assert!(
        lower.contains("dust") || lower.contains("too small"),
        "expected a dust/too-small rejection, got: {err}"
    );
    assert_eq!(
        state.backend().unwrap().wallet_balance().unwrap(),
        50_000_000,
        "a rejected prepare must not move anything"
    );

    // 2. 0.1 BTCX subtract-fee at 2 sat/vB: recipient = 0.1 − fee, change
    //    kept, inputs − outputs = fee, fee ≈ 2 sat/vB × vsize.
    let psbt = subtract(10_000_000, 2.0).expect("0.1 BTCX subtract-fee prepare");
    let decoded = decode(WalletNetwork::Regtest, &psbt, Some(&state)).unwrap();
    let analysis = analyze(&psbt).unwrap();
    let fee = decoded.fee_sat.expect("fee known for a wallet-built psbt");
    let to_miner: Vec<_> = decoded
        .vout
        .iter()
        .filter(|o| o.address.as_deref() == Some(miner.as_str()))
        .collect();
    assert_eq!(
        to_miner.len(),
        1,
        "exactly one recipient output: {:?}",
        decoded.vout
    );
    assert_eq!(
        to_miner[0].value_sat,
        10_000_000 - fee,
        "the fee comes OUT of the typed amount"
    );
    assert!(!to_miner[0].is_change && !to_miner[0].is_mine);
    let change: Vec<_> = decoded.vout.iter().filter(|o| o.is_change).collect();
    assert_eq!(change.len(), 1, "the change output is stamped as change");
    let in_sum: u64 = decoded
        .inputs
        .iter()
        .map(|i| i.utxo_value_sat.unwrap())
        .sum();
    let out_sum: u64 = decoded.vout.iter().map(|o| o.value_sat).sum();
    assert_eq!(in_sum - out_sum, fee);
    assert_eq!(
        in_sum - change[0].value_sat,
        10_000_000,
        "exactly 0.1 BTCX leaves the wallet"
    );
    let vsize = analysis
        .estimated_vsize
        .expect("vsize estimate for p2wpkh inputs");
    // bdk prices the fee per weight unit; the vB figure is rounded up, so
    // the fee may sit up to 1 sat under 2 × vsize (and a few over).
    assert!(
        fee + 1 >= 2 * vsize && fee <= 2 * vsize + 4,
        "fee {fee} sat should be ~2 sat/vB × {vsize} vB"
    );

    // Sign + commit: the balance reflects the spend at once, then confirms.
    let signed = wallet_process(&state, &psbt).unwrap();
    assert!(signed.complete, "bdk signs and finalizes its own inputs");
    let txid = commit_tx(&state, signed.hex.as_deref().unwrap()).expect("commit");
    assert_eq!(txid.len(), 64);
    assert_eq!(
        state.backend().unwrap().wallet_balance().unwrap(),
        40_000_000,
        "commit folds the spend into the wallet before the block"
    );
    mine_block(&miner);
    wait_for_balance(
        &state,
        40_000_000,
        "after the 0.1 subtract-fee send confirmed",
    );

    // 3. MAX: the whole balance subtract-fee is a sweep — one output, no
    //    change, everything minus the fee to the recipient.
    let psbt = subtract(40_000_000, 1.0).expect("sweep prepare");
    let decoded = decode(WalletNetwork::Regtest, &psbt, Some(&state)).unwrap();
    assert_eq!(
        decoded.vout.len(),
        1,
        "a sweep has no change output: {:?}",
        decoded.vout
    );
    let fee = decoded.fee_sat.unwrap();
    assert_eq!(decoded.vout[0].value_sat, 40_000_000 - fee);
    assert_eq!(decoded.vout[0].address.as_deref(), Some(miner.as_str()));
    let signed = wallet_process(&state, &psbt).unwrap();
    commit_tx(&state, signed.hex.as_deref().unwrap()).expect("commit sweep");
    assert_eq!(state.backend().unwrap().wallet_balance().unwrap(), 0);
    mine_block(&miner);
    wait_for_balance(&state, 0, "after the sweep confirmed");

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("subtract-fee send (issue #222): OK");
}

// ============================================================================
// Mirror scenarios — the Electrum/BDK side of the Core integration suite
// (`web-wallet/src/testing/regtest/*.integration.spec.ts`). Same scenario
// ids; the node stays the oracle: what the wallet reports is compared with
// what bitcoind sees.
// ============================================================================

/// A fresh named wallet on its own data directory, synced over `servers`.
struct Fixture {
    _data: tempfile::TempDir,
    state: SharedBtcxWalletState,
    mnemonic: String,
}

fn fresh_wallet_on(
    name: &str,
    mnemonic: Option<&str>,
    bip39_passphrase: &str,
    servers: Vec<String>,
) -> Fixture {
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", data.path());
    std::env::set_var("PACT_DISABLE_KEYRING", "1");
    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, servers);
        })
        .unwrap();
    let mnemonic = match mnemonic {
        Some(m) => m.to_string(),
        None => {
            let seed_dir = tempfile::tempdir().unwrap();
            let mut scratch = seedstore::SeedStore::open(seed_dir.path(), None).unwrap();
            scratch.create_seed(None, 24).unwrap()
        }
    };
    create_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        bip39_passphrase,
        Some(name.into()),
        None,
    )
    .expect("create wallet");
    Fixture {
        _data: data,
        state,
        mnemonic,
    }
}

fn fresh_wallet(name: &str) -> Fixture {
    fresh_wallet_on(name, None, "", vec![electrum_url().to_string()])
}

fn balance_of(state: &SharedBtcxWalletState) -> u64 {
    state.backend().unwrap().wallet_balance().unwrap()
}

fn mine_blocks(count: u32) {
    let miner = miner_address();
    for _ in 0..count {
        mine_block(&miner);
    }
}

fn node_height() -> u64 {
    rpc(None, "getblockcount", serde_json::json!([]))
        .as_u64()
        .unwrap()
}

fn node_mempool() -> Vec<String> {
    rpc(None, "getrawmempool", serde_json::json!([]))
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_str().unwrap().to_string())
        .collect()
}

/// (fee in sat, vsize) of a mempool transaction, as the NODE accounts it.
fn node_mempool_fee(txid: &str) -> (u64, u64) {
    let entry = rpc(None, "getmempoolentry", serde_json::json!([txid]));
    let fee = (entry["fees"]["base"].as_f64().unwrap() * 1e8).round() as u64;
    (fee, entry["vsize"].as_u64().unwrap())
}

/// Wait until the transaction reached the node's mempool (Electrum
/// broadcasts go through electrs; a moment may pass).
fn wait_in_mempool(txid: &str) {
    for _ in 0..40 {
        if node_mempool().iter().any(|t| t == txid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    panic!("{txid} never reached the node's mempool");
}

/// Fund `address` and wait until the wallet shows the new total.
fn fund_wallet(state: &SharedBtcxWalletState, address: &str, amount_btcx: f64) {
    let expected = balance_of(state) + (amount_btcx * 1e8).round() as u64;
    fund_and_mine(address, amount_btcx);
    wait_for_balance(state, expected, "after funding");
}

/// ASG-01 mirror + cross-backend parity: an assignment built, signed and
/// broadcast CLIENT-SIDE (BDK, OP_RETURN marker) is a valid assignment for
/// the node, and the state the wallet derives from Electrum script history
/// equals the node's own `get_assignment` at every stage — states, txids
/// and all three heights (regtest delays: 4 to activate, 8 to revoke).
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_assignment_lifecycle() {
    use phoenix_pocx_lib::btcx_wallet::assignments::{
        create_assignment, forging_delays, get_assignment, revoke_assignment,
    };
    use phoenix_pocx_lib::btcx_wallet::commands::first_address_impl;

    let fx = fresh_wallet("asg");
    let state = &fx.state;
    let plot = first_address_impl(state).expect("plot address");
    fund_wallet(state, &plot, 0.2);
    let spare = state.backend().unwrap().wallet_new_address().unwrap();
    fund_wallet(state, &spare, 1.0);
    let forging = miner_address();
    let (activation_delay, revocation_delay) = forging_delays(WalletNetwork::Regtest);
    assert_eq!((activation_delay, revocation_delay), (4, 8));

    // The wallet's view must equal the node's, field by field, once the
    // Electrum server has indexed the tip.
    let agree = |expected: &str| {
        let mut seen = String::new();
        for _ in 0..60 {
            let node = rpc(None, "get_assignment", serde_json::json!([plot]));
            let mine = get_assignment(state, &plot).expect("client get_assignment");
            seen = format!("node {node} / wallet {mine:?}");
            if mine.state == expected
                && node["state"] == expected
                && Some(mine.height) == node["height"].as_u64()
            {
                assert_eq!(
                    Some(mine.has_assignment),
                    node["has_assignment"].as_bool(),
                    "has_assignment in state {expected}: {seen}"
                );
                for (field, value) in [
                    ("forging_address", &mine.forging_address),
                    ("assignment_txid", &mine.assignment_txid),
                    ("revocation_txid", &mine.revocation_txid),
                ] {
                    // The node sends "" where the wallet sends nothing.
                    assert_eq!(
                        value.as_deref(),
                        node[field].as_str().filter(|v| !v.is_empty()),
                        "{field} in state {expected}: {seen}"
                    );
                }
                for (field, value) in [
                    ("assignment_height", mine.assignment_height),
                    ("activation_height", mine.activation_height),
                    ("revocation_height", mine.revocation_height),
                    (
                        "revocation_effective_height",
                        mine.revocation_effective_height,
                    ),
                ] {
                    assert_eq!(
                        value,
                        node[field].as_u64(),
                        "{field} in state {expected}: {seen}"
                    );
                }
                return mine;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        panic!("wallet and node never agreed on {expected}: {seen}");
    };

    agree("UNASSIGNED");

    // --- create ------------------------------------------------------------
    let before = balance_of(state);
    let created = create_assignment(state, &plot, &forging, Some(3.0)).expect("create assignment");
    assert_eq!(created.plot_address, plot);
    assert_eq!(created.forging_address, forging);
    wait_in_mempool(&created.txid);
    let (fee, vsize) = node_mempool_fee(&created.txid);
    assert!(
        fee + 1 >= 3 * vsize && fee <= 3 * vsize + 6,
        "assignment fee {fee} sat for {vsize} vB should be ~3 sat/vB"
    );
    // The plot coin is not burnt: only the fee leaves the wallet.
    assert_eq!(balance_of(state), before - fee);

    mine_blocks(1);
    let assigned_at = node_height();
    let status = agree("ASSIGNING");
    assert_eq!(
        status.assignment_txid.as_deref(),
        Some(created.txid.as_str())
    );
    assert_eq!(status.assignment_height, Some(assigned_at));
    assert_eq!(
        status.activation_height,
        Some(assigned_at + u64::from(activation_delay))
    );

    mine_blocks(activation_delay - 1);
    agree("ASSIGNING");
    mine_blocks(1);
    agree("ASSIGNED");

    // --- revoke ------------------------------------------------------------
    // Creating the assignment spent the plot coin; ownership has to be
    // provable again.
    fund_wallet(state, &plot, 0.2);
    let revoked = revoke_assignment(state, &plot, Some(3.0)).expect("revoke assignment");
    wait_in_mempool(&revoked.txid);
    mine_blocks(1);
    let revoked_at = node_height();
    let status = agree("REVOKING");
    assert_eq!(
        status.revocation_txid.as_deref(),
        Some(revoked.txid.as_str())
    );
    assert_eq!(
        status.revocation_effective_height,
        Some(revoked_at + u64::from(revocation_delay))
    );
    mine_blocks(revocation_delay - 1);
    agree("REVOKING");
    mine_blocks(1);
    agree("REVOKED");

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror ASG-01 assignment life cycle: OK");
}

/// ASG-05/06 mirror: what the wallet refuses, and that a refusal moves
/// nothing.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_assignment_refusals() {
    use phoenix_pocx_lib::btcx_wallet::assignments::{
        create_assignment, get_assignment, revoke_assignment,
    };
    use phoenix_pocx_lib::btcx_wallet::commands::first_address_impl;

    let fx = fresh_wallet("asgno");
    let state = &fx.state;
    let plot = first_address_impl(state).expect("plot address");
    let spare = state.backend().unwrap().wallet_new_address().unwrap();
    fund_wallet(state, &spare, 1.0);
    let forging = miner_address();
    let before = balance_of(state);

    // No coin at the plot address: ownership cannot be proven.
    let err = create_assignment(state, &plot, &forging, Some(2.0))
        .expect_err("no coin at the plot address");
    println!("no plot coin → {err}");
    // A plot address of another wallet.
    let err = create_assignment(state, &miner_address(), &forging, Some(2.0))
        .expect_err("a foreign plot address");
    println!("foreign plot → {err}");
    // Not an address at all.
    assert!(create_assignment(state, "not-an-address", &forging, Some(2.0)).is_err());
    assert!(get_assignment(state, "not-an-address").is_err());

    // Revoking a plot that has no assignment must not leave anything behind:
    // the node would refuse it (`cannot-revoke-inactive`).
    fund_wallet(state, &plot, 0.2);
    let before_revoke = balance_of(state);
    let outcome = revoke_assignment(state, &plot, Some(2.0));
    println!("revoke without assignment → {outcome:?}");
    assert!(
        outcome.is_err(),
        "a revocation without an assignment must fail"
    );
    assert_eq!(
        balance_of(state),
        before_revoke,
        "a refused revocation must not reserve or spend the plot coin"
    );
    assert!(node_mempool().is_empty(), "nothing may reach the mempool");
    // …and the plot coin is still usable for a real assignment.
    let created = create_assignment(state, &plot, &forging, Some(2.0))
        .expect("assignment after a refused revocation");
    wait_in_mempool(&created.txid);
    assert_eq!(
        before + 20_000_000 - node_mempool_fee(&created.txid).0,
        balance_of(state)
    );
    mine_blocks(1);

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror ASG-05/06 refusals: OK");
}

/// FEE-01/02 mirror: the fee rate asked for is the fee rate the NODE sees,
/// including the 0.1 sat/vB relay floor.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_fee_rates() {
    use phoenix_pocx_lib::btcx_wallet::psbt::{
        commit_tx, create_funded_psbt, decode, wallet_process, PsbtRecipient,
    };

    let fx = fresh_wallet("fees");
    let state = &fx.state;
    let address = state.backend().unwrap().wallet_new_address().unwrap();
    fund_wallet(state, &address, 1.0);
    let miner = miner_address();
    let send = |rate: f64| -> Result<(String, u64), String> {
        let psbt = create_funded_psbt(
            state,
            &[PsbtRecipient {
                address: miner.clone(),
                amount_sat: 1_000_000,
            }],
            Some(rate),
            None,
        )?;
        let shown_fee = decode(WalletNetwork::Regtest, &psbt, Some(state))?
            .fee_sat
            .expect("fee of a wallet-built psbt");
        let signed = wallet_process(state, &psbt)?;
        let txid = commit_tx(state, signed.hex.as_deref().expect("complete"))?;
        Ok((txid, shown_fee))
    };

    for rate in [0.1_f64, 1.0, 2.5, 25.0, 150.0] {
        let before = balance_of(state);
        let (txid, shown_fee) = send(rate).unwrap_or_else(|e| panic!("{rate} sat/vB: {e}"));
        wait_in_mempool(&txid);
        let (fee, vsize) = node_mempool_fee(&txid);
        assert_eq!(
            fee, shown_fee,
            "the fee shown is the fee paid ({rate} sat/vB)"
        );
        // The wallet prices by weight; the node's vsize is rounded up, so
        // the rate may read up to one vbyte's worth low.
        let paid = fee as f64 / vsize as f64;
        assert!(
            fee as f64 + 0.5 >= rate * (vsize - 1) as f64 && paid <= rate * 1.03 + 0.05,
            "asked {rate} sat/vB, the node sees {paid:.3} ({fee} sat / {vsize} vB)"
        );
        assert_eq!(balance_of(state), before - 1_000_000 - fee);
        mine_blocks(1);
    }

    // Below the relay floor: either the wallet refuses to build it or the
    // node refuses to relay it — in both cases nothing moves.
    let before = balance_of(state);
    match send(0.05) {
        Err(e) => {
            println!("0.05 sat/vB refused: {e}");
            assert_eq!(
                balance_of(state),
                before,
                "a refused send must not move funds"
            );
            assert!(node_mempool().is_empty());
        }
        Ok((txid, _)) => {
            // Clamped to the floor and relayed.
            wait_in_mempool(&txid);
            let (fee, vsize) = node_mempool_fee(&txid);
            assert!(fee as f64 / vsize as f64 >= 0.1);
            mine_blocks(1);
        }
    }

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror FEE-01/02 fee rates: OK");
}

/// FEE-04 mirror: RBF — the replacement evicts the original from the
/// node's mempool, pays the new rate, and the wallet settles on it.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_rbf_bump() {
    let fx = fresh_wallet("rbf");
    let state = &fx.state;
    let backend = state.backend().unwrap();
    let address = backend.wallet_new_address().unwrap();
    fund_wallet(state, &address, 1.0);
    let miner = miner_address();

    let original = backend
        .wallet_send(
            &miner,
            20_000_000,
            chain_electrum::SendFee::RatePerKvb(2000),
        )
        .expect("send");
    wait_in_mempool(&original);
    let (original_fee, _) = node_mempool_fee(&original);

    let replacement = backend
        .wallet_bumpfee(&original, 20_000)
        .expect("bump to 20 sat/vB");
    assert_ne!(replacement, original);
    wait_in_mempool(&replacement);
    assert!(
        !node_mempool().contains(&original),
        "the original must be evicted"
    );
    let (fee, vsize) = node_mempool_fee(&replacement);
    assert!(fee > original_fee);
    let paid = fee as f64 / vsize as f64;
    assert!(
        (19.9..21.0).contains(&paid),
        "bumped to 20 sat/vB, the node sees {paid:.3}"
    );
    // Same payment: the recipient output is untouched.
    let tx = rpc(
        None,
        "getrawtransaction",
        serde_json::json!([replacement, true]),
    );
    assert!(
        tx["vout"].as_array().unwrap().iter().any(|o| {
            o["scriptPubKey"]["address"] == miner.as_str()
                && (o["value"].as_f64().unwrap() * 1e8).round() as u64 == 20_000_000
        }),
        "recipient output kept: {tx}"
    );

    mine_blocks(1);
    wait_for_balance(
        state,
        100_000_000 - 20_000_000 - fee,
        "after the bumped send confirmed",
    );
    let feed = wallet_transactions_impl(state, None, None).unwrap();
    assert!(feed
        .items
        .iter()
        .any(|t| t.info.txid == replacement && t.info.confirmations == 1));
    assert!(
        !feed.items.iter().any(|t| t.info.txid == original),
        "the replaced transaction must leave the history"
    );

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror FEE-04 RBF: OK");
}

/// RCV-01 / SEND-04/05 mirror: a pending payment shows up unconfirmed and
/// then confirms; sends that cannot work are refused and move nothing.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_receive_and_refused_sends() {
    let fx = fresh_wallet("rcv");
    let state = &fx.state;
    let backend = state.backend().unwrap();
    let address = backend.wallet_new_address().unwrap();
    let miner_wallet = rpc(None, "listwallets", serde_json::json!([]))[0]
        .as_str()
        .unwrap()
        .to_string();

    // Unconfirmed first.
    let txid = rpc(
        Some(&miner_wallet),
        "sendtoaddress",
        serde_json::json!([address, 0.5]),
    )
    .as_str()
    .unwrap()
    .to_string();
    let pending = (0..40)
        .find_map(|_| {
            state.poke().unwrap();
            std::thread::sleep(Duration::from_millis(500));
            let feed = wallet_transactions_impl(state, None, None).unwrap();
            feed.items.into_iter().find(|t| t.info.txid == txid)
        })
        .expect("the pending payment appears in the history");
    assert_eq!(pending.info.direction, "received");
    assert_eq!(pending.info.confirmations, 0);
    assert_eq!(pending.info.amount_sat, 50_000_000);

    mine_blocks(1);
    wait_for_balance(state, 50_000_000, "after the payment confirmed");
    let feed = wallet_transactions_impl(state, None, None).unwrap();
    assert_eq!(feed.total, 1);
    assert_eq!(feed.items[0].info.confirmations, 1);

    // Refused sends.
    let miner = miner_address();
    let fee = chain_electrum::SendFee::RatePerKvb(2000);
    let too_much = backend.wallet_send(&miner, 60_000_000, fee);
    println!("more than the balance → {too_much:?}");
    assert!(too_much.is_err());
    // The whole balance with the fee on top cannot work either.
    assert!(backend.wallet_send(&miner, 50_000_000, fee).is_err());
    assert!(backend
        .wallet_send("rpocx1qnotanaddress", 1_000_000, fee)
        .is_err());
    // A mainnet address on regtest.
    assert!(backend
        .wallet_send(
            "pocx1qw508d6qejxtdg4y5r3zarvary0c5xw7kg3g4ty",
            1_000_000,
            fee
        )
        .is_err());
    assert!(backend.wallet_send(&miner, 100, fee).is_err(), "dust");
    assert_eq!(balance_of(state), 50_000_000, "refused sends move nothing");
    assert!(node_mempool().is_empty());

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror RCV-01 / refused sends: OK");
}

/// PSBT mirror + interop with Bitcoin Core in both directions:
/// a wallet-built PSBT is read identically by the node and finalized by
/// it; a node-built PSBT is signed by the wallet.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_psbt_interop_with_core() {
    use phoenix_pocx_lib::btcx_wallet::psbt::{
        analyze, combine, commit_tx, create_funded_psbt, decode, finalize, wallet_process,
        wallet_utxos, PsbtComposeOptions, PsbtRecipient,
    };

    let fx = fresh_wallet("psbt");
    let state = &fx.state;
    let backend = state.backend().unwrap();
    for _ in 0..2 {
        let address = backend.wallet_new_address().unwrap();
        fund_wallet(state, &address, 0.5);
    }
    let miner = miner_address();

    // --- wallet → node -----------------------------------------------------
    let psbt = create_funded_psbt(
        state,
        &[PsbtRecipient {
            address: miner.clone(),
            amount_sat: 10_000_000,
        }],
        Some(4.0),
        Some(PsbtComposeOptions {
            data_hex: Some("c0ffee".into()),
            ..Default::default()
        }),
    )
    .expect("funded psbt with a data output");
    let mine = decode(WalletNetwork::Regtest, &psbt, Some(state)).unwrap();
    let theirs = rpc(None, "decodepsbt", serde_json::json!([psbt]));
    assert_eq!(mine.txid, theirs["tx"]["txid"].as_str().unwrap());
    assert_eq!(
        mine.fee_sat.unwrap(),
        (theirs["fee"].as_f64().unwrap() * 1e8).round() as u64,
        "wallet and node read the same fee"
    );
    assert_eq!(
        mine.vout.len(),
        theirs["tx"]["vout"].as_array().unwrap().len()
    );
    for (ours, node) in mine
        .vout
        .iter()
        .zip(theirs["tx"]["vout"].as_array().unwrap())
    {
        assert_eq!(
            ours.value_sat,
            (node["value"].as_f64().unwrap() * 1e8).round() as u64
        );
        assert_eq!(
            ours.script_hex,
            node["scriptPubKey"]["hex"].as_str().unwrap()
        );
        assert_eq!(ours.op_return, node["scriptPubKey"]["type"] == "nulldata");
        assert_eq!(
            ours.address.as_deref(),
            node["scriptPubKey"]["address"].as_str()
        );
    }
    let data: Vec<_> = mine.vout.iter().filter(|o| o.op_return).collect();
    assert_eq!(data.len(), 1);
    assert_eq!(data[0].value_sat, 0);
    assert!(data[0].script_hex.ends_with("c0ffee"));
    assert_eq!(mine.vout.iter().filter(|o| o.is_change).count(), 1);

    let analysis = analyze(&psbt).unwrap();
    let node_analysis = rpc(None, "analyzepsbt", serde_json::json!([psbt]));
    assert_eq!(analysis.next, node_analysis["next"].as_str().unwrap());
    let node_vsize = node_analysis["estimated_vsize"].as_u64().unwrap();
    let our_vsize = analysis.estimated_vsize.unwrap();
    assert!(
        our_vsize.abs_diff(node_vsize) <= 2,
        "vsize estimate: wallet {our_vsize}, node {node_vsize}"
    );

    // The wallet signs, the NODE finalizes and accepts it.
    let signed = wallet_process(state, &psbt).unwrap();
    let finalized = rpc(None, "finalizepsbt", serde_json::json!([signed.psbt]));
    assert_eq!(
        finalized["complete"], true,
        "node finalizes the wallet's signatures"
    );
    let hex = finalized["hex"].as_str().unwrap();
    let accept = rpc(None, "testmempoolaccept", serde_json::json!([[hex]]));
    assert_eq!(accept[0]["allowed"], true, "node accepts it: {accept}");
    assert_eq!(signed.hex.as_deref(), Some(hex), "same final transaction");
    let before = balance_of(state);
    let txid = commit_tx(state, hex).expect("commit");
    assert_eq!(txid, mine.txid);
    wait_in_mempool(&txid);
    assert_eq!(
        balance_of(state),
        before - 10_000_000 - mine.fee_sat.unwrap()
    );
    mine_blocks(1);
    wait_for_balance(
        state,
        before - 10_000_000 - mine.fee_sat.unwrap(),
        "after the psbt spend confirmed",
    );

    // --- node → wallet -----------------------------------------------------
    // A PSBT composed with Core's tools around one of the wallet's coins.
    let utxos = wallet_utxos(state).unwrap();
    let coin = utxos
        .iter()
        .find(|u| u.confirmations > 0)
        .expect("a confirmed coin");
    let out_btc = (coin.amount_sat - 2_000) as f64 / 1e8;
    let raw = rpc(
        None,
        "createpsbt",
        serde_json::json!([[{ "txid": coin.txid, "vout": coin.vout }], [{ miner.clone(): out_btc }]]),
    );
    let updated = rpc(None, "utxoupdatepsbt", serde_json::json!([raw]));
    let updated = updated.as_str().unwrap();
    let seen = decode(WalletNetwork::Regtest, updated, Some(state)).unwrap();
    assert_eq!(seen.fee_sat, Some(2_000));
    assert_eq!(seen.inputs[0].utxo_value_sat, Some(coin.amount_sat));
    assert!(!seen.complete);
    assert_eq!(analyze(updated).unwrap().next, "signer");

    let signed = wallet_process(state, updated).unwrap();
    assert!(
        signed.complete,
        "the wallet signs its own coin in a foreign psbt"
    );
    // combine(unsigned, signed) keeps the signatures; finalize is idempotent.
    let combined = combine(&[updated.to_string(), signed.psbt.clone()]).unwrap();
    let again = finalize(state, &combined).unwrap();
    assert!(again.complete);
    assert_eq!(again.hex, signed.hex);
    let before = balance_of(state);
    let txid = commit_tx(state, again.hex.as_deref().unwrap()).expect("commit node-built psbt");
    wait_in_mempool(&txid);
    assert_eq!(node_mempool_fee(&txid).0, 2_000);
    assert_eq!(balance_of(state), before - coin.amount_sat);
    mine_blocks(1);

    // Garbage is refused.
    assert!(decode(WalletNetwork::Regtest, "bm90IGEgcHNidA==", Some(state)).is_err());
    assert!(wallet_process(state, "bm90IGEgcHNidA==").is_err());

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror PSBT interop with Core: OK");
}

/// WAL-02/03 mirror: the same phrase always opens the same wallet, a
/// BIP-39 passphrase (25th word) opens a different one, and a restore finds
/// the funds only with the right passphrase.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_seed_determinism_and_25th_word() {
    use phoenix_pocx_lib::btcx_wallet::commands::first_address_impl;
    let servers = || vec![electrum_url().to_string()];

    let plain = fresh_wallet("plain");
    let plain_first = first_address_impl(&plain.state).unwrap();
    assert!(plain_first.starts_with("rpocx1q"), "{plain_first}");
    let mnemonic = plain.mnemonic.clone();
    plain.state.close_runtime();

    let again = fresh_wallet_on("again", Some(&mnemonic), "", servers());
    assert_eq!(first_address_impl(&again.state).unwrap(), plain_first);
    again.state.close_runtime();

    let hidden = fresh_wallet_on("hidden", Some(&mnemonic), "correct horse", servers());
    let hidden_first = first_address_impl(&hidden.state).unwrap();
    assert_ne!(hidden_first, plain_first, "the 25th word changes every key");
    fund_wallet(&hidden.state, &hidden_first, 0.3);
    hidden.state.close_runtime();

    let other_case = fresh_wallet_on("case", Some(&mnemonic), "Correct horse", servers());
    assert_ne!(first_address_impl(&other_case.state).unwrap(), hidden_first);
    other_case.state.close_runtime();

    // Restore on a clean data directory: right passphrase → the funds.
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", data.path());
    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, servers());
        })
        .unwrap();
    restore_wallet_impl(
        &state,
        None,
        &mnemonic,
        None,
        "correct horse",
        Some("back".into()),
        None,
    )
    .expect("restore with the 25th word");
    wait_for_balance(&state, 30_000_000, "restored with the 25th word");
    assert_eq!(first_address_impl(&state).unwrap(), hidden_first);
    state.close_runtime();

    // Without it: a valid, empty wallet.
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", data.path());
    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, servers());
        })
        .unwrap();
    restore_wallet_impl(&state, None, &mnemonic, None, "", Some("bare".into()), None)
        .expect("restore without the 25th word");
    state.ensure_first_sync().unwrap();
    assert_eq!(balance_of(&state), 0);
    assert_eq!(first_address_impl(&state).unwrap(), plain_first);

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror WAL-02/03 seed determinism + 25th word: OK");
}

/// SYNC mirror: with a dead server first in the list, the wallet still
/// syncs, sends and tracks the chain through the next one.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_electrum_failover() {
    // Nothing listens on port 1.
    let fx = fresh_wallet_on(
        "failover",
        None,
        "",
        vec!["tcp://127.0.0.1:1".to_string(), electrum_url().to_string()],
    );
    let state = &fx.state;
    let backend = state.backend().unwrap();
    let address = backend.wallet_new_address().unwrap();
    fund_wallet(state, &address, 0.5);
    println!("runtime servers: {:?}", state.runtime_urls());

    let miner = miner_address();
    let txid = backend
        .wallet_send(
            &miner,
            10_000_000,
            chain_electrum::SendFee::RatePerKvb(2000),
        )
        .expect("send through the fallback server");
    wait_in_mempool(&txid);
    let (fee, _) = node_mempool_fee(&txid);
    mine_blocks(1);
    wait_for_balance(
        state,
        50_000_000 - 10_000_000 - fee,
        "after the send confirmed",
    );

    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror SYNC failover: OK");
}

/// WAL-05b mirror: the legacy (v30, coin type 0') branch is probed on test
/// networks too, so the migration path is testable off mainnet and both
/// backends scan the same legacy set. Coins sent to `84'/0'` of a seed are
/// found by a restore, reported as a legacy-branch hit and placed in a
/// legacy pocket next to the current-branch wallet.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_restore_finds_legacy_coin_type_0() {
    use phoenix_pocx_lib::btcx_wallet::manager::candidate_spks;

    // A throwaway wallet only to mint a mnemonic.
    let donor = fresh_wallet("legacy-donor");
    let mnemonic = donor.mnemonic.clone();
    donor.state.close_runtime();

    let legacy = DescriptorPolicy {
        kind: DescriptorKindCfg::Bip84,
        coin_type: 0,
    };
    let seed = chain_keys::WalletSeed::from_mnemonic(&mnemonic, "").unwrap();
    let spk = candidate_spks(&seed, legacy, 0, 1).unwrap().remove(0);
    let decoded = rpc(
        None,
        "decodescript",
        serde_json::json!([spk.to_hex_string()]),
    );
    let address = decoded["address"].as_str().expect("address").to_string();
    fund_and_mine(&address, 0.4);
    std::thread::sleep(Duration::from_secs(4)); // electrs indexes the block

    let data = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", data.path());
    let state = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    state
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();
    let restored = restore_wallet_impl(&state, None, &mnemonic, None, "", Some("old".into()), None)
        .expect("restore");
    assert!(!restored.fresh);
    assert_eq!(
        restored.hits.iter().map(|h| h.policy).collect::<Vec<_>>(),
        vec![legacy],
        "only the legacy branch holds history"
    );
    // The wallet itself opens on the CURRENT branch (84'/1'); the legacy
    // coins sit in a spend-only pocket of the same group.
    assert_eq!(restored.selected.coin_type, 1);
    let config = state.get_config();
    let pocket = config
        .wallet_names(WalletNetwork::Regtest)
        .into_iter()
        .find(|n| {
            config
                .wallet_meta(WalletNetwork::Regtest, n)
                .is_some_and(|m| m.policy == legacy)
        })
        .expect("a legacy pocket was created");
    assert_eq!(config.group_of(WalletNetwork::Regtest, &pocket), "old");
    select_wallet_impl(&state, None, &pocket).expect("open the legacy pocket");
    wait_for_balance(&state, 40_000_000, "legacy coins in the pocket");
    state.close_runtime();
}

/// One PSBT as BOTH backends read it — the raw material of the
/// frontend's view-parity unit test (`psbt-parity.spec.ts`).
fn parity_case(name: &str, psbt: &str) -> serde_json::Value {
    use phoenix_pocx_lib::btcx_wallet::psbt::{analyze, decode};
    serde_json::json!({
        "name": name,
        "psbt": psbt,
        "core": {
            "decoded": rpc(None, "decodepsbt", serde_json::json!([psbt])),
            "analysis": rpc(None, "analyzepsbt", serde_json::json!([psbt])),
        },
        "remote": {
            "decoded": decode(WalletNetwork::Regtest, psbt, None).unwrap(),
            "analysis": analyze(psbt).unwrap(),
        },
    })
}

/// The wallet's and the node's `analyzepsbt` agree on the next role and
/// (within the DER-length slack) on the size.
fn assert_analysis_matches_node(what: &str, psbt: &str) {
    use phoenix_pocx_lib::btcx_wallet::psbt::analyze;
    let ours = analyze(psbt).unwrap();
    let node = rpc(None, "analyzepsbt", serde_json::json!([psbt]));
    assert_eq!(
        ours.next,
        node["next"].as_str().unwrap(),
        "{what}: next role"
    );
    if let Some(node_vsize) = node["estimated_vsize"].as_u64() {
        let our_vsize = ours
            .estimated_vsize
            .unwrap_or_else(|| panic!("{what}: no vsize"));
        assert!(
            our_vsize.abs_diff(node_vsize) <= 2,
            "{what}: vsize wallet {our_vsize}, node {node_vsize}"
        );
    }
}

/// PSBT parity with the node beyond the wallet's own single-sig coins:
/// compose options (RBF off, locktime 0, custom change, custom change +
/// subtract-fee), `joinpsbts`, and reading / finalizing FOREIGN inputs —
/// k-of-n multisig, legacy P2PKH and nested segwit — without an open
/// wallet, each compared with the node's own decode / analyze / finalize.
#[test]
#[ignore = "needs a running regtest bitcoind (127.0.0.1:18443) + electrs (127.0.0.1:60401)"]
fn regtest_mirror_psbt_parity() {
    use phoenix_pocx_lib::btcx_wallet::psbt::{
        analyze, combine, commit_tx, create_funded_psbt, decode, finalize, join, wallet_process,
        wallet_utxos, PsbtComposeOptions, PsbtRecipient,
    };
    let node_wallet = rpc(None, "listwallets", serde_json::json!([]))[0]
        .as_str()
        .unwrap()
        .to_string();
    let node = Some(node_wallet.as_str());
    let mut cases: Vec<serde_json::Value> = Vec::new();

    let fx = fresh_wallet("parity");
    let state = &fx.state;
    let backend = state.backend().unwrap();
    for _ in 0..4 {
        let address = backend.wallet_new_address().unwrap();
        fund_wallet(state, &address, 0.5);
    }
    let pay = |sat: u64| {
        vec![PsbtRecipient {
            address: miner_address(),
            amount_sat: sat,
        }]
    };

    // --- compose: replaceable + locktime ------------------------------------
    let default = create_funded_psbt(state, &pay(1_000_000), Some(2.0), None).unwrap();
    let seen = decode(WalletNetwork::Regtest, &default, Some(state)).unwrap();
    assert!(
        seen.vin.iter().all(|i| i.sequence == 0xFFFF_FFFD),
        "RBF by default"
    );
    cases.push(parity_case("wallet-composed, unsigned", &default));

    let fixed = create_funded_psbt(
        state,
        &pay(1_000_000),
        Some(2.0),
        Some(PsbtComposeOptions {
            replaceable: Some(false),
            locktime: Some(0),
            ..Default::default()
        }),
    )
    .unwrap();
    let seen = decode(WalletNetwork::Regtest, &fixed, Some(state)).unwrap();
    assert!(
        seen.vin.iter().all(|i| i.sequence == 0xFFFF_FFFE),
        "replaceable: false does not signal RBF"
    );
    assert_eq!(seen.locktime, 0, "locktime 0 is locktime 0");
    let node_view = rpc(None, "decodepsbt", serde_json::json!([fixed]));
    assert_eq!(node_view["tx"]["locktime"], 0);
    assert_eq!(node_view["tx"]["vin"][0]["sequence"], 0xFFFF_FFFEu32);

    // --- compose: custom change address -------------------------------------
    let change_to = miner_address();
    let custom = create_funded_psbt(
        state,
        &pay(1_000_000),
        Some(2.0),
        Some(PsbtComposeOptions {
            change_address: Some(change_to.clone()),
            ..Default::default()
        }),
    )
    .unwrap();
    let seen = decode(WalletNetwork::Regtest, &custom, Some(state)).unwrap();
    assert_eq!(seen.vout.len(), 2);
    assert_eq!(
        seen.vout.iter().filter(|o| o.is_mine).count(),
        0,
        "no change back to the wallet"
    );
    let change = seen
        .vout
        .iter()
        .find(|o| o.address.as_deref() == Some(change_to.as_str()))
        .expect("change goes to the custom address");
    let inputs: u64 = seen.inputs.iter().map(|i| i.utxo_value_sat.unwrap()).sum();
    assert_eq!(change.value_sat, inputs - 1_000_000 - seen.fee_sat.unwrap());

    // … together with subtract-fee: the recipient pays the fee, the change
    // (inputs − the typed amount) still goes to the custom address.
    let both = create_funded_psbt(
        state,
        &pay(1_000_000),
        Some(2.0),
        Some(PsbtComposeOptions {
            change_address: Some(change_to.clone()),
            subtract_fee_output: Some(0),
            ..Default::default()
        }),
    )
    .unwrap();
    let seen = decode(WalletNetwork::Regtest, &both, Some(state)).unwrap();
    let fee = seen.fee_sat.unwrap();
    let inputs: u64 = seen.inputs.iter().map(|i| i.utxo_value_sat.unwrap()).sum();
    assert_eq!(seen.vout.iter().filter(|o| o.is_mine).count(), 0);
    let mut values: Vec<u64> = seen.vout.iter().map(|o| o.value_sat).collect();
    values.sort_unstable();
    let mut expected = vec![1_000_000 - fee, inputs - 1_000_000];
    expected.sort_unstable();
    assert_eq!(values, expected, "fee out of the recipient, change intact");
    let change = seen
        .vout
        .iter()
        .find(|o| o.address.as_deref() == Some(change_to.as_str()))
        .unwrap();
    assert_eq!(change.value_sat, inputs - 1_000_000);
    // The node accepts the result.
    let signed = wallet_process(state, &both).unwrap();
    assert!(signed.complete);
    let accept = rpc(
        None,
        "testmempoolaccept",
        serde_json::json!([[signed.hex.clone().unwrap()]]),
    );
    assert_eq!(accept[0]["allowed"], true, "{accept}");
    cases.push(parity_case("wallet-signed, final", &signed.psbt));

    // --- join ----------------------------------------------------------------
    let coins = wallet_utxos(state).unwrap();
    let one = |i: usize| {
        create_funded_psbt(
            state,
            &pay(2_000_000),
            Some(2.0),
            Some(PsbtComposeOptions {
                utxos: Some(vec![format!("{}:{}", coins[i].txid, coins[i].vout)]),
                ..Default::default()
            }),
        )
        .unwrap()
    };
    let (a, b) = (one(0), one(1));
    let joined = join(&[a.clone(), b.clone()]).expect("join");
    let ours = decode(WalletNetwork::Regtest, &joined, Some(state)).unwrap();
    let theirs = rpc(None, "joinpsbts", serde_json::json!([[a, b]]));
    let theirs = decode(
        WalletNetwork::Regtest,
        theirs.as_str().unwrap(),
        Some(state),
    )
    .unwrap();
    let outpoints = |d: &phoenix_pocx_lib::btcx_wallet::psbt::PsbtDecodeDto| {
        let mut v: Vec<String> = d
            .vin
            .iter()
            .map(|i| format!("{}:{}", i.txid, i.vout))
            .collect();
        v.sort();
        v
    };
    let outs = |d: &phoenix_pocx_lib::btcx_wallet::psbt::PsbtDecodeDto| {
        let mut v: Vec<(String, u64)> = d
            .vout
            .iter()
            .map(|o| (o.script_hex.clone(), o.value_sat))
            .collect();
        v.sort();
        v
    };
    assert_eq!(ours.vin.len(), 2);
    assert_eq!(
        outpoints(&ours),
        outpoints(&theirs),
        "same inputs as joinpsbts"
    );
    assert_eq!(outs(&ours), outs(&theirs), "same outputs as joinpsbts");
    assert_eq!(ours.fee_sat, theirs.fee_sat);
    assert_eq!(ours.locktime, theirs.locktime);
    assert!(
        join(std::slice::from_ref(&a)).is_err(),
        "one PSBT is not a join"
    );
    assert!(
        join(&[a.clone(), a.clone()]).is_err(),
        "the same input twice"
    );
    let signed = wallet_process(state, &joined).unwrap();
    assert!(signed.complete, "the wallet signs both of its inputs");
    let before = balance_of(state);
    let txid = commit_tx(state, signed.hex.as_deref().unwrap()).expect("commit the join");
    wait_in_mempool(&txid);
    assert_eq!(
        balance_of(state),
        before - 4_000_000 - ours.fee_sat.unwrap()
    );
    mine_blocks(1);

    // --- foreign inputs, read and finalized WITHOUT an open wallet -----------
    let data = tempfile::tempdir().unwrap();
    std::env::set_var("PHOENIX_DATA_DIR", data.path());
    let closed = phoenix_pocx_lib::btcx_wallet::create_btcx_wallet_state();
    closed
        .update_config(|c| {
            c.network = WalletNetwork::Regtest;
            c.set_servers(WalletNetwork::Regtest, vec![electrum_url().to_string()]);
        })
        .unwrap();

    // 2-of-3 multisig built from three keys of the node wallet's master key.
    let listed = rpc(node, "listdescriptors", serde_json::json!([true]));
    let master = listed["descriptors"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["desc"].as_str())
        .find_map(|d| {
            let start = d.find("tprv")?;
            Some(d[start..].split('/').next()?.to_string())
        })
        .expect("the node wallet's master tprv");
    let checksummed = |desc: String| -> String {
        let info = rpc(None, "getdescriptorinfo", serde_json::json!([desc]));
        format!("{desc}#{}", info["checksum"].as_str().unwrap())
    };
    let private_multi = format!("wsh(multi(2,{master}/901,{master}/902,{master}/903))");
    let public_multi = rpc(
        None,
        "getdescriptorinfo",
        serde_json::json!([private_multi]),
    )["descriptor"]
        .as_str()
        .unwrap()
        .to_string();
    let multi_address = rpc(None, "deriveaddresses", serde_json::json!([public_multi]))[0]
        .as_str()
        .unwrap()
        .to_string();
    let funding = rpc(
        node,
        "sendtoaddress",
        serde_json::json!([multi_address, 0.2]),
    );
    mine_blocks(1);
    let funding_tx = rpc(
        None,
        "getrawtransaction",
        serde_json::json!([funding, true]),
    );
    let vout = funding_tx["vout"]
        .as_array()
        .unwrap()
        .iter()
        .position(|o| o["scriptPubKey"]["address"] == multi_address.as_str())
        .unwrap();
    let raw = rpc(
        None,
        "createpsbt",
        serde_json::json!([[{ "txid": funding, "vout": vout }], [{ miner_address(): 0.1999 }]]),
    );
    let unsigned = rpc(
        None,
        "utxoupdatepsbt",
        serde_json::json!([raw, [public_multi]]),
    );
    let unsigned = unsigned.as_str().unwrap().to_string();
    let read = decode(WalletNetwork::Regtest, &unsigned, None).unwrap();
    assert_eq!(read.inputs[0].script_type, Some("witness_v0_scripthash"));
    assert_eq!(
        read.inputs[0].utxo_address.as_deref(),
        Some(multi_address.as_str())
    );
    assert!(read.inputs[0].witness_script_hex.is_some());
    let need = analyze(&unsigned).unwrap();
    assert_eq!(need.inputs[0].required_sigs, Some(2));
    assert_eq!(need.inputs[0].missing_sigs, Some(2));
    assert_analysis_matches_node("multisig unsigned", &unsigned);
    cases.push(parity_case("2-of-3 multisig, unsigned", &unsigned));

    let sign_with = |key: u32, psbt: &str| -> String {
        let desc = checksummed(format!("wpkh({master}/{key})"));
        let out = rpc(
            None,
            "descriptorprocesspsbt",
            serde_json::json!([psbt, [desc], "ALL", true, false]),
        );
        out["psbt"].as_str().unwrap().to_string()
    };
    let first = sign_with(901, &unsigned);
    let need = analyze(&first).unwrap();
    assert_eq!(need.inputs[0].required_sigs, Some(2));
    assert_eq!(need.inputs[0].missing_sigs, Some(1), "1 of 2 collected");
    assert_eq!(need.next, "signer", "one signature is not enough");
    assert_eq!(
        decode(WalletNetwork::Regtest, &first, None).unwrap().inputs[0]
            .sig_pubkeys
            .len(),
        1
    );
    let half = finalize(&closed, &first).unwrap();
    assert!(!half.complete, "nothing to finalize with one signature");
    cases.push(parity_case("2-of-3 multisig, 1 signature", &first));

    let second = sign_with(903, &unsigned);
    let both_sigs = combine(&[first.clone(), second]).unwrap();
    let need = analyze(&both_sigs).unwrap();
    assert_eq!(need.inputs[0].missing_sigs, Some(0));
    assert_eq!(need.next, "finalizer");
    assert_analysis_matches_node("multisig 2 signatures", &both_sigs);
    cases.push(parity_case("2-of-3 multisig, 2 signatures", &both_sigs));
    let done = finalize(&closed, &both_sigs).expect("finalize without a wallet");
    assert!(done.complete, "threshold reached → final");
    let node_done = rpc(None, "finalizepsbt", serde_json::json!([both_sigs]));
    assert_eq!(
        done.hex.as_deref(),
        node_done["hex"].as_str(),
        "same transaction as the node"
    );
    let accept = rpc(
        None,
        "testmempoolaccept",
        serde_json::json!([[done.hex.unwrap()]]),
    );
    assert_eq!(accept[0]["allowed"], true, "{accept}");

    // Legacy P2PKH and nested segwit coins of the node wallet.
    for (kind, script_type) in [("legacy", "pubkeyhash"), ("p2sh-segwit", "scripthash")] {
        let address = rpc(node, "getnewaddress", serde_json::json!(["", kind]));
        let address = address.as_str().unwrap().to_string();
        let funding = rpc(node, "sendtoaddress", serde_json::json!([address, 0.3]));
        mine_blocks(1);
        let funding_tx = rpc(
            None,
            "getrawtransaction",
            serde_json::json!([funding, true]),
        );
        let vout = funding_tx["vout"]
            .as_array()
            .unwrap()
            .iter()
            .position(|o| o["scriptPubKey"]["address"] == address.as_str())
            .unwrap();
        let raw = rpc(
            None,
            "createpsbt",
            serde_json::json!([[{ "txid": funding, "vout": vout }], [{ miner_address(): 0.2999 }]]),
        );
        // The node wallet as UPDATER (sign = false): UTXO, scripts, key paths.
        let updated = rpc(node, "walletprocesspsbt", serde_json::json!([raw, false]));
        let updated = updated["psbt"].as_str().unwrap().to_string();
        let read = decode(WalletNetwork::Regtest, &updated, None).unwrap();
        assert_eq!(read.inputs[0].script_type, Some(script_type), "{kind}");
        assert_eq!(
            read.inputs[0].utxo_address.as_deref(),
            Some(address.as_str())
        );
        assert_eq!(read.inputs[0].utxo_value_sat, Some(30_000_000));
        assert_eq!(read.fee_sat, Some(10_000));
        let need = analyze(&updated).unwrap();
        assert_eq!(need.inputs[0].required_sigs, Some(1), "{kind}");
        assert_analysis_matches_node(kind, &updated);
        cases.push(parity_case(&format!("{kind} input, unsigned"), &updated));

        // The node signs without finalizing; the wallet side finalizes.
        let signed = rpc(
            node,
            "walletprocesspsbt",
            serde_json::json!([updated, true, "ALL", true, false]),
        );
        let signed = signed["psbt"].as_str().unwrap().to_string();
        assert_eq!(analyze(&signed).unwrap().next, "finalizer", "{kind}");
        cases.push(parity_case(&format!("{kind} input, signed"), &signed));
        let done = finalize(&closed, &signed).unwrap();
        assert!(done.complete, "{kind}: finalized without a wallet");
        let node_done = rpc(None, "finalizepsbt", serde_json::json!([signed]));
        assert_eq!(done.hex.as_deref(), node_done["hex"].as_str(), "{kind}");
    }

    // Regenerate the frontend's parity fixtures on request.
    if std::env::var_os("BTCX_WRITE_PSBT_FIXTURES").is_some() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/app/features/psbt/testing/psbt-parity.fixtures.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, serde_json::to_string_pretty(&cases).unwrap() + "\n").unwrap();
        println!("wrote {} parity cases to {}", cases.len(), path.display());
    }

    closed.close_runtime();
    state.close_runtime();
    restore_node_clock();
    std::env::remove_var("PACT_DISABLE_KEYRING");
    println!("mirror PSBT parity: OK");
}
