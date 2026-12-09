/**
 * PSBT — the PSBT workbench against Bitcoin Core: PsbtService digests what
 * the node decodes/analyzes into the view the page renders, and the wallet
 * RPCs move a PSBT through create → sign → combine → finalize → broadcast.
 */
import { TestBed } from '@angular/core/testing';
import {
  setupRegtest,
  RegtestContext,
  fundedWallet,
  trustedSats,
  expectRejection,
  toSats,
} from './harness';
import { PsbtService } from '../../app/features/psbt/services/psbt.service';

describe('PSBT (Core)', () => {
  let ctx: RegtestContext;
  let psbtService: PsbtService;

  beforeAll(() => {
    ctx = setupRegtest();
    psbtService = TestBed.inject(PsbtService);
  });

  afterEach(async () => {
    await ctx.oracle.mine(1);
  });

  /** The PSBT page works on the active wallet. */
  async function activate(wallet: string): Promise<void> {
    await ctx.walletManager.refreshLoadedWallets();
    ctx.walletManager.setActiveWallet(wallet);
  }

  it('PSBT-01 an unsigned PSBT is digested: inputs, recipient, change, fee and rate', async () => {
    const wallet = await fundedWallet(ctx, 'psbt', [1]);
    await activate(wallet);
    const to = await ctx.oracle.externalAddress();
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 8,
    });

    const doc = await psbtService.buildDocument(funded.psbt);
    expect(doc.status).toBe('unsigned');
    expect(doc.nextRole).toBe('signer');
    expect(doc.inputs.length).toBe(1);
    expect(doc.inputs[0].hasUtxo).toBeTrue();
    expect(toSats(doc.inputs[0].amount ?? 0)).toBe(toSats(1));
    expect(doc.satisfiedInputs).toBe(0);

    const external = doc.outputs.filter(o => o.kind === 'external');
    const change = doc.outputs.filter(o => o.kind === 'change');
    expect(external.map(o => o.address)).toEqual([to]);
    expect(change.length).toBe(1);
    expect(toSats(doc.sendingTotal)).toBe(toSats(0.25));
    expect(toSats(doc.fee ?? 0)).toBe(toSats(funded.fee));
    expect(toSats(doc.changeTotal)).toBe(toSats(1) - toSats(0.25) - toSats(funded.fee));
    expect(doc.feeRate).toBeCloseTo(8, 0);
    expect(psbtService.checkFee(doc)).toBeNull();
  });

  it('PSBT-02 sign → finalize → broadcast pays exactly what the document showed', async () => {
    const wallet = await fundedWallet(ctx, 'psbt', [1]);
    await activate(wallet);
    const to = await ctx.oracle.externalAddress();
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 8,
    });
    const before = await psbtService.buildDocument(funded.psbt);

    const signed = await ctx.walletRpc.walletProcessPsbt(
      wallet,
      funded.psbt,
      true,
      'ALL',
      true,
      false
    );
    const ready = await psbtService.buildDocument(signed.psbt);
    expect(ready.status).toBe('ready');
    expect(ready.satisfiedInputs).toBe(1);
    expect(ready.unsignedTxid).toBe(before.unsignedTxid);

    const finalized = await ctx.walletRpc.finalizePsbt(signed.psbt, false);
    const final = await psbtService.buildDocument(finalized.psbt as string);
    expect(final.status).toBe('finalized');

    const extracted = await ctx.walletRpc.finalizePsbt(finalized.psbt as string, true);
    const accept = await ctx.blockchainRpc.testMempoolAccept([extracted.hex as string]);
    expect(accept[0].allowed).toBeTrue();
    const txid = await ctx.blockchainRpc.sendRawTransaction(extracted.hex as string);
    expect(txid).toBe(before.unsignedTxid);
    expect(await ctx.oracle.mempoolFeeSats(txid)).toBe(toSats(before.fee ?? 0));
    await ctx.oracle.mine(1);
    expect(await trustedSats(ctx, wallet)).toBe(toSats(1) - toSats(0.25) - toSats(before.fee ?? 0));
  });

  it('PSBT-03 a foreign PSBT: the wallet signs nothing and its outputs read as external', async () => {
    const mine = await fundedWallet(ctx, 'mine', [1]);
    const theirs = await fundedWallet(ctx, 'theirs', [1]);
    const to = await ctx.oracle.externalAddress();
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(theirs, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 3,
    });
    await activate(mine);
    const processed = await ctx.walletRpc.walletProcessPsbt(mine, funded.psbt);
    expect(processed.complete).toBeFalse();
    const doc = await psbtService.buildDocument(processed.psbt);
    expect(doc.status).toBe('unsigned');
    expect(doc.outputs.every(o => o.kind === 'external')).toBeTrue();
    expect(toSats(doc.changeTotal)).toBe(0);
  });

  it('PSBT-04 an OP_RETURN output is shown as data', async () => {
    const wallet = await fundedWallet(ctx, 'data', [1]);
    await activate(wallet);
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ data: 'c0ffee' }], 0, {
      add_inputs: true,
      fee_rate: 3,
    });
    const doc = await psbtService.buildDocument(funded.psbt);
    const data = doc.outputs.filter(o => o.kind === 'data');
    expect(data.length).toBe(1);
    expect(data[0].dataHex).toBe('c0ffee');
    expect(data[0].amount).toBe(0);

    // A payload long enough to need OP_PUSHDATA1 (76…80 bytes).
    const long = 'ab'.repeat(80);
    const big = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ data: long }], 0, {
      add_inputs: true,
      fee_rate: 3,
    });
    const bigDoc = await psbtService.buildDocument(big.psbt);
    expect(bigDoc.outputs.find(o => o.kind === 'data')?.dataHex).toBe(long);
  });

  it('PSBT-05 two parties fund one transaction: join, each signs, combine, broadcast', async () => {
    const alice = await fundedWallet(ctx, 'alice', [1]);
    const bob = await fundedWallet(ctx, 'bob', [1]);
    const to = await ctx.oracle.externalAddress();
    const [coinA] = await ctx.walletRpc.listUnspent(alice);
    const [coinB] = await ctx.walletRpc.listUnspent(bob);

    const partA = await ctx.walletRpc.createPsbt(
      [{ txid: coinA.txid, vout: coinA.vout }],
      [{ [to]: 0.999 }]
    );
    const partB = await ctx.walletRpc.createPsbt(
      [{ txid: coinB.txid, vout: coinB.vout }],
      [{ [await ctx.walletRpc.getNewAddress(bob)]: 0.999 }]
    );
    const joined = await ctx.walletRpc.joinPsbts([partA, partB]);

    const byAlice = await ctx.walletRpc.walletProcessPsbt(alice, joined);
    const byBob = await ctx.walletRpc.walletProcessPsbt(bob, joined);
    expect(byAlice.complete).toBeFalse();
    expect(byBob.complete).toBeFalse();

    await activate(alice);
    const half = await psbtService.buildDocument(byAlice.psbt);
    expect(half.status).toBe('partial');
    expect(half.satisfiedInputs).toBe(1);
    expect(half.inputs.length).toBe(2);

    const combined = await ctx.walletRpc.combinePsbt([byAlice.psbt, byBob.psbt]);
    // Each wallet finalized its own input while signing, so the combined
    // PSBT has nothing left to sign.
    const full = await psbtService.buildDocument(combined);
    expect(full.status).toBe('finalized');
    expect(full.satisfiedInputs).toBe(2);
    expect(toSats(full.fee ?? 0)).toBe(toSats(0.002));

    const finalized = await ctx.walletRpc.finalizePsbt(combined);
    expect(finalized.complete).toBeTrue();
    const txid = await ctx.blockchainRpc.sendRawTransaction(finalized.hex as string);
    expect(await ctx.oracle.mempoolFeeSats(txid)).toBe(toSats(0.002));
  });

  it('PSBT-06 a PSBT whose coin was spent meanwhile is refused at broadcast', async () => {
    const wallet = await fundedWallet(ctx, 'stale', [1]);
    await activate(wallet);
    const to = await ctx.oracle.externalAddress();
    const funded = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 3,
    });
    const signed = await ctx.walletRpc.walletProcessPsbt(wallet, funded.psbt);
    const finalized = await ctx.walletRpc.finalizePsbt(signed.psbt);
    // The same coin leaves in another transaction first, and confirms.
    await ctx.backend.commitSend(
      wallet,
      await ctx.backend.prepareSend(wallet, to, 0.5, { feeRate: 30 })
    );
    await ctx.oracle.mine(1);

    const accept = await ctx.blockchainRpc.testMempoolAccept([finalized.hex as string]);
    expect(accept[0].allowed).toBeFalse();
    expect(accept[0]['reject-reason']).toBeTruthy();
    await expectRejection(ctx.blockchainRpc.sendRawTransaction(finalized.hex as string));
  });

  it('PSBT-08 compose options: RBF off, locktime 0 and a custom change address', async () => {
    // The same three assertions run against the client-side composer in
    // `regtest_mirror_psbt_parity` — both must build the same transaction.
    const wallet = await fundedWallet(ctx, 'psbt', [1]);
    await activate(wallet);
    const to = await ctx.oracle.externalAddress();
    const changeTo = await ctx.oracle.externalAddress();

    const plain = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 2,
      replaceable: true,
    });
    const plainTx = (await ctx.walletRpc.decodePsbt(plain.psbt)).tx;
    expect(plainTx.vin.every(i => i.sequence === 0xfffffffd)).toBeTrue();
    expect(plainTx.locktime).withContext('locktime off is locktime 0').toBe(0);

    const custom = await ctx.walletRpc.walletCreateFundedPsbt(wallet, [], [{ [to]: 0.25 }], 0, {
      add_inputs: true,
      fee_rate: 2,
      replaceable: false,
      changeAddress: changeTo,
    });
    const customTx = (await ctx.walletRpc.decodePsbt(custom.psbt)).tx;
    expect(customTx.vin.every(i => i.sequence === 0xfffffffe)).toBeTrue();
    expect(customTx.locktime).toBe(0);

    const doc = await psbtService.buildDocument(custom.psbt);
    expect(doc.outputs.filter(o => o.kind === 'change').length)
      .withContext('change leaves the wallet')
      .toBe(0);
    const change = doc.outputs.find(o => o.address === changeTo);
    expect(toSats(change?.amount ?? 0)).toBe(toSats(1) - toSats(0.25) - toSats(custom.fee));
  });

  it('PSBT-07 garbage is rejected by the node, not digested', async () => {
    const message = await expectRejection(psbtService.buildDocument('bm90IGEgcHNidA=='));
    expect(message).toContain('TX decode failed');
  });
});
