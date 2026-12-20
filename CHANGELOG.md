# Phoenix Wallet 2.5.1

The parity release: nodeless (Electrum) mode and local-node (Core) mode now show and do the same things in the Transaction Builder, on restore and on the forging-assignment page — on a renewed wallet engine and with authenticated Electrum connections.

## Heads-up before you update

- **Electrum servers are now authenticated.** `ssl://` servers are checked against public certificate authorities; a self-signed server is remembered on first contact, and the connection is refused if its certificate later changes. Until now any certificate was accepted. A self-signed server must present a certificate that is valid for its hostname and dates — servers with an outdated (X.509 v1) or mismatched certificate stop connecting. If a server you trust changed its certificate on purpose, use the new **reset certificate** button next to its test result in the server list. The default server is not affected.

## Added

- **Transaction Builder, nodeless mode:** join PSBTs, custom change address, and the replace-by-fee switch — the three options that were Core-only.
- **Finalize without the wallet:** a fully signed PSBT (single-sig or k-of-n multisig) can be finalized and broadcast in nodeless mode even when its inputs are not from the open wallet.
- **Forging assignments follow transitions:** while an assignment or revocation is in progress the page refreshes with every new block. With Bitcoin PoCX v31.3.1 or newer, an assignment or revocation that is still unconfirmed is shown as pending right after you send it; with older nodes the page behaves as before.

## Fixed

- **A refused assignment no longer blocks the plot (with Bitcoin PoCX v31.3.1 or newer).** When the node refused an assignment or revocation, it used to keep the transaction in the wallet: the plot's coin stayed reserved, and the refused transaction could be sent again later. The node now abandons it by itself. Update the node to get this; Phoenix needs no setting for it.
- **Multisig signature count (Core mode):** a 2-of-3 input with one signature was shown as "1 of 3"; it now reads "1 of 2", the same as in nodeless mode.
- **Transaction Builder views match across modes:** per-input status, script type, missing signatures, fee, size and change are derived by one code path for both backends. Size estimates for legacy, nested-segwit and multisig inputs in nodeless mode are now correct.
- **Locktime 0 means 0** in the builder on both backends; broadcasting a transaction that is already known says so instead of showing a raw error.
- **Restore on testnet/regtest:** wallets are restored on coin type 1 only, with coin type 0 as the legacy branch on every network in both modes; the restore report no longer lists a branch twice.
- **Sync progress with Core v31:** the header-sync target no longer depends on a field newer nodes stopped reporting.
- **Electrum replies are checked:** a transaction returned by a server must match the id that was asked for.

## Maintenance

- Wallet engine moved to BDK 3 (wallet files from earlier versions open unchanged), the OS keystore library to its current major (stored keys stay readable on Windows and macOS), and the seed-encryption libraries were updated (existing seed files stay readable).
- New regtest integration suites exercise both backends against a real node and Electrum server on every change, pinned to Bitcoin PoCX v31.3.1.
- Dependency refresh within current majors.

# Phoenix Wallet 2.4.1

A safety patch for sending. Everyone using nodeless (Electrum) mode should update before their next send.

## Fixed

- **"Subtract fee from amount" in nodeless mode sent the whole wallet.** With the toggle on, the typed amount was ignored and every coin in the wallet went to the recipient (issue #222 — a 200 sat test send swept ~2000 BTCX). The option now means what it says on both backends: the fee comes out of the amount you typed, the rest stays in your wallet, and a send too small to pay its own fee is refused outright. Local-node (Core) mode was never affected.
- **You now confirm the real transaction.** The confirm dialog used to show the wallet's own estimate, and the actual transaction was only built after you confirmed. The wallet now builds the transaction first and shows exactly what will be signed — the amount the recipient receives, the fee with its rate and size, change returning to your wallet, the number of inputs, and the total leaving the wallet. Nothing is signed until you confirm; cancelling moves nothing.
- **Sent transactions show up immediately in nodeless mode** — balance, activity and fee-bump availability no longer wait for the next sync.
- **Transaction Builder (nodeless):** "Max" on an output takes the fee out of that output the way Core does, and change is labelled as change in the review step.

## Maintenance

- Dependency refresh for the security audits (Angular 21.2.26, zip 9, rustls/h2 lines). The Android release workflow can be pinned to a release tag.

# Phoenix Wallet 2.4.0

The wallet-lifecycle release: creating, restoring and switching wallets is now ONE set of flows across desktop and mobile, Core and Electrum — plus a structural fix that makes running several Phoenix instances safe.

## Added

- **BIP39 25th word for multisig.** The multisig wizard's seed step now offers the optional 25th word — folded into the m/48' share derivation on both "generate new" and "I already have a seed", so a passphrase-protected share round-trips to the identical key.
- **Locked wallets are usable from desktop.** Opening or switching to a passphrase-locked Electrum wallet prompts for the passphrase everywhere (wallet page, toolbar switcher) instead of failing silently; unlocking opens and activates the wallet. Fee bump (RBF) and CPFP now also prompt on a locked Core wallet instead of showing a raw RPC error.
- **Wallet rename & delete on desktop (Electrum mode)** — the mobile switcher's swipe actions arrive on desktop via the shared wallet menu.
- **"Generate new" phrase button** on the mobile create flow (desktop parity).
- **Forging assignments: check any address.** The plot-address field accepts free entry again (with the wallet's addresses as suggestions) — paste any address to check its assignment status.

## Changed

- **One create wizard.** Desktop and mobile share the same 4-step create flow (name · phrase+25th word · verify · protect) with step progress, prefilled wallet names, and visible name-conflict messages — Core and Electrum alike.
- **One restore page.** Desktop "Import Wallet" is now the same single restore page as mobile, including the branch report and the scan-again retry on an empty verdict.
- **One wallet switcher (Electrum mode).** The desktop toolbar uses the mobile wallet menu: one open wallet, no fake load/unload rows, lock badge only when a wallet is genuinely locked. "Manage Wallets" just visits the page (the open wallet stays active); Logout closes and locks the wallet.
- **Deterministic mining address.** The mining setup wizard and the assignment page suggest the wallet's FIRST derivation (index 0) in every mode — the same address for the same wallet, everywhere, shown immediately.
- **Recovery phrases copy cleanly.** Selecting and copying a displayed phrase yields only the words — the numbering is no longer copyable text. Secret fields show a single reveal toggle (the browser's own extra eye icon is gone).

## Fixed

- **Running two Phoenix instances no longer corrupts the wallet registry.** Config saves are merge-safe under a cross-process lock and only happen when something actually changed — a second instance (or a stale one) can no longer overwrite freshly created wallets.
- **Send/fee-bump errors surface the real reason** (e.g. an amount below the dust limit) instead of a generic "transaction failed".
- **Lock indicators tell the truth** — an open, unlocked wallet no longer shows a locked padlock on the wallet page.

# Phoenix Wallet 2.3.2

A small patch on 2.3.1.

## Fixed

- **Tablet dashboard flicker.** On mid-sized screens (tablets in landscape, mid-width windows) the dashboard's Recent Transactions table could oscillate between layouts several times a second — the row count and the column widths were feeding back into each other. The table now uses fixed column sizing with tidy single-line rows (long addresses and transaction ids shorten with an ellipsis; the full values are one tap away). The same hardening is applied to the Transactions page.
