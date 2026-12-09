/**
 * RPC contract tests — one spec per node RPC the app calls.
 *
 * Each spec sends the call through the app's own service method (the exact
 * method name and parameter layout the app uses) and checks that the node
 * accepts it and that the answer carries every field the app reads. A node
 * release that renames, removes or reshapes an RPC fails here by name.
 *
 * `zz-rpc-coverage.integration.spec.ts` enforces that no RPC in the app is
 * left without a call from this suite.
 */
// Field lists below are the NON-OPTIONAL members of the matching TypeScript
// interface in `bitcoin/services/rpc/*`. Keep the two in step: a field the
// node stops sending must become optional in the interface (and its readers
// must cope), not silently disappear from the list here.
import {
  setupRegtest,
  RegtestContext,
  Oracle,
  expectFields,
  expectRejection,
  uniqueName,
  waitFor,
} from './harness';
import {
  Transaction,
  Block,
  BlockHeader,
} from '../../app/bitcoin/services/rpc/blockchain-rpc.service';

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('RPC contract', () => {
  let ctx: RegtestContext;
  let wallet: string;
  let address: string;
  let fundingTxid: string;
  let tipHash: string;

  beforeAll(async () => {
    ctx = setupRegtest();
    wallet = uniqueName('contract');
    await ctx.walletRpc.createWallet(wallet, { descriptors: true });
    address = await ctx.walletRpc.getNewAddress(wallet, 'contract-label', 'bech32');
    // Three confirmed coins to work with.
    fundingTxid = await ctx.oracle.fund(address, 1, false);
    await ctx.oracle.fund(address, 2, false);
    await ctx.oracle.fund(address, 3, true);
    tipHash = await ctx.oracle.call<string>('getbestblockhash');
  });

  /** Build, sign and return a ready-to-broadcast transaction from `wallet`. */
  async function signedTx(amount: number, feeRate = 5): Promise<{ hex: string; psbt: string }> {
    const to = await ctx.oracle.externalAddress();
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: amount }], 0, {
      add_inputs: true,
      fee_rate: feeRate,
      replaceable: true,
    });
    const processed = await ctx.walletRpc.walletProcessPsbt(wallet, funded.psbt);
    const finalized = await ctx.walletRpc.finalizePsbt(processed.psbt);
    return { hex: finalized.hex as string, psbt: funded.psbt };
  }

  // -------------------------------------------------------------------------
  describe('blockchain', () => {
    it('getblockchaininfo', async () => {
      const info = await ctx.blockchainRpc.getBlockchainInfo();
      expectFields('getblockchaininfo', info, [
        'chain',
        'blocks',
        'headers',
        'bestblockhash',
        'difficulty',
        'time',
        'mediantime',
        'verificationprogress',
        'initialblockdownload',
        'chainwork',
        'size_on_disk',
        'pruned',
        'warnings',
      ]);
      expect(info.chain).toBe('regtest');
      expect(typeof info.blocks).toBe('number');
    });

    it('getblockcount / getbestblockhash / getblockhash', async () => {
      const height = await ctx.blockchainRpc.getBlockCount();
      const best = await ctx.blockchainRpc.getBestBlockHash();
      expect(height).toBe(await ctx.oracle.height());
      expect(best).toMatch(/^[0-9a-f]{64}$/);
      expect(await ctx.blockchainRpc.getBlockHash(height)).toBe(best);
    });

    it('getblockheader', async () => {
      const header = (await ctx.blockchainRpc.getBlockHeader(tipHash)) as BlockHeader;
      expectFields('getblockheader', header, [
        'hash',
        'confirmations',
        'height',
        'version',
        'versionHex',
        'merkleroot',
        'time',
        'mediantime',
        'difficulty',
        'chainwork',
        'nTx',
        'previousblockhash',
      ]);
      expect(header.hash).toBe(tipHash);
      const raw = await ctx.blockchainRpc.getBlockHeader(tipHash, false);
      expect(typeof raw).toBe('string');
    });

    it('getblock (verbosity 0, 1, 2)', async () => {
      expect(typeof (await ctx.blockchainRpc.getBlock(tipHash, 0))).toBe('string');
      const block = (await ctx.blockchainRpc.getBlock(tipHash, 1)) as Block;
      expectFields('getblock', block, [
        'hash',
        'height',
        'time',
        'strippedsize',
        'size',
        'weight',
        'tx',
        'nTx',
      ]);
      expect(typeof block.tx[0]).toBe('string');
      const full = (await ctx.blockchainRpc.getBlock(tipHash, 2)) as Block;
      expectFields('getblock tx', full.tx[0], ['txid', 'vin', 'vout']);
    });

    it('getrawtransaction / decoderawtransaction', async () => {
      const tx = (await ctx.blockchainRpc.getRawTransaction(fundingTxid, true)) as Transaction;
      expectFields('getrawtransaction', tx, [
        'txid',
        'hash',
        'version',
        'size',
        'vsize',
        'weight',
        'locktime',
        'vin',
        'vout',
        'hex',
        'blockhash',
        'confirmations',
        'time',
        'blocktime',
      ]);
      expectFields('getrawtransaction vout', tx.vout[0], ['value', 'n', 'scriptPubKey']);
      expectFields('getrawtransaction scriptPubKey', tx.vout[0].scriptPubKey, [
        'asm',
        'hex',
        'type',
      ]);
      expectFields('getrawtransaction vin', tx.vin[0], ['txid', 'vout', 'sequence']);

      const hex = (await ctx.blockchainRpc.getRawTransaction(fundingTxid, false)) as string;
      expect(typeof hex).toBe('string');
      const decoded = await ctx.blockchainRpc.decodeRawTransaction(hex);
      expect(decoded.txid).toBe(fundingTxid);
      expectFields('decoderawtransaction', decoded, ['txid', 'vsize', 'vin', 'vout', 'locktime']);
    });

    it('testmempoolaccept / sendrawtransaction / getmempoolentry / getrawmempool', async () => {
      const { hex } = await signedTx(0.1);
      const accept = await ctx.blockchainRpc.testMempoolAccept([hex]);
      expectFields('testmempoolaccept', accept[0], ['txid', 'allowed']);
      expect(accept[0].allowed).toBeTrue();

      const txid = await ctx.blockchainRpc.sendRawTransaction(hex);
      expect(txid).toBe(accept[0].txid);

      const entry = await ctx.blockchainRpc.getMempoolEntry(txid);
      expectFields('getmempoolentry', entry, [
        'vsize',
        'weight',
        'time',
        'height',
        'descendantcount',
        'descendantsize',
        'ancestorcount',
        'ancestorsize',
        'fees',
        'depends',
        'spentby',
        'bip125-replaceable',
        'unbroadcast',
      ]);
      expectFields('getmempoolentry fees', entry.fees, [
        'base',
        'modified',
        'ancestor',
        'descendant',
      ]);

      const pool = (await ctx.blockchainRpc.getRawMempool(false)) as string[];
      expect(pool).toContain(txid);
      const verbose = (await ctx.blockchainRpc.getRawMempool(true)) as Record<string, unknown>;
      expect(Object.keys(verbose)).toContain(txid);
      await ctx.oracle.mine(1);
    });

    it('getmempoolinfo', async () => {
      expectFields('getmempoolinfo', await ctx.blockchainRpc.getMempoolInfo(), [
        'loaded',
        'size',
        'bytes',
        'usage',
        'total_fee',
        'maxmempool',
        'mempoolminfee',
        'minrelaytxfee',
        'incrementalrelayfee',
        'unbroadcastcount',
        'fullrbf',
      ]);
    });

    it('getnetworkinfo', async () => {
      const info = await ctx.blockchainRpc.getNetworkInfo();
      expectFields('getnetworkinfo', info, [
        'version',
        'subversion',
        'protocolversion',
        'localservices',
        'localservicesnames',
        'localrelay',
        'timeoffset',
        'networkactive',
        'connections',
        'connections_in',
        'connections_out',
        'networks',
        'relayfee',
        'incrementalfee',
        'localaddresses',
        'warnings',
      ]);
      expectFields('getnetworkinfo networks', info.networks[0], [
        'name',
        'limited',
        'reachable',
        'proxy',
        'proxy_randomize_credentials',
      ]);
      // A list since Core v28; the app's type allows both.
      expect(Array.isArray(info.warnings) || typeof info.warnings === 'string').toBeTrue();
    });

    it('getpeerinfo / getconnectioncount', async () => {
      const peers = await waitFor('a connected peer', async () => {
        const list = await ctx.blockchainRpc.getPeerInfo();
        return list.length > 0 ? list : null;
      });
      // The fields the peers page and the sync-status logic read. Note what
      // is NOT here: `startingheight`, removed by Core v31.
      expectFields('getpeerinfo', peers[0], [
        'id',
        'addr',
        'network',
        'services',
        'servicesnames',
        'relaytxes',
        'lastsend',
        'lastrecv',
        'last_transaction',
        'last_block',
        'bytessent',
        'bytesrecv',
        'conntime',
        'timeoffset',
        'version',
        'subver',
        'inbound',
        'bip152_hb_to',
        'bip152_hb_from',
        'presynced_headers',
        'synced_headers',
        'synced_blocks',
        'inflight',
        'addr_relay_enabled',
        'addr_processed',
        'addr_rate_limited',
        'permissions',
        'minfeefilter',
        'bytessent_per_msg',
        'bytesrecv_per_msg',
        'connection_type',
        'transport_protocol_type',
        'session_id',
      ]);
      expect(await ctx.blockchainRpc.getConnectionCount()).toBeGreaterThanOrEqual(1);
    });

    it('estimatesmartfee', async () => {
      const estimate = await ctx.blockchainRpc.estimateSmartFee(6);
      expectFields('estimatesmartfee', estimate, ['blocks']);
      // A young regtest chain has no estimate: the app must cope with
      // `errors` and no `feerate` (CoreWalletBackend.feeEstimates → null).
      expect(estimate.feerate !== undefined || Array.isArray(estimate.errors)).toBeTrue();
    });

    it('validateaddress', async () => {
      const valid = await ctx.blockchainRpc.validateAddress(address);
      expectFields('validateaddress', valid, ['isvalid', 'address', 'scriptPubKey', 'iswitness']);
      expect(valid.isvalid).toBeTrue();
      expect((await ctx.blockchainRpc.validateAddress('not-an-address')).isvalid).toBeFalse();
    });

    it('getchaintips / getdifficulty / getchaintxstats', async () => {
      const tips = await ctx.blockchainRpc.getChainTips();
      expectFields('getchaintips', tips[0], ['height', 'hash', 'branchlen', 'status']);
      expect(tips.some(t => t.status === 'active')).toBeTrue();
      expect(typeof (await ctx.blockchainRpc.getDifficulty())).toBe('number');
      expectFields('getchaintxstats', await ctx.blockchainRpc.getChainTxStats(), [
        'time',
        'txcount',
        'window_block_count',
      ]);
    });

    it('scantxoutset', async () => {
      const scan = await ctx.blockchainRpc.scanTxOutSet([{ desc: `addr(${address})` }]);
      expectFields('scantxoutset', scan, [
        'success',
        'txouts',
        'height',
        'bestblock',
        'unspents',
        'total_amount',
      ]);
      expect(scan.success).toBeTrue();
      expect(scan.unspents.length).toBeGreaterThan(0);
      expectFields('scantxoutset unspent', scan.unspents[0], [
        'txid',
        'vout',
        'scriptPubKey',
        'desc',
        'amount',
        'height',
      ]);
    });
  });

  // -------------------------------------------------------------------------
  describe('wallet', () => {
    it('listwallets / listwalletdir / getwalletinfo', async () => {
      expect(await ctx.walletRpc.listWallets()).toContain(wallet);
      const dir = await ctx.walletRpc.listWalletDir();
      expect(dir.wallets.map(w => w.name)).toContain(wallet);
      const info = await ctx.walletRpc.getWalletInfo(wallet);
      expectFields('getwalletinfo', info, [
        'walletname',
        'walletversion',
        'format',
        'txcount',
        'keypoolsize',
        'private_keys_enabled',
        'avoid_reuse',
        'scanning',
        'descriptors',
        'external_signer',
      ]);
      expect(info.walletname).toBe(wallet);
    });

    it('unloadwallet / loadwallet', async () => {
      const scratch = uniqueName('loadunload');
      await ctx.walletRpc.createWallet(scratch, { descriptors: true });
      await ctx.walletRpc.unloadWallet(scratch);
      expect(await ctx.walletRpc.listWallets()).not.toContain(scratch);
      const loaded = await ctx.walletRpc.loadWallet(scratch);
      expect(loaded.name).toBe(scratch);
      expect(await ctx.walletRpc.listWallets()).toContain(scratch);
    });

    it('getbalances / getbalance', async () => {
      const balances = await ctx.walletRpc.getBalances(wallet);
      expectFields('getbalances', balances, ['mine', 'lastprocessedblock']);
      expectFields('getbalances mine', balances.mine, ['trusted', 'untrusted_pending', 'immature']);
      expect(await ctx.walletRpc.getBalance(wallet)).toBeCloseTo(balances.mine.trusted, 8);
    });

    it('getnewaddress (all four types) / getrawchangeaddress / getaddressinfo', async () => {
      const prefixes: Record<string, RegExp> = {
        legacy: /^[mn]/,
        'p2sh-segwit': /^2/,
        bech32: /^rpocx1q/,
        bech32m: /^rpocx1p/,
      };
      for (const type of ['legacy', 'p2sh-segwit', 'bech32', 'bech32m'] as const) {
        const fresh = await ctx.walletRpc.getNewAddress(wallet, '', type);
        expect(fresh).withContext(type).toMatch(prefixes[type]);
      }
      const change = await ctx.walletRpc.getRawChangeAddress(wallet, 'bech32');
      const info = await ctx.walletRpc.getAddressInfo(wallet, change);
      expectFields('getaddressinfo', info, [
        'address',
        'scriptPubKey',
        'ismine',
        'solvable',
        'isscript',
        'ischange',
        'iswitness',
        'hdkeypath',
        'labels',
      ]);
      expect(info.ismine).toBeTrue();
      expect(info.ischange).toBeTrue();
    });

    it('setlabel / listlabels / getaddressesbylabel', async () => {
      const labelled = await ctx.walletRpc.getNewAddress(wallet, '', 'bech32');
      await ctx.walletRpc.setLabel(wallet, labelled, 'savings');
      expect(await ctx.walletRpc.listLabels(wallet)).toContain('savings');
      const byLabel = await ctx.walletRpc.getAddressesByLabel(wallet, 'savings');
      expect(Object.keys(byLabel)).toEqual([labelled]);
      expectFields('getaddressesbylabel entry', byLabel[labelled], ['purpose']);
    });

    it('listtransactions / gettransaction', async () => {
      const txs = await ctx.walletRpc.listTransactions(wallet, '*', 50);
      const funding = txs.find(t => t.txid === fundingTxid);
      expectFields('listtransactions', funding, [
        'address',
        'category',
        'amount',
        'vout',
        'confirmations',
        'blockhash',
        'blockheight',
        'blocktime',
        'txid',
        'time',
        'timereceived',
      ]);
      expect(funding?.category).toBe('receive');
      const tx = await ctx.walletRpc.getTransaction(wallet, fundingTxid);
      expectFields('gettransaction', tx, [
        'amount',
        'confirmations',
        'txid',
        'time',
        'details',
        'hex',
      ]);
    });

    it('listunspent / lockunspent / listlockunspent', async () => {
      const utxos = await ctx.walletRpc.listUnspent(wallet);
      expect(utxos.length).toBeGreaterThan(0);
      expectFields('listunspent', utxos[0], [
        'txid',
        'vout',
        'address',
        'scriptPubKey',
        'amount',
        'confirmations',
        'spendable',
        'solvable',
        'safe',
      ]);
      const coin = { txid: utxos[0].txid, vout: utxos[0].vout };
      expect(await ctx.walletRpc.lockUnspent(wallet, false, [coin])).toBeTrue();
      const locked = await ctx.walletRpc.listLockUnspent(wallet);
      expect(locked).toEqual([jasmine.objectContaining(coin)]);
      expect(await ctx.walletRpc.lockUnspent(wallet, true, [coin])).toBeTrue();
      expect(await ctx.walletRpc.listLockUnspent(wallet)).toEqual([]);
    });

    it('listreceivedbyaddress', async () => {
      const received = await ctx.walletRpc.listReceivedByAddress(wallet, 0, true);
      const entry = received.find(r => r.address === address);
      expectFields('listreceivedbyaddress', entry, [
        'address',
        'amount',
        'confirmations',
        'label',
        'txids',
      ]);
    });

    it('sendtoaddress / sendmany', async () => {
      const to = await ctx.oracle.externalAddress();
      const txid = await ctx.walletRpc.sendToAddress(wallet, to, 0.01, { feeRate: 3 });
      expect(txid).toMatch(/^[0-9a-f]{64}$/);
      expect((await ctx.oracle.tx(txid)).vout.some(o => o.scriptPubKey.address === to)).toBeTrue();

      const a = await ctx.oracle.externalAddress();
      const b = await ctx.oracle.externalAddress();
      const many = await ctx.walletRpc.sendMany(wallet, { [a]: 0.01, [b]: 0.02 }, { feeRate: 3 });
      const outs = (await ctx.oracle.tx(many)).vout.map(o => o.scriptPubKey.address);
      expect(outs).toContain(a);
      expect(outs).toContain(b);
      await ctx.oracle.mine(1);
    });

    it('bumpfee / psbtbumpfee / abandontransaction', async () => {
      const to = await ctx.oracle.externalAddress();
      const original = await ctx.walletRpc.sendToAddress(wallet, to, 0.01, {
        feeRate: 2,
        replaceable: true,
      });

      const psbtBump = await ctx.walletRpc.psbtBumpFee(wallet, original, { feeRate: 10 });
      expectFields('psbtbumpfee', psbtBump, ['psbt', 'origfee', 'fee']);

      const bumped = await ctx.walletRpc.bumpFee(wallet, original, { feeRate: 10 });
      expectFields('bumpfee', bumped, ['txid', 'origfee', 'fee']);
      expect(await ctx.oracle.inMempool(bumped.txid))
        .withContext('replacement in mempool')
        .toBeTrue();
      expect(await ctx.oracle.inMempool(original))
        .withContext('original evicted')
        .toBeFalse();

      // The replaced original is out of the mempool, so it can be abandoned.
      await ctx.oracle.settle();
      await ctx.walletRpc.abandonTransaction(wallet, original);
      const abandoned = await ctx.oracle.call<{ details: { abandoned?: boolean }[] }>(
        'gettransaction',
        [original],
        wallet
      );
      expect(abandoned.details.some(d => d.abandoned))
        .withContext(JSON.stringify(abandoned.details))
        .toBeTrue();
      // A transaction that is still in the mempool cannot be.
      const refusal = await expectRejection(ctx.walletRpc.abandonTransaction(wallet, bumped.txid));
      expect(refusal).toContain('not eligible for abandonment');
      await ctx.oracle.mine(1);
    });

    it('listdescriptors / getdescriptorinfo / deriveaddresses', async () => {
      const listed = await ctx.walletRpc.listDescriptors(wallet);
      expectFields('listdescriptors', listed, ['wallet_name', 'descriptors']);
      const wpkh = listed.descriptors.find(d => d.desc.startsWith('wpkh(') && !d.internal);
      expectFields('listdescriptors entry', wpkh, ['desc', 'timestamp', 'active', 'range']);
      const info = await ctx.walletRpc.getDescriptorInfo(wpkh!.desc);
      expectFields('getdescriptorinfo', info, [
        'descriptor',
        'checksum',
        'isrange',
        'issolvable',
        'hasprivatekeys',
      ]);
      const derived = await ctx.walletRpc.deriveAddresses(wpkh!.desc, [0, 2]);
      expect(derived.length).toBe(3);
      expect(derived[0]).toMatch(/^rpocx1q/);
    });

    it('createwallet (blank) / importdescriptors / rescanblockchain / abortrescan', async () => {
      const imported = uniqueName('imported');
      const created = await ctx.walletRpc.createWallet(imported, {
        blank: true,
        descriptors: true,
      });
      expect(created.name).toBe(imported);
      const set = ctx.descriptors.generateNewWalletDescriptors(MNEMONIC, {
        isTestnet: true,
        addressRange: [0, 20],
      });
      const results = await ctx.walletRpc.importDescriptors(
        imported,
        ctx.descriptors.formatForImport(set)
      );
      expect(results.length).toBeGreaterThan(0);
      for (const result of results) {
        expect(result.success).withContext(JSON.stringify(result.error)).toBeTrue();
      }
      const rescan = await ctx.walletRpc.rescanBlockchain(imported, 0);
      expectFields('rescanblockchain', rescan, ['start_height', 'stop_height']);
      expect(await ctx.walletRpc.abortRescan(imported)).toBeFalse();
    });

    it('encryptwallet / walletpassphrase / walletlock / walletpassphrasechange', async () => {
      const secured = uniqueName('secured');
      await ctx.walletRpc.createWallet(secured, { descriptors: true });
      await ctx.walletRpc.encryptWallet(secured, 'first-pass');
      const locked = await ctx.walletRpc.getWalletInfo(secured);
      expect(locked.unlocked_until).toBe(0);

      await ctx.walletRpc.walletPassphrase(secured, 'first-pass', 60);
      expect((await ctx.walletRpc.getWalletInfo(secured)).unlocked_until).toBeGreaterThan(0);
      await ctx.walletRpc.walletLock(secured);
      expect((await ctx.walletRpc.getWalletInfo(secured)).unlocked_until).toBe(0);

      await ctx.walletRpc.walletPassphraseChange(secured, 'first-pass', 'second-pass');
      const wrong = await expectRejection(
        ctx.walletRpc.walletPassphrase(secured, 'first-pass', 60)
      );
      expect(wrong).toContain('passphrase');
      await ctx.walletRpc.walletPassphrase(secured, 'second-pass', 60);
    });

    it('backupwallet', async () => {
      const destination = `${ctx.env.dataDir}/backup-${uniqueName('w')}.dat`;
      await ctx.walletRpc.backupWallet(wallet, destination);
      // The node restores from the file it just wrote — proof it exists.
      const restored = uniqueName('restored');
      await ctx.oracle.call('restorewallet', [restored, destination]);
      expect(await ctx.walletRpc.listWallets()).toContain(restored);
    });
  });

  // -------------------------------------------------------------------------
  describe('psbt', () => {
    it('walletcreatefundedpsbt / decodepsbt / analyzepsbt / walletprocesspsbt / finalizepsbt', async () => {
      const to = await ctx.oracle.externalAddress();
      const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.05 }], 0, {
        add_inputs: true,
        fee_rate: 4,
        replaceable: true,
      });
      expectFields('walletcreatefundedpsbt', funded, ['psbt', 'fee', 'changepos']);

      const decoded = await ctx.walletRpc.decodePsbt(funded.psbt);
      expectFields('decodepsbt', decoded, ['tx', 'inputs', 'outputs', 'fee']);
      expectFields('decodepsbt tx', decoded.tx, ['txid', 'vin', 'vout', 'locktime', 'vsize']);
      expectFields('decodepsbt input', decoded.inputs[0], ['witness_utxo', 'bip32_derivs']);
      expectFields('decodepsbt witness_utxo', decoded.inputs[0].witness_utxo, [
        'amount',
        'scriptPubKey',
      ]);

      const analysis = await ctx.walletRpc.analyzePsbt(funded.psbt);
      expectFields('analyzepsbt', analysis, [
        'inputs',
        'estimated_vsize',
        'estimated_feerate',
        'fee',
        'next',
      ]);
      expectFields('analyzepsbt input', analysis.inputs?.[0], ['has_utxo', 'is_final', 'next']);

      const processed = await ctx.walletRpc.walletProcessPsbt(wallet, funded.psbt);
      expectFields('walletprocesspsbt', processed, ['psbt', 'complete']);
      expect(processed.complete).toBeTrue();
      const finalized = await ctx.walletRpc.finalizePsbt(processed.psbt);
      expectFields('finalizepsbt', finalized, ['hex', 'complete']);
      expect(finalized.complete).toBeTrue();
    });

    it('createpsbt / combinepsbt / joinpsbts', async () => {
      const utxos = await ctx.walletRpc.listUnspent(wallet);
      expect(utxos.length).toBeGreaterThanOrEqual(2);
      const to = await ctx.oracle.externalAddress();
      const first = await ctx.walletRpc.createPsbt(
        [{ txid: utxos[0].txid, vout: utxos[0].vout }],
        [{ [to]: Number((utxos[0].amount - 0.001).toFixed(8)) }]
      );
      const second = await ctx.walletRpc.createPsbt(
        [{ txid: utxos[1].txid, vout: utxos[1].vout }],
        [{ [to]: Number((utxos[1].amount - 0.001).toFixed(8)) }, { data: 'c0ffee' }]
      );
      expect((await ctx.walletRpc.decodePsbt(second)).tx.vout.length).toBe(2);

      // combine: the same transaction, updated by the wallet twice.
      const updated = await ctx.walletRpc.walletProcessPsbt(wallet, first, false);
      const combined = await ctx.walletRpc.combinePsbt([first, updated.psbt]);
      expect((await ctx.walletRpc.decodePsbt(combined)).tx.txid).toBe(
        (await ctx.walletRpc.decodePsbt(first)).tx.txid
      );

      // join: two transactions with distinct inputs become one.
      const joined = await ctx.walletRpc.joinPsbts([first, second]);
      expect((await ctx.walletRpc.decodePsbt(joined)).tx.vin.length).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  describe('mining and forging assignments', () => {
    it('generatetoaddress / generatetodescriptor / generateblock', async () => {
      const before = await ctx.oracle.height();
      const hashes = await ctx.miningRpc.generateToAddress(1, ctx.env.minerAddress);
      expect(hashes.length).toBe(1);
      const viaDescriptor = await ctx.miningRpc.generateToDescriptor(
        1,
        `addr(${ctx.env.minerAddress})`
      );
      expect(viaDescriptor.length).toBe(1);
      const block = await ctx.miningRpc.generateBlock(ctx.env.minerAddress, []);
      expectFields('generateblock', block, ['hash']);
      expect(await ctx.oracle.height()).toBe(before + 3);
    });

    it('getblocktemplate', async () => {
      const template = await ctx.miningRpc.getBlockTemplate({ rules: ['segwit'] });
      expectFields('getblocktemplate', template, [
        'capabilities',
        'version',
        'rules',
        'vbavailable',
        'vbrequired',
        'previousblockhash',
        'transactions',
        'coinbaseaux',
        'coinbasevalue',
        'longpollid',
        'mintime',
        'mutable',
        'sigoplimit',
        'sizelimit',
        'weightlimit',
        'curtime',
        'height',
      ]);
    });

    it('submitblock / submitheader', async () => {
      const tip = await ctx.oracle.call<string>('getbestblockhash');
      const blockHex = await ctx.oracle.call<string>('getblock', [tip, 0]);
      // Re-submitting the tip: accepted as a call, reported as a duplicate.
      expect(await ctx.miningRpc.submitBlock(blockHex)).toBe('duplicate');
      const headerHex = await ctx.oracle.call<string>('getblockheader', [tip, false]);
      await ctx.miningRpc.submitHeader(headerHex);
    });

    it('get_assignment / create_assignment / revoke_assignment', async () => {
      const plot = await ctx.walletRpc.getNewAddress(wallet, '', 'bech32');
      const forging = await ctx.oracle.externalAddress();
      await ctx.oracle.fund(plot, 0.5);

      const none = await ctx.miningRpc.getAssignmentStatus(plot);
      expectFields('get_assignment', none, ['plot_address', 'height', 'has_assignment', 'state']);
      expect(none.has_assignment).toBeFalse();
      expect(none.state).toBe('UNASSIGNED');

      const created = await ctx.miningRpc.createForgingAssignment(wallet, plot, forging);
      expectFields('create_assignment', created, [
        'txid',
        'hex',
        'plot_address',
        'forging_address',
      ]);
      await ctx.oracle.mine(1);
      const assigning = await ctx.miningRpc.getAssignmentStatus(plot);
      expectFields('get_assignment (assigning)', assigning, [
        'forging_address',
        'assignment_txid',
        'assignment_height',
        'activation_height',
      ]);
      expect(assigning.assignment_txid).toBe(created.txid);

      // Regtest activates after 4 blocks; revocation needs an active assignment.
      await ctx.oracle.mine(4);
      expect((await ctx.miningRpc.getAssignmentStatus(plot)).state).toBe('ASSIGNED');
      // Creating the assignment spent the plot address's coin; ownership has
      // to be provable again for the revocation.
      await ctx.oracle.fund(plot, 0.5);
      const revoked = await ctx.miningRpc.revokeForgingAssignment(wallet, plot);
      expectFields('revoke_assignment', revoked, ['txid', 'hex', 'plot_address']);
      await ctx.oracle.mine(1);
      const revoking = await ctx.miningRpc.getAssignmentStatus(plot);
      expectFields('get_assignment (revoking)', revoking, [
        'revocation_txid',
        'revocation_height',
        'revocation_effective_height',
      ]);
      expect(revoking.state).toBe('REVOKING');
    });
  });

  // -------------------------------------------------------------------------
  describe('still-syncing node', () => {
    it('getpeerinfo reports what the sync status needs without `startingheight`', async () => {
      const peer = new Oracle(ctx.env, true);
      const info = await peer.call<{ initialblockdownload: boolean; blocks: number }>(
        'getblockchaininfo'
      );
      expect(info.initialblockdownload).toBeTrue();
      const peers = await peer.call<Record<string, unknown>[]>('getpeerinfo');
      expect(peers.length).toBe(1);
      expect(peers[0]['synced_headers']).toBe(info.blocks);
      expect(peers[0]['synced_blocks']).toBe(info.blocks);
    });
  });
});
