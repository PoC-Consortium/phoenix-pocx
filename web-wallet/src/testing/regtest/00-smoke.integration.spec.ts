/**
 * Stack smoke test: the app's RPC client reaches the regtest node through
 * the test proxy, and the oracle agrees with it.
 */
import { setupRegtest, RegtestContext } from './harness';

describe('regtest stack', () => {
  let ctx: RegtestContext;

  beforeAll(() => {
    ctx = setupRegtest();
  });

  it('answers the app RPC client and the oracle alike', async () => {
    const info = await ctx.blockchainRpc.getBlockchainInfo();
    expect(info.chain).toBe('regtest');
    expect(info.initialblockdownload).toBeFalse();
    expect(info.blocks).toBe(await ctx.oracle.height());
    expect(info.blocks).toBeGreaterThanOrEqual(150);
  });
});
