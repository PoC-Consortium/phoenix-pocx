/**
 * ASG — forging assignments against Bitcoin Core (create_assignment /
 * revoke_assignment / get_assignment), through MiningRpcService as the
 * assignment page drives it. Regtest delays: an assignment activates 4
 * blocks after it confirms, a revocation takes effect after 8.
 *
 * Needs a node with v31.3.1-pocx behaviour: `get_assignment` reports a
 * `pending` mempool operation, and a rejected assignment/revocation is
 * abandoned by the node itself.
 */
import { setupRegtest, RegtestContext, fundedWallet, expectRejection, toSats } from './harness';
import { applyPendingAssignment } from '../../app/bitcoin/services/rpc/mining-rpc.service';

const ACTIVATION_DELAY = 4;
const REVOCATION_DELAY = 8;

describe('Forging assignments (Core)', () => {
  let ctx: RegtestContext;

  beforeAll(() => {
    ctx = setupRegtest();
  });

  afterEach(async () => {
    await ctx.oracle.mine(1);
  });

  /** A wallet with a funded plot address and spare coins for fees. */
  async function plotWallet(): Promise<{ wallet: string; plot: string }> {
    const wallet = await fundedWallet(ctx, 'plot', [1]);
    const plot = await ctx.walletRpc.getNewAddress(wallet, 'plot', 'bech32');
    await ctx.oracle.fund(plot, 0.2);
    return { wallet, plot };
  }

  it('ASG-01 the full life cycle: unassigned → assigning → assigned → revoking → revoked', async () => {
    const { wallet, plot } = await plotWallet();
    const forging = await ctx.oracle.externalAddress();

    let status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('UNASSIGNED');
    expect(status.has_assignment).toBeFalse();
    expect(status.pending).toBeUndefined();

    // --- create -----------------------------------------------------------
    const created = await ctx.miningRpc.createForgingAssignment(wallet, plot, forging);
    expect(created.plot_address).toBe(plot);
    expect(created.forging_address).toBe(forging);
    expect(await ctx.oracle.inMempool(created.txid)).toBeTrue();
    // Unconfirmed: the chain state has not changed yet, but the node reports
    // the mempool operation, and the app shows it as the transition.
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('UNASSIGNED');
    expect(status.pending).toEqual({
      type: 'assignment',
      txid: created.txid,
      forging_address: forging,
    });
    let shown = applyPendingAssignment(status);
    expect(shown.state).toBe('ASSIGNING');
    expect(shown.forging_address).toBe(forging);
    expect(shown.assignment_txid).toBe(created.txid);
    expect(shown.activation_height).toBeUndefined();
    // A query for an explicit height is the confirmed view only.
    expect(
      (await ctx.miningRpc.getAssignmentStatus(plot, await ctx.oracle.height())).pending
    ).toBeUndefined();

    // The transaction proves ownership by spending a plot-address coin and
    // carries one zero-value OP_RETURN.
    const tx = await ctx.oracle.tx(created.txid);
    const spent = await Promise.all(
      tx.vin.map(async i => (await ctx.oracle.tx(i.txid)).vout[i.vout])
    );
    expect(spent.some(o => o.scriptPubKey.address === plot))
      .withContext('plot coin spent')
      .toBeTrue();
    const data = tx.vout.filter(o => o.scriptPubKey.type === 'nulldata');
    expect(data.length).toBe(1);
    expect(data[0].value).toBe(0);

    await ctx.oracle.mine(1);
    const assignedAt = await ctx.oracle.height();
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('ASSIGNING');
    expect(status.pending).withContext('confirmed: no longer pending').toBeUndefined();
    expect(status.has_assignment).toBeTrue();
    expect(status.forging_address).toBe(forging);
    expect(status.assignment_txid).toBe(created.txid);
    expect(status.assignment_height).toBe(assignedAt);
    expect(status.activation_height).toBe(assignedAt + ACTIVATION_DELAY);

    // One block short of activation it is still pending…
    await ctx.oracle.mine(ACTIVATION_DELAY - 1);
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).state).toBe('ASSIGNING');
    // …and active exactly at the activation height.
    await ctx.oracle.mine(1);
    expect(await ctx.oracle.height()).toBe(assignedAt + ACTIVATION_DELAY);
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).state).toBe('ASSIGNED');

    // --- revoke -----------------------------------------------------------
    await ctx.oracle.fund(plot, 0.2);
    const revoked = await ctx.miningRpc.revokeForgingAssignment(wallet, plot);
    expect(revoked.plot_address).toBe(plot);
    // Unconfirmed: still ASSIGNED on chain, the revocation is pending.
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('ASSIGNED');
    expect(status.pending).toEqual({ type: 'revocation', txid: revoked.txid });
    shown = applyPendingAssignment(status);
    expect(shown.state).toBe('REVOKING');
    expect(shown.revocation_txid).toBe(revoked.txid);
    expect(shown.forging_address).toBe(forging);
    expect(shown.revocation_effective_height).toBeUndefined();

    await ctx.oracle.mine(1);
    const revokedAt = await ctx.oracle.height();
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('REVOKING');
    expect(status.pending).withContext('confirmed: no longer pending').toBeUndefined();
    expect(status.revocation_txid).toBe(revoked.txid);
    expect(status.revocation_height).toBe(revokedAt);
    expect(status.revocation_effective_height).toBe(revokedAt + REVOCATION_DELAY);
    // Still forging for the pool until the revocation takes effect.
    expect(status.forging_address).toBe(forging);

    await ctx.oracle.mine(REVOCATION_DELAY - 1);
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).state).toBe('REVOKING');
    await ctx.oracle.mine(1);
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('REVOKED');

    // A revoked plot can be assigned again.
    await ctx.oracle.fund(plot, 0.2);
    const again = await ctx.miningRpc.createForgingAssignment(
      wallet,
      plot,
      await ctx.oracle.externalAddress()
    );
    await ctx.oracle.mine(1);
    status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.state).toBe('ASSIGNING');
    expect(status.assignment_txid).toBe(again.txid);
  });

  it('ASG-02 the state at a past height is reported for that height', async () => {
    const { wallet, plot } = await plotWallet();
    const before = await ctx.oracle.height();
    await ctx.miningRpc.createForgingAssignment(wallet, plot, await ctx.oracle.externalAddress());
    await ctx.oracle.mine(ACTIVATION_DELAY + 1);
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).state).toBe('ASSIGNED');
    expect((await ctx.miningRpc.getAssignmentStatus(plot, before + 1)).state).toBe('ASSIGNING');
    expect((await ctx.miningRpc.getAssignmentStatus(plot, before)).state).toBe('UNASSIGNED');
  });

  it('ASG-03 the fee rate asked for is the fee rate paid', async () => {
    const { wallet, plot } = await plotWallet();
    const created = await ctx.miningRpc.createForgingAssignment(
      wallet,
      plot,
      await ctx.oracle.externalAddress(),
      25
    );
    const fee = await ctx.oracle.mempoolFeeSats(created.txid);
    const rate = fee / (await ctx.oracle.tx(created.txid)).vsize;
    expect(rate).toBeGreaterThanOrEqual(25);
    expect(rate).toBeLessThan(26.5);
    // The node marks assignment transactions replaceable by default.
    expect((await ctx.oracle.tx(created.txid)).vin[0].sequence).toBeLessThan(0xfffffffe);
  });

  it('ASG-04 the plot coin is not burnt: the wallet only pays the fee', async () => {
    const { wallet, plot } = await plotWallet();
    const before = toSats((await ctx.backend.getBalances(wallet)).trusted);
    const created = await ctx.miningRpc.createForgingAssignment(
      wallet,
      plot,
      await ctx.oracle.externalAddress(),
      5
    );
    const fee = await ctx.oracle.mempoolFeeSats(created.txid);
    await ctx.oracle.mine(1);
    expect(toSats((await ctx.backend.getBalances(wallet)).trusted)).toBe(before - fee);
  });

  it('ASG-05 refusals: no coin at the plot address, a plot the wallet does not own, a bad address', async () => {
    const wallet = await fundedWallet(ctx, 'refuse', [1]);
    const forging = await ctx.oracle.externalAddress();

    const emptyPlot = await ctx.walletRpc.getNewAddress(wallet, '', 'bech32');
    expect(
      await expectRejection(ctx.miningRpc.createForgingAssignment(wallet, emptyPlot, forging))
    ).toContain('Cannot prove ownership');

    const foreign = await ctx.oracle.externalAddress();
    await ctx.oracle.fund(foreign, 0.1);
    expect(
      await expectRejection(ctx.miningRpc.createForgingAssignment(wallet, foreign, forging))
    ).toContain('Cannot prove ownership');

    expect(await expectRejection(ctx.miningRpc.getAssignmentStatus('not-an-address'))).toContain(
      'Invalid plot address'
    );
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);
  });

  it('ASG-06 revoking without an active assignment is refused and abandoned by the node; the plot coin stays usable', async () => {
    const { wallet, plot } = await plotWallet();
    const message = await expectRejection(ctx.miningRpc.revokeForgingAssignment(wallet, plot));
    expect(message).toContain('cannot-revoke-inactive');
    expect(await ctx.oracle.call<string[]>('getrawmempool')).toEqual([]);

    // NODE BEHAVIOUR (v31.3.1-pocx): the node abandons the refused
    // transaction itself. It stays in the wallet history, marked abandoned…
    const refused =
      /Transaction ([0-9a-f]{64}) was not accepted by the local mempool and has been abandoned/.exec(
        message
      )?.[1];
    expect(refused).withContext(message).toBeTruthy();
    const recorded = await ctx.walletRpc.getTransaction(wallet, refused as string);
    const details = recorded.details as { category: string; abandoned?: boolean }[];
    expect(details.length).toBeGreaterThan(0);
    expect(details.every(d => d.category !== 'send' || d.abandoned === true))
      .withContext(JSON.stringify(details))
      .toBeTrue();
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).pending).toBeUndefined();

    // …so the plot coin is free again and the next assignment goes through
    // without the app having to abandon anything.
    const forging = await ctx.oracle.externalAddress();
    const created = await ctx.miningRpc.createForgingAssignment(wallet, plot, forging);
    expect(await ctx.oracle.inMempool(created.txid)).toBeTrue();
    expect((await ctx.miningRpc.getAssignmentStatus(plot)).pending).toEqual({
      type: 'assignment',
      txid: created.txid,
      forging_address: forging,
    });
  });

  it('ASG-07 a second assignment while the first is pending is refused and changes nothing', async () => {
    const { wallet, plot } = await plotWallet();
    const first = await ctx.oracle.externalAddress();
    const created = await ctx.miningRpc.createForgingAssignment(wallet, plot, first);
    await ctx.oracle.mine(1);
    await ctx.oracle.fund(plot, 0.2);
    const message = await expectRejection(
      ctx.miningRpc.createForgingAssignment(wallet, plot, await ctx.oracle.externalAddress())
    );
    expect(message).toContain('plot-not-available-for-assignment');
    expect(message).toContain('has been abandoned');
    const status = await ctx.miningRpc.getAssignmentStatus(plot);
    expect(status.assignment_txid).toBe(created.txid);
    expect(status.forging_address).toBe(first);
    expect(status.state).toBe('ASSIGNING');
    expect(status.pending).withContext('the refused attempt is not pending').toBeUndefined();
  });
});
