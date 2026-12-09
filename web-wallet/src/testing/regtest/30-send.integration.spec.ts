/**
 * SEND / FEE / RCV — money movement against Bitcoin Core through the
 * `WalletBackend` seam (CoreWalletBackend), exactly as the Send page, the
 * dashboard and the fee dialogs drive it. Every amount is checked against
 * the node's own view of the transaction, in satoshis.
 */
import {
  setupRegtest,
  RegtestContext,
  fundedWallet,
  trustedSats,
  expectRejection,
  toSats,
  OracleTx,
} from './harness';

describe('Sending and receiving (Core)', () => {
  let ctx: RegtestContext;

  beforeAll(() => {
    ctx = setupRegtest();
  });

  afterEach(async () => {
    // Leave an empty mempool behind for the next scenario.
    await ctx.oracle.mine(1);
  });

  function outputTo(tx: OracleTx, address: string): number | undefined {
    const out = tx.vout.find(o => o.scriptPubKey.address === address);
    return out ? toSats(out.value) : undefined;
  }

  it('RCV-01 an incoming payment is pending, then confirmed, in balance and history', async () => {
    const wallet = await fundedWallet(ctx, 'rcv', []);
    const address = await ctx.backend.currentReceiveAddress(wallet);
    // Asking again does not burn addresses: still the same unused one.
    expect(await ctx.backend.currentReceiveAddress(wallet)).toBe(address);

    const txid = await ctx.oracle.fund(address, 0.5, false);
    let balances = await ctx.backend.getBalances(wallet);
    expect(toSats(balances.untrustedPending)).toBe(toSats(0.5));
    expect(toSats(balances.trusted)).toBe(0);
    let [tx] = await ctx.backend.listTransactions(wallet, 10);
    expect(tx.txid).toBe(txid);
    expect(tx.category).toBe('receive');
    expect(tx.confirmations).toBe(0);
    expect(toSats(tx.amount)).toBe(toSats(0.5));

    await ctx.oracle.mine(1);
    balances = await ctx.backend.getBalances(wallet);
    expect(toSats(balances.trusted)).toBe(toSats(0.5));
    expect(toSats(balances.untrustedPending)).toBe(0);
    [tx] = await ctx.backend.listTransactions(wallet, 10);
    expect(tx.confirmations).toBe(1);
    expect((await ctx.backend.getWalletDetails(wallet)).txCount).toBe(1);

    // The used address is retired: a different one is offered next.
    expect(await ctx.backend.currentReceiveAddress(wallet)).not.toBe(address);

    const coins = await ctx.backend.listCoins(wallet);
    expect(coins.length).toBe(1);
    expect(coins[0]).toEqual(
      jasmine.objectContaining({ txid, address, isChange: false, spendable: true })
    );
    expect(toSats(coins[0].amount)).toBe(toSats(0.5));
  });

  it('SEND-01 prepare → commit: what the dialog shows is what the node broadcasts', async () => {
    const wallet = await fundedWallet(ctx, 'send', [1]);
    const before = await trustedSats(ctx, wallet);
    const to = await ctx.oracle.externalAddress();

    const prepared = await ctx.backend.prepareSend(wallet, to, 0.3, { feeRate: 5 });
    // Nothing is broadcast or reserved by preparing.
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
    expect(prepared.recipientAddress).toBe(to);
    expect(toSats(prepared.recipientAmount)).toBe(toSats(0.3));
    expect(prepared.inputs.length).toBe(1);
    expect(toSats(prepared.inputs[0].amount ?? 0)).toBe(toSats(1));
    expect(prepared.outputs.length).toBe(2);
    expect(toSats(prepared.change)).toBe(toSats(1) - toSats(0.3) - toSats(prepared.fee));
    expect(toSats(prepared.totalDebit)).toBe(toSats(0.3) + toSats(prepared.fee));
    expect(prepared.feeRateSatVb).toBeCloseTo(5, 0);

    const txid = await ctx.backend.commitSend(wallet, prepared);
    const sent = await ctx.oracle.tx(txid);
    expect(outputTo(sent, to)).toBe(toSats(0.3));
    expect(await ctx.oracle.mempoolFeeSats(txid)).toBe(toSats(prepared.fee));
    // Exactly the inputs and outputs that were shown.
    expect(sent.vin.map(i => `${i.txid}:${i.vout}`)).toEqual(
      prepared.inputs.map(i => `${i.txid}:${i.vout}`)
    );
    expect(sent.vout.map(o => toSats(o.value))).toEqual(
      prepared.outputs.map(o => toSats(o.amount))
    );
    // Replaceable by default, anti-fee-sniping locktime at the tip.
    expect(sent.vin[0].sequence).toBeLessThan(0xfffffffe);
    expect(sent.locktime).toBe(await ctx.oracle.height());

    await ctx.oracle.mine(1);
    expect(await trustedSats(ctx, wallet)).toBe(before - toSats(prepared.totalDebit));
    const history = await ctx.backend.listTransactions(wallet, 10);
    const entry = history.find(t => t.txid === txid && t.category === 'send');
    expect(toSats(entry?.amount ?? 0)).toBe(-toSats(0.3));
    expect(toSats(entry?.fee ?? 0)).toBe(-toSats(prepared.fee));
  });

  it('SEND-02 subtract fee: the recipient pays the fee, the change is kept', async () => {
    const wallet = await fundedWallet(ctx, 'subfee', [1]);
    const before = await trustedSats(ctx, wallet);
    const to = await ctx.oracle.externalAddress();

    const prepared = await ctx.backend.prepareSend(wallet, to, 0.3, {
      feeRate: 5,
      subtractFeeFromAmount: true,
    });
    const fee = toSats(prepared.fee);
    expect(fee).toBeGreaterThan(0);
    expect(toSats(prepared.recipientAmount)).toBe(toSats(0.3) - fee);
    expect(toSats(prepared.totalDebit)).toBe(toSats(0.3));
    expect(toSats(prepared.change)).toBe(toSats(0.7));

    const txid = await ctx.backend.commitSend(wallet, prepared);
    expect(outputTo(await ctx.oracle.tx(txid), to)).toBe(toSats(0.3) - fee);
    expect(await ctx.oracle.mempoolFeeSats(txid)).toBe(fee);
    await ctx.oracle.mine(1);
    // The wallet is debited the entered amount, not a satoshi more.
    expect(await trustedSats(ctx, wallet)).toBe(before - toSats(0.3));
  });

  it('SEND-03 send max: whole balance + subtract fee empties the wallet in one output', async () => {
    const wallet = await fundedWallet(ctx, 'max', [0.4, 0.35, 0.25]);
    const balance = (await ctx.backend.getBalances(wallet)).trusted;
    expect(toSats(balance)).toBe(toSats(1));
    const to = await ctx.oracle.externalAddress();

    // The Send page's "max": amount = available balance, subtract fee on.
    const prepared = await ctx.backend.prepareSend(wallet, to, balance, {
      feeRate: 4,
      subtractFeeFromAmount: true,
    });
    const fee = toSats(prepared.fee);
    expect(prepared.inputs.length).toBe(3);
    expect(prepared.outputs.length).toBe(1);
    expect(toSats(prepared.change)).toBe(0);
    expect(toSats(prepared.recipientAmount)).toBe(toSats(1) - fee);
    expect(toSats(prepared.totalDebit)).toBe(toSats(1));

    const txid = await ctx.backend.commitSend(wallet, prepared);
    const sent = await ctx.oracle.tx(txid);
    expect(sent.vout.length).toBe(1);
    expect(outputTo(sent, to)).toBe(toSats(1) - fee);
    await ctx.oracle.mine(1);
    const after = await ctx.backend.getBalances(wallet);
    expect(toSats(after.trusted) + toSats(after.untrustedPending) + toSats(after.immature)).toBe(0);
    expect(await ctx.backend.listCoins(wallet)).toEqual([]);
  });

  it('SEND-04 the whole balance WITHOUT subtract fee is refused, nothing is sent', async () => {
    const wallet = await fundedWallet(ctx, 'nofee', [0.5]);
    const message = await expectRejection(
      ctx.backend.prepareSend(wallet, await ctx.oracle.externalAddress(), 0.5, { feeRate: 2 })
    );
    expect(message).toContain('exceeds your balance when the');
    expect(message).toContain('transaction fee is included');
    expect(await trustedSats(ctx, wallet)).toBe(toSats(0.5));
  });

  it('SEND-05 more than the balance, an invalid address and a dust amount surface the node error', async () => {
    const wallet = await fundedWallet(ctx, 'errors', [0.5]);
    const to = await ctx.oracle.externalAddress();
    expect(await expectRejection(ctx.backend.prepareSend(wallet, to, 5, { feeRate: 2 }))).toContain(
      'Insufficient funds'
    );
    expect(
      await expectRejection(ctx.backend.prepareSend(wallet, 'rpocx1qnotanaddress', 0.1))
    ).toContain('Invalid');
    expect(
      await expectRejection(ctx.backend.prepareSend(wallet, to, 0.000001, { feeRate: 2 }))
    ).toContain('Transaction amount too small');
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
  });

  it('SEND-06 pays every address type', async () => {
    const wallet = await fundedWallet(ctx, 'types', [1]);
    for (const type of ['legacy', 'p2sh-segwit', 'bech32', 'bech32m']) {
      const to = await ctx.oracle.externalAddress(type);
      const prepared = await ctx.backend.prepareSend(wallet, to, 0.05, { feeRate: 2 });
      const txid = await ctx.backend.commitSend(wallet, prepared);
      expect(outputTo(await ctx.oracle.tx(txid), to))
        .withContext(type)
        .toBe(toSats(0.05));
      await ctx.oracle.mine(1);
    }
  });

  it('SEND-07 spends its own unconfirmed change', async () => {
    const wallet = await fundedWallet(ctx, 'chain', [1]);
    const first = await ctx.backend.commitSend(
      wallet,
      await ctx.backend.prepareSend(wallet, await ctx.oracle.externalAddress(), 0.2, { feeRate: 2 })
    );
    const prepared = await ctx.backend.prepareSend(
      wallet,
      await ctx.oracle.externalAddress(),
      0.3,
      { feeRate: 2 }
    );
    expect(prepared.inputs[0].txid).toBe(first);
    const second = await ctx.backend.commitSend(wallet, prepared);
    expect(await ctx.oracle.inMempool(first)).toBeTrue();
    expect(await ctx.oracle.inMempool(second)).toBeTrue();
  });

  it('SEND-08 a self-transfer costs only the fee', async () => {
    const wallet = await fundedWallet(ctx, 'self', [1]);
    const own = await ctx.backend.getNewAddress(wallet, 'mine', 'bech32');
    const prepared = await ctx.backend.prepareSend(wallet, own, 0.4, { feeRate: 3 });
    await ctx.backend.commitSend(wallet, prepared);
    await ctx.oracle.mine(1);
    expect(await trustedSats(ctx, wallet)).toBe(toSats(1) - toSats(prepared.fee));
  });

  for (const rate of [1, 2.5, 25, 150]) {
    it(`FEE-01 an explicit fee rate of ${rate} sat/vB is what the node sees`, async () => {
      const wallet = await fundedWallet(ctx, 'rate', [1]);
      const prepared = await ctx.backend.prepareSend(
        wallet,
        await ctx.oracle.externalAddress(),
        0.1,
        { feeRate: rate }
      );
      const txid = await ctx.backend.commitSend(wallet, prepared);
      const fee = await ctx.oracle.mempoolFeeSats(txid);
      const { vsize } = await ctx.oracle.tx(txid);
      expect(fee).toBe(toSats(prepared.fee));
      // The node sizes for worst-case signatures: never below the asked
      // rate, and at most a couple of vbytes above it.
      expect(fee / vsize).toBeGreaterThanOrEqual(rate);
      expect(fee / vsize).toBeLessThan(rate * 1.03);
      expect(prepared.feeRateSatVb).toBeCloseTo(rate, 0);
    });
  }

  it('FEE-02 the relay floor is 0.1 sat/vB: below it the node refuses the broadcast, at it it relays', async () => {
    const wallet = await fundedWallet(ctx, 'low', [1]);
    const to = await ctx.oracle.externalAddress();
    // The wallet builds it (no client-side policy check) — the node's
    // mempool is what says no, and the app surfaces that verbatim.
    const tooLow = await ctx.backend.prepareSend(wallet, to, 0.1, { feeRate: 0.05 });
    const message = await expectRejection(ctx.backend.commitSend(wallet, tooLow));
    expect(message).toContain('min relay fee not met');
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
    expect(await trustedSats(ctx, wallet)).toBe(toSats(1));

    const atFloor = await ctx.backend.prepareSend(wallet, to, 0.1, { feeRate: 0.1 });
    const txid = await ctx.backend.commitSend(wallet, atFloor);
    const fee = await ctx.oracle.mempoolFeeSats(txid);
    expect(fee).toBe(toSats(atFloor.fee));
    expect(fee / (await ctx.oracle.tx(txid)).vsize).toBeLessThan(0.2);
  });

  it('FEE-03 without an explicit rate the node estimates (fallback fee on a young chain)', async () => {
    const wallet = await fundedWallet(ctx, 'auto', [1]);
    const estimates = await ctx.backend.feeEstimates();
    expect(estimates.minSatPerVb).toBe(1);
    for (const value of [estimates.fast, estimates.normal, estimates.slow]) {
      expect(value === null || value > 0).toBeTrue();
    }
    const prepared = await ctx.backend.prepareSend(wallet, await ctx.oracle.externalAddress(), 0.1);
    const txid = await ctx.backend.commitSend(wallet, prepared);
    expect(await ctx.oracle.mempoolFeeSats(txid)).toBe(toSats(prepared.fee));
    expect(toSats(prepared.fee)).toBeGreaterThan(0);
  });

  it('FEE-04 RBF: bumping replaces the transaction and pays the new rate', async () => {
    const wallet = await fundedWallet(ctx, 'rbf', [1]);
    const to = await ctx.oracle.externalAddress();
    const original = await ctx.backend.commitSend(
      wallet,
      await ctx.backend.prepareSend(wallet, to, 0.2, { feeRate: 2 })
    );
    const originalFee = await ctx.oracle.mempoolFeeSats(original);

    const replacement = await ctx.backend.bumpFee(wallet, original, 20);
    expect(replacement).not.toBe(original);
    expect(await ctx.oracle.inMempool(original)).toBeFalse();
    expect(await ctx.oracle.inMempool(replacement)).toBeTrue();
    const fee = await ctx.oracle.mempoolFeeSats(replacement);
    const sent = await ctx.oracle.tx(replacement);
    expect(fee).toBeGreaterThan(originalFee);
    expect(fee / sent.vsize).toBeGreaterThanOrEqual(20);
    expect(fee / sent.vsize).toBeLessThan(21);
    // Same payment, only the change shrank.
    expect(outputTo(sent, to)).toBe(toSats(0.2));

    await ctx.oracle.mine(1);
    expect(await trustedSats(ctx, wallet)).toBe(toSats(1) - toSats(0.2) - fee);
    // History shows the replacement confirmed and the original conflicted.
    const history = await ctx.backend.listTransactions(wallet, 20);
    expect(history.find(t => t.txid === replacement)?.confirmations).toBe(1);
    expect(history.find(t => t.txid === original)?.confirmations).toBeLessThan(0);
  });

  it('FEE-05 "not replaceable" only sets the signal; a confirmed transaction cannot be bumped', async () => {
    const wallet = await fundedWallet(ctx, 'norbf', [1]);
    const final = await ctx.backend.commitSend(
      wallet,
      await ctx.backend.prepareSend(wallet, await ctx.oracle.externalAddress(), 0.2, {
        feeRate: 2,
        replaceable: false,
      })
    );
    // The option reaches the transaction: no BIP-125 signal, and the wallet
    // history reports it as not replaceable (the UI hides "bump" on that).
    expect((await ctx.oracle.tx(final)).vin[0].sequence).toBeGreaterThanOrEqual(0xfffffffe);
    const [entry] = (await ctx.backend.listTransactions(wallet, 10)).filter(t => t.txid === final);
    expect(entry.bip125_replaceable).toBe('no');

    await ctx.oracle.mine(1);
    const before = await trustedSats(ctx, wallet);
    await expectRejection(ctx.backend.bumpFee(wallet, final, 20));
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
    expect(await trustedSats(ctx, wallet)).toBe(before);
  });

  it('FEE-06 CPFP: a child lifts a stuck incoming payment to the package rate', async () => {
    const wallet = await fundedWallet(ctx, 'cpfp', []);
    const address = await ctx.backend.getNewAddress(wallet);
    // A low-fee payment TO the wallet, from outside: only CPFP can speed it up.
    const parent = await ctx.oracle.call<string>(
      'sendtoaddress',
      [address, 0.5, '', '', false, true, null, 'unset', false, 1],
      ctx.env.minerWallet
    );
    await ctx.oracle.settle();
    const vout = (await ctx.oracle.tx(parent)).vout.find(
      o => o.scriptPubKey.address === address
    )!.n;

    const info = await ctx.backend.getCpfpParentInfo(wallet, parent);
    expect(info.vsize).toBe((await ctx.oracle.tx(parent)).vsize);
    expect(toSats(info.fee)).toBe(await ctx.oracle.mempoolFeeSats(parent));

    const target = 30;
    const child = await ctx.backend.cpfpBumpFee(wallet, parent, vout, target);
    const childTx = await ctx.oracle.tx(child);
    expect(childTx.vin.some(i => i.txid === parent && i.vout === vout)).toBeTrue();
    const packageFee = toSats(info.fee) + (await ctx.oracle.mempoolFeeSats(child));
    const packageRate = packageFee / (info.vsize + childTx.vsize);
    expect(packageRate).toBeGreaterThanOrEqual(target);
    expect(packageRate).toBeLessThan(target * 1.05);

    await ctx.oracle.mine(1);
    // The swept value stays in the wallet, minus the child's fee.
    expect(await trustedSats(ctx, wallet)).toBe(toSats(0.5) - (packageFee - toSats(info.fee)));
  });

  it('SEND-09 an abandoned transaction releases its coins', async () => {
    const wallet = await fundedWallet(ctx, 'abandon', [1]);
    const original = await ctx.backend.commitSend(
      wallet,
      await ctx.backend.prepareSend(wallet, await ctx.oracle.externalAddress(), 0.2, { feeRate: 2 })
    );
    const replacement = await ctx.backend.bumpFee(wallet, original, 10);
    await ctx.oracle.settle();
    await ctx.walletRpc.abandonTransaction(wallet, original);
    const history = await ctx.backend.listTransactions(wallet, 20);
    expect(history.find(t => t.txid === original)?.abandoned).toBeTrue();
    expect(history.find(t => t.txid === replacement)?.abandoned).toBeFalse();
  });

  it('RCV-02 freshly forged coins are immature and not spendable', async () => {
    const wallet = await fundedWallet(ctx, 'forge', []);
    const address = await ctx.backend.getNewAddress(wallet);
    await ctx.oracle.call('generatetoaddress', [1, address]);
    const balances = await ctx.backend.getBalances(wallet);
    expect(balances.immature).toBeGreaterThan(0);
    expect(toSats(balances.trusted)).toBe(0);
    const [tx] = await ctx.backend.listTransactions(wallet, 5);
    expect(tx.category).toBe('immature');
    expect(await ctx.backend.listUnspent(wallet)).toEqual([]);
  });
});
