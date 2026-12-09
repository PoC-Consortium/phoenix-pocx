/**
 * Regtest integration harness.
 *
 * Wires the app's REAL RPC stack (RpcClientService → the three RPC services
 * → CoreWalletBackend / WalletManagerService) to a live regtest node started
 * by `regtest/regtest.py`, and provides an independent {@link Oracle} that
 * talks to the node directly.
 *
 * Rule of the suite: the node is the oracle. A spec drives the app code,
 * then asks the node what actually happened.
 */
import { WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NodeService } from '../../app/node/services/node.service';
import { provideHttpClient } from '@angular/common/http';
import { provideStore } from '@ngrx/store';

import { reducers, metaReducers } from '../../app/store';
import { CookieAuthService } from '../../app/core/auth/cookie-auth.service';
import { RpcClientService } from '../../app/bitcoin/services/rpc/rpc-client.service';
import { BlockchainRpcService } from '../../app/bitcoin/services/rpc/blockchain-rpc.service';
import { WalletRpcService } from '../../app/bitcoin/services/rpc/wallet-rpc.service';
import { MiningRpcService } from '../../app/bitcoin/services/rpc/mining-rpc.service';
import { CoreWalletBackend } from '../../app/core/backend/core-wallet-backend';
import { DescriptorService } from '../../app/bitcoin/services/wallet/descriptor.service';
import { WalletManagerService } from '../../app/bitcoin/services/wallet/wallet-manager.service';

export interface RegtestEnv {
  rpcProxy: string;
  rpcUser: string;
  rpcPassword: string;
  minerWallet: string;
  minerAddress: string;
  dataDir: string;
  peerRpcProxy: string;
  peerRpcUser?: string;
  peerRpcPassword?: string;
}

export function regtestEnv(): RegtestEnv {
  const karma = (window as unknown as { __karma__?: { config?: { regtest?: RegtestEnv } } })
    .__karma__;
  const env = karma?.config?.regtest;
  if (!env?.rpcUser) {
    throw new Error('No regtest stack configured — run through `npm run test:integration`.');
  }
  return env;
}

export const SATS = 100_000_000;
export const toSats = (btcx: number): number => Math.round(btcx * SATS);

// ---------------------------------------------------------------------------
// RPC recorder — which methods the APP CODE sent to the node, and how they
// came back. Feeds the coverage gate in `zz-rpc-coverage.integration.spec.ts`.
// ---------------------------------------------------------------------------

export interface RpcRecord {
  ok: number;
  errors: string[];
}

export const rpcRecords = new Map<string, RpcRecord>();

function record(method: string, error?: unknown): void {
  const entry = rpcRecords.get(method) ?? { ok: 0, errors: [] };
  if (error === undefined) {
    entry.ok++;
  } else {
    entry.errors.push(error instanceof Error ? error.message : String(error));
  }
  rpcRecords.set(method, entry);
}

// ---------------------------------------------------------------------------
// Oracle — direct, app-independent access to the node
// ---------------------------------------------------------------------------

export interface OracleTxOut {
  value: number;
  n: number;
  scriptPubKey: { address?: string; hex: string; type: string; asm: string };
}

export interface OracleTx {
  txid: string;
  vsize: number;
  confirmations?: number;
  locktime: number;
  vin: { txid: string; vout: number; sequence: number }[];
  vout: OracleTxOut[];
}

export class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(`RPC error ${code}: ${message}`);
  }
}

export class Oracle {
  private id = 0;
  private readonly base: string;
  private readonly auth: string;

  /** `peer: true` talks to the second, still-syncing node instead. */
  constructor(
    private readonly env: RegtestEnv,
    peer = false
  ) {
    this.base = peer ? env.peerRpcProxy : env.rpcProxy;
    this.auth =
      'Basic ' +
      btoa(
        peer ? `${env.peerRpcUser}:${env.peerRpcPassword}` : `${env.rpcUser}:${env.rpcPassword}`
      );
  }

  async call<T = unknown>(method: string, params: unknown[] = [], wallet?: string): Promise<T> {
    const url = this.base + (wallet ? `/wallet/${encodeURIComponent(wallet)}` : '');
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.auth },
      body: JSON.stringify({ jsonrpc: '1.0', id: `oracle-${++this.id}`, method, params }),
    });
    const payload = (await response.json()) as {
      result: T;
      error: { code: number; message: string } | null;
    };
    if (payload.error) {
      throw new RpcFailure(payload.error.code, payload.error.message);
    }
    return payload.result;
  }

  /** Forge `blocks` blocks to the miner wallet. */
  async mine(blocks = 1): Promise<string[]> {
    return this.call<string[]>('generatetoaddress', [blocks, this.env.minerAddress]);
  }

  /** Pay `address` from the miner wallet; confirmed unless `confirm` is false. */
  async fund(address: string, amount: number, confirm = true): Promise<string> {
    const txid = await this.call<string>('sendtoaddress', [address, amount], this.env.minerWallet);
    if (confirm) await this.mine(1);
    else await this.settle();
    return txid;
  }

  /**
   * Wait until every wallet has processed the node's pending notifications.
   * Wallets learn about mempool changes made by OTHER wallets asynchronously;
   * the app polls, a test has to wait.
   */
  async settle(): Promise<void> {
    await this.call('syncwithvalidationinterfacequeue');
  }

  async height(): Promise<number> {
    return this.call<number>('getblockcount');
  }

  /** The transaction as the node sees it (mempool or chain; needs -txindex). */
  async tx(txid: string): Promise<OracleTx> {
    return this.call<OracleTx>('getrawtransaction', [txid, true]);
  }

  async inMempool(txid: string): Promise<boolean> {
    const pool = await this.call<string[]>('getrawmempool');
    return pool.includes(txid);
  }

  /** Fee in satoshis of a mempool transaction, from the node's mempool entry. */
  async mempoolFeeSats(txid: string): Promise<number> {
    const entry = await this.call<{ fees: { base: number } }>('getmempoolentry', [txid]);
    return toSats(entry.fees.base);
  }

  /** Fee in satoshis computed from the node's view of inputs and outputs. */
  async feeSats(txid: string): Promise<number> {
    const tx = await this.tx(txid);
    let inputs = 0;
    for (const vin of tx.vin) {
      const prev = await this.tx(vin.txid);
      inputs += toSats(prev.vout[vin.vout].value);
    }
    const outputs = tx.vout.reduce((sum, o) => sum + toSats(o.value), 0);
    return inputs - outputs;
  }

  /** A fresh address of the miner wallet (a recipient outside the wallet under test). */
  async externalAddress(type = 'bech32'): Promise<string> {
    return this.call<string>('getnewaddress', ['', type], this.env.minerWallet);
  }
}

