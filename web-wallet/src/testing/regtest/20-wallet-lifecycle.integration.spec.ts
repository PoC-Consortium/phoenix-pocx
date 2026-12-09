/**
 * WAL — wallet lifecycle against Bitcoin Core, through WalletManagerService
 * (the code behind the create / restore wizards).
 */
import { setupRegtest, RegtestContext, uniqueName, expectRejection, toSats } from './harness';
import { parseMultisigDescriptor } from '../../app/bitcoin/services/wallet/wallet-manager.service';

const MNEMONIC_A = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const MNEMONIC_B =
  'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';

describe('Wallet lifecycle (Core)', () => {
  let ctx: RegtestContext;

  beforeAll(() => {
    ctx = setupRegtest();
  });

  /** First external BIP-84 address of a wallet created from a mnemonic. */
  async function firstAddress(mnemonic: string, passphrase?: string): Promise<string> {
    const name = uniqueName('seed');
    const result = await ctx.walletManager.createWalletFromMnemonic({
      walletName: name,
      mnemonic,
      mnemonicPassphrase: passphrase,
      isTestnet: true,
      addressRange: [0, 20],
    });
    expect(result.success).withContext(JSON.stringify(result.errors)).toBeTrue();
    return ctx.backend.currentReceiveAddress(name);
  }

  it('WAL-01 creates a wallet from a mnemonic: all descriptors import, the wallet is active', async () => {
    const name = uniqueName('create');
    const result = await ctx.walletManager.createWalletFromMnemonic({
      walletName: name,
      mnemonic: MNEMONIC_A,
      isTestnet: true,
      addressRange: [0, 20],
    });
    expect(result.success).toBeTrue();
    expect(result.importResults.length).toBeGreaterThan(0);
    expect(result.importResults.every(r => r.success)).toBeTrue();
    expect(result.fingerprint).toBe(ctx.descriptors.getMasterFingerprint(MNEMONIC_A));
    expect(ctx.walletManager.activeWallet).toBe(name);

    const info = await ctx.walletRpc.getWalletInfo(name);
    expect(info.descriptors).toBeTrue();
    expect(info.private_keys_enabled).toBeTrue();
    // Every imported descriptor carries the wallet's master fingerprint.
    const listed = await ctx.walletRpc.listDescriptors(name);
    expect(listed.descriptors.length).toBe(result.importResults.length);
    for (const d of listed.descriptors) {
      expect(d.desc).toContain(`[${result.fingerprint}/`);
    }
  });

  it('WAL-02 the same mnemonic always yields the same addresses; a different one does not', async () => {
    const first = await firstAddress(MNEMONIC_A);
    expect(first).toMatch(/^rpocx1q/);
    expect(await firstAddress(MNEMONIC_A)).toBe(first);
    expect(await firstAddress(MNEMONIC_B)).not.toBe(first);
  });

  it('WAL-03 a BIP-39 passphrase (25th word) opens a different wallet, deterministically', async () => {
    const plain = await firstAddress(MNEMONIC_A);
    const withWord = await firstAddress(MNEMONIC_A, 'correct horse');
    expect(withWord).not.toBe(plain);
    expect(await firstAddress(MNEMONIC_A, 'correct horse')).toBe(withWord);
    expect(await firstAddress(MNEMONIC_A, 'Correct horse')).not.toBe(withWord);
  });

  it('WAL-04 an invalid mnemonic is refused before anything reaches the node', async () => {
    const name = uniqueName('invalid');
    const message = await expectRejection(
      ctx.walletManager.createWalletFromMnemonic({
        walletName: name,
        mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank thank',
      })
    );
    expect(message).toContain('Invalid mnemonic');
    expect(await ctx.walletRpc.listWallets()).not.toContain(name);
  });

  it('WAL-05 restoring a used seed finds its coins and reports the branch that holds them', async () => {
    const mnemonic = ctx.descriptors.generateMnemonic(128);
    const original = uniqueName('orig');
    await ctx.walletManager.createWalletFromMnemonic({
      walletName: original,
      mnemonic,
      isTestnet: true,
      addressRange: [0, 20],
    });
    const address = await ctx.backend.currentReceiveAddress(original);
    await ctx.oracle.fund(address, 1.25);
    await ctx.walletRpc.unloadWallet(original);

    const restored = uniqueName('restored');
    const result = await ctx.walletManager.createWalletFromMnemonic({
      walletName: restored,
      mnemonic,
      isTestnet: true,
      addressRange: [0, 20],
      restore: true,
      rescan: true,
    });
    expect(result.success).withContext(JSON.stringify(result.errors)).toBeTrue();
    expect(result.branchReport?.pocx).toEqual(["84'/1'"]);
    expect(result.branchReport?.legacy).toEqual([]);
    expect(result.branchReport?.fresh).toBeFalse();
    const balances = await ctx.backend.getBalances(restored);
    expect(toSats(balances.trusted)).toBe(toSats(1.25));
    const txs = await ctx.backend.listTransactions(restored, 10);
    expect(txs.length).toBe(1);
    expect(txs[0].category).toBe('receive');
  });

  it('WAL-05b restoring a seed with coins on a pre-BTCX (legacy) branch imports that branch too', async () => {
    const mnemonic = ctx.descriptors.generateMnemonic(128);
    // Coins on m/84'/0' — where wallets created before the BTCX coin type live.
    const [legacyReceive] = ctx.descriptors
      .generateDescriptors(mnemonic, { isTestnet: true, coinType: 0, addressRange: [0, 20] })
      .descriptors.filter(d => d.descriptor.startsWith('wpkh(') && !d.internal);
    const [address] = await ctx.walletRpc.deriveAddresses(legacyReceive.descriptor, [0, 0]);
    await ctx.oracle.fund(address, 0.8);

    const restored = uniqueName('legacy');
    const result = await ctx.walletManager.createWalletFromMnemonic({
      walletName: restored,
      mnemonic,
      isTestnet: true,
      restore: true,
      rescan: true,
    });
    expect(result.success).withContext(JSON.stringify(result.errors)).toBeTrue();
    expect(result.branchReport?.legacy).toEqual(["84'/0'"]);
    expect(result.branchReport?.pocx).toEqual([]);
    expect(toSats((await ctx.backend.getBalances(restored)).trusted)).toBe(toSats(0.8));
    // New receive addresses still come from the current branch, not the legacy one.
    const info = await ctx.walletRpc.getAddressInfo(
      restored,
      await ctx.backend.getNewAddress(restored, '', 'bech32')
    );
    expect(info.hdkeypath).toContain('84h/1h/');
  });

  it('WAL-05c on a test network the current branch is never part of the legacy set', () => {
    const mnemonic = ctx.descriptors.generateMnemonic(128);
    const current = ctx.descriptors.generateNewWalletDescriptors(mnemonic, { isTestnet: true });
    const legacy = ctx.descriptors.generateLegacyRestoreDescriptors(mnemonic, { isTestnet: true });
    // Current = 84'/1' + 86'/1'; legacy = coin type 0' only. An overlap would
    // re-import the wallet's own descriptors as inactive.
    expect(current.descriptors.every(d => d.descriptor.includes('h/1h/0h]'))).toBeTrue();
    expect(legacy.descriptors.every(d => d.descriptor.includes('h/0h/0h]'))).toBeTrue();
    const currentSet = new Set(current.descriptors.map(d => d.descriptor));
    expect(legacy.descriptors.some(d => currentSet.has(d.descriptor))).toBeFalse();
  });

  it('WAL-06 restoring an unused seed reports a fresh wallet', async () => {
    const result = await ctx.walletManager.createWalletFromMnemonic({
      walletName: uniqueName('fresh'),
      mnemonic: ctx.descriptors.generateMnemonic(256),
      isTestnet: true,
      addressRange: [0, 20],
      restore: true,
    });
    expect(result.success).toBeTrue();
    expect(result.branchReport?.fresh).toBeTrue();
  });

  it('WAL-07 a duplicate wallet name surfaces the node error', async () => {
    const name = uniqueName('dup');
    await ctx.walletManager.createWallet({ walletName: name, blank: false });
    const message = await expectRejection(
      ctx.walletManager.createWallet({ walletName: name, blank: false })
    );
    expect(message).toContain('already exists');
  });

  it('WAL-08 encryption: a locked wallet cannot sign, an unlocked one can', async () => {
    const name = uniqueName('enc');
    await ctx.walletManager.createWallet({ walletName: name, blank: false });
    await ctx.oracle.fund(await ctx.backend.getNewAddress(name), 1);
    await ctx.walletManager.encryptWallet(name, 'pass-one');

    const to = await ctx.oracle.externalAddress();
    // Building the unsigned transaction needs no keys; signing does.
    const prepared = await ctx.backend.prepareSend(name, to, 0.1, { feeRate: 2 });
    const locked = await expectRejection(ctx.backend.commitSend(name, prepared));
    expect(locked).toContain('Please enter the wallet passphrase');
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);

    const wrong = await expectRejection(ctx.walletManager.unlockWallet(name, 'nope', 60));
    expect(wrong).toContain('passphrase entered was incorrect');

    await ctx.walletManager.unlockWallet(name, 'pass-one', 60);
    const txid = await ctx.backend.commitSend(name, prepared);
    expect(await ctx.oracle.inMempool(txid)).toBeTrue();

    await ctx.walletManager.lockWallet(name);
    expect((await ctx.walletRpc.getWalletInfo(name)).unlocked_until).toBe(0);
    await ctx.oracle.mine(1);
  });

  it('WAL-09 watch-only: sees the coins, cannot sign for them', async () => {
    const owner = uniqueName('owner');
    await ctx.walletManager.createWallet({ walletName: owner, blank: false });
    const address = await ctx.backend.getNewAddress(owner);
    await ctx.oracle.fund(address, 0.7);

    const watcher = uniqueName('watch');
    // The owner's public receive descriptor — what a user pastes into the
    // watch-only form.
    const listed = await ctx.walletRpc.listDescriptors(owner);
    const receive = listed.descriptors.find(d => d.desc.startsWith('wpkh(') && !d.internal)!;
    await ctx.walletManager.createWatchOnlyWallet({
      walletName: watcher,
      descriptors: [receive.desc],
      rescan: { kind: 'genesis' },
    });
    expect((await ctx.backend.getWalletDetails(watcher)).watchOnly).toBeTrue();
    expect(toSats((await ctx.backend.getBalances(watcher)).trusted)).toBe(toSats(0.7));
    const coins = await ctx.backend.listCoins(watcher);
    expect(coins.map(c => c.address)).toEqual([address]);
    const [received] = await ctx.backend.listTransactions(watcher, 10);
    expect(received.category).toBe('receive');

    // Imported descriptors are watched, not active: the wallet has no change
    // branch of its own, so an ordinary send is refused by the node…
    const to = await ctx.oracle.externalAddress();
    const noChange = await expectRejection(
      ctx.backend.prepareSend(watcher, to, 0.1, { feeRate: 2 })
    );
    expect(noChange).toContain('needs a change address');
    // …and a transaction that needs no change can be built but not signed.
    const sweep = await ctx.backend.prepareSend(watcher, to, 0.7, {
      feeRate: 2,
      subtractFeeFromAmount: true,
    });
    expect(sweep.outputs.length).toBe(1);
    const unsigned = await expectRejection(ctx.backend.commitSend(watcher, sweep));
    expect(unsigned).toContain('could not fully sign');
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
  });

  it('WAL-10 multisig 2-of-2: both wallets derive the same addresses and co-sign a spend', async () => {
    const seedA = ctx.descriptors.generateMnemonic(128);
    const seedB = ctx.descriptors.generateMnemonic(128);
    const keyA = ctx.descriptors.deriveMultisigKey(seedA, { isTestnet: true });
    const keyB = ctx.descriptors.deriveMultisigKey(seedB, { isTestnet: true });
    const setA = ctx.descriptors.generateMultisigDescriptors({
      mnemonic: seedA,
      isTestnet: true,
      threshold: 2,
      cosignerKeys: [ctx.descriptors.parseCosignerKey(keyB.keyExpression, true).keyExpression],
      addressRange: [0, 20],
    });
    const setB = ctx.descriptors.generateMultisigDescriptors({
      mnemonic: seedB,
      isTestnet: true,
      threshold: 2,
      cosignerKeys: [ctx.descriptors.parseCosignerKey(keyA.keyExpression, true).keyExpression],
      addressRange: [0, 20],
    });
    expect(parseMultisigDescriptor(setA.publicReceiveDescriptor)).toEqual({
      requiredSigs: 2,
      totalKeys: 2,
    });

    const walletA = uniqueName('msig-a');
    const walletB = uniqueName('msig-b');
    await ctx.walletManager.createMultisigWallet({
      walletName: walletA,
      importEntries: setA.importEntries,
    });
    await ctx.walletManager.createMultisigWallet({
      walletName: walletB,
      importEntries: setB.importEntries,
    });

    const address = await ctx.backend.getNewAddress(walletA);
    expect(address).toBe(await ctx.backend.getNewAddress(walletB));
    await ctx.oracle.fund(address, 1);
    expect(toSats((await ctx.backend.getBalances(walletB)).trusted)).toBe(toSats(1));

    const to = await ctx.oracle.externalAddress();
    const prepared = await ctx.backend.prepareSend(walletA, to, 0.4, { feeRate: 3 });
    // One signature is not enough…
    const alone = await expectRejection(ctx.backend.commitSend(walletA, prepared));
    expect(alone).toContain('could not fully sign');
    // …the co-signer completes it.
    const half = await ctx.walletRpc.walletProcessPsbt(walletA, prepared.psbt);
    expect(half.complete).toBeFalse();
    const txid = await ctx.backend.commitSend(walletB, { ...prepared, psbt: half.psbt });
    const sent = await ctx.oracle.tx(txid);
    expect(sent.vout.some(o => o.scriptPubKey.address === to && toSats(o.value) === toSats(0.4)))
      .withContext('recipient output')
      .toBeTrue();
    await ctx.oracle.mine(1);
  });
});
