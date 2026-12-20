/**
 * NODE — chain and sync status against Bitcoin Core, through
 * BlockchainStateService (toolbar, dashboard, sync banner).
 *
 * The second node of the stack runs on the real clock while the chain is two
 * weeks old, so it reports initial-block-download for good: the fixture for
 * "still syncing". This is the scenario Core v31 broke by dropping
 * `startingheight` from getpeerinfo.
 */
import { TestBed } from '@angular/core/testing';
import { setupRegtest, RegtestContext, Oracle } from './harness';
import { BlockchainStateService } from '../../app/bitcoin/services/blockchain-state.service';

describe('Chain and sync status (Core)', () => {
  let ctx: RegtestContext;
  let state: BlockchainStateService;

  beforeAll(() => {
    ctx = setupRegtest();
    state = TestBed.inject(BlockchainStateService);
  });

  afterAll(() => {
    // Leave the client pointing at the main node for whatever runs next.
    ctx.rpc.setEndpoint(ctx.env.rpcProxy);
    ctx.auth.setManualCredentials(ctx.env.rpcUser, ctx.env.rpcPassword);
  });

  it('NODE-01 a synced node: height, tip, capacity inputs, one peer, phase "synced"', async () => {
    await state.refresh();
    expect(state.lastError()).toBeNull();
    const height = await ctx.oracle.height();
    expect(state.chain()).toBe('regtest');
    expect(state.blockHeight()).toBe(height);
    expect(state.headers()).toBe(height);
    expect(state.bestBlockHash()).toBe(await ctx.oracle.call<string>('getbestblockhash'));
    expect(state.initialBlockDownload()).toBeFalse();
    expect(state.peerCount()).toBe(1);
    // PoCX tip data the network-capacity figure is computed from.
    expect(state.baseTarget()).toBeGreaterThan(0);
    expect(state.lastBlockTime()).toBeGreaterThan(0);
    expect(state.getNetworkCapacityBytes()).toBeGreaterThan(0);
    expect(state.syncState().phase).toBe('synced');
    expect(state.isSynced()).toBeTrue();
  });

  it('NODE-02 a new block is picked up by the next refresh', async () => {
    await state.refresh();
    const before = state.blockHeight();
    const [hash] = await ctx.oracle.mine(1);
    await state.refresh();
    expect(state.blockHeight()).toBe(before + 1);
    expect(state.bestBlockHash()).toBe(hash);
  });

  it('NODE-03 a node in initial block download gets its target from its peers (no `startingheight`)', async () => {
    const peer = new Oracle(ctx.env, true);
    const height = await ctx.oracle.height();
    // Let the syncing node catch up with what the earlier specs forged.
    for (let i = 0; i < 200 && (await peer.height()) < height; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const rawPeers = await peer.call<Record<string, unknown>[]>('getpeerinfo');
    expect(rawPeers.length).toBe(1);
    expect('startingheight' in rawPeers[0])
      .withContext('Core v31 dropped it')
      .toBeFalse();

    ctx.rpc.setEndpoint(ctx.env.peerRpcProxy);
    ctx.auth.setManualCredentials(ctx.env.peerRpcUser as string, ctx.env.peerRpcPassword as string);
    await state.refresh();
    expect(state.lastError()).toBeNull();
    expect(state.initialBlockDownload()).toBeTrue();
    expect(state.peerCount()).toBe(1);
    // The sync target is the best height known from the peer.
    expect(state.peerTargetHeight()).toBe(height);
    expect(state.blockHeight()).toBe(height);
    const sync = state.syncState();
    expect(sync.phase).not.toBe('synced');
    expect(sync.phase).not.toBe('connecting');
    expect(sync.targetHeight).toBe(height);
    expect(state.isSynced()).toBeFalse();
  });
});