// ---------------------------------------------------------------------------
// TestBed wiring
// ---------------------------------------------------------------------------

export interface RegtestContext {
  env: RegtestEnv;
  oracle: Oracle;
  rpc: RpcClientService;
  blockchainRpc: BlockchainRpcService;
  walletRpc: WalletRpcService;
  miningRpc: MiningRpcService;
  backend: CoreWalletBackend;
  descriptors: DescriptorService;
  walletManager: WalletManagerService;
  auth: CookieAuthService;
}

/**
 * Configure TestBed with the real services pointed at the regtest node.
 *
 * Angular resets the testing module after every spec, so `TestBed.inject`
 * only works here and in the `beforeAll` that calls this — take every
 * service a spec file needs right after this call and keep the reference.
 * Call from `beforeAll`; pair with `TestBed.resetTestingModule()` if a spec
 * file needs a fresh module.
 */
export function setupRegtest(): RegtestContext {
  const env = regtestEnv();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [provideHttpClient(), provideStore(reducers, { metaReducers })],
    // The context is built once per spec file (`beforeAll`) and must outlive
    // Angular's per-spec module reset, which would otherwise tear down the
    // HttpClient behind every service.
    teardown: { destroyAfterEach: false },
  });

  // What the app knows from its node configuration (loaded over Tauri IPC,
  // which does not exist here): the network is regtest.
  const node = TestBed.inject(NodeService) as unknown as {
    _config: WritableSignal<{ network: string }>;
  };
  node._config.update(config => ({ ...config, network: 'regtest' }));

  const rpc = TestBed.inject(RpcClientService);
  rpc.setEndpoint(env.rpcProxy);
  const auth = TestBed.inject(CookieAuthService);
  auth.setManualCredentials(env.rpcUser, env.rpcPassword);

  // Record every method the app code sends, with its outcome.
  const original = rpc.call.bind(rpc);
  rpc.call = (async (method: string, ...rest: unknown[]) => {
    try {
      const result = await (original as (...a: unknown[]) => Promise<unknown>)(method, ...rest);
      record(method);
      return result;
    } catch (error) {
      record(method, error);
      throw error;
    }
  }) as typeof rpc.call;

  const blockchainRpc = TestBed.inject(BlockchainRpcService);
  const walletRpc = TestBed.inject(WalletRpcService);
  return {
    env,
    oracle: new Oracle(env),
    rpc,
    blockchainRpc,
    walletRpc,
    miningRpc: TestBed.inject(MiningRpcService),
    backend: new CoreWalletBackend(walletRpc, blockchainRpc),
    descriptors: TestBed.inject(DescriptorService),
    walletManager: TestBed.inject(WalletManagerService),
    auth,
  };
}

let nameCounter = 0;

/** A wallet name unique within this test run. */
export function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${++nameCounter}`;
}

/** Poll until `probe` returns a truthy value; fails the spec on timeout. */
export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 30_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

/** Assert that a promise rejects and return the error message. */
export async function expectRejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  fail('Expected the call to be rejected, but it succeeded');
  return '';
}

/** Assert that an object carries every field the app reads from it. */
export function expectFields(what: string, value: unknown, fields: string[]): void {
  expect(value).withContext(`${what}: result`).toBeTruthy();
  const obj = (value ?? {}) as Record<string, unknown>;
  for (const field of fields) {
    expect(obj[field])
      .withContext(`${what}: field "${field}" (the app reads it)`)
      .not.toBeUndefined();
  }
}

/** A fresh descriptor wallet holding one confirmed coin per entry of `coins` (BTCX). */
export async function fundedWallet(
  ctx: RegtestContext,
  prefix: string,
  coins: number[]
): Promise<string> {
  const name = uniqueName(prefix);
  await ctx.walletRpc.createWallet(name, { descriptors: true });
  for (const amount of coins) {
    const address = await ctx.walletRpc.getNewAddress(name, '', 'bech32');
    await ctx.oracle.fund(address, amount, false);
  }
  if (coins.length > 0) await ctx.oracle.mine(1);
  return name;
}

/** Spendable balance of `wallet` in satoshis, as the node reports it. */
export async function trustedSats(ctx: RegtestContext, wallet: string): Promise<number> {
  const balances = await ctx.oracle.call<{ mine: { trusted: number } }>('getbalances', [], wallet);
  return toSats(balances.mine.trusted);
}
