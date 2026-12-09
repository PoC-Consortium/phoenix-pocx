import { TestBed } from '@angular/core/testing';
import { WalletRpcService } from '../../../bitcoin/services/rpc/wallet-rpc.service';
import type { DecodedPsbt, PsbtAnalysis } from '../../../bitcoin/services/rpc/wallet-rpc.service';
import { WalletManagerService } from '../../../bitcoin/services/wallet/wallet-manager.service';
import { NodeService } from '../../../node/services/node.service';
import { BtcxWalletService } from '../../../core/services/btcx-wallet.service';
import type { BtcxPsbtAnalyze, BtcxPsbtDecode } from '../../../core/services/btcx-wallet.service';
import type { PsbtDocument } from '../psbt.models';
import { PsbtService } from './psbt.service';
import { parseMultisig, signingNeed } from './psbt-signing';
import fixtures from '../testing/psbt-parity.fixtures.json';

/**
 * View parity between the two backends.
 *
 * Each fixture is ONE real PSBT as both backends decoded it on regtest —
 * the node's decodepsbt/analyzepsbt and the client-side (remote-mode)
 * decode/analyze. Regenerate with:
 *
 *   BTCX_WRITE_PSBT_FIXTURES=1 python regtest/regtest.py run --electrs 1 -- \
 *     cargo test --manifest-path src-tauri/Cargo.toml --features wallet \
 *     --test btcx_wallet_regtest regtest_mirror_psbt_parity -- --ignored
 *
 * The review screen must come out the same from either.
 */
interface ParityCase {
  name: string;
  psbt: string;
  core: { decoded: DecodedPsbt; analysis: PsbtAnalysis };
  remote: { decoded: BtcxPsbtDecode; analysis: BtcxPsbtAnalyze };
}

const CASES = fixtures as unknown as ParityCase[];

describe('PSBT view parity (node vs client-side decode)', () => {
  let remoteMode = false;
  let current: ParityCase;
  let service: PsbtService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PsbtService,
        { provide: NodeService, useValue: { isRemote: () => remoteMode } },
        { provide: WalletManagerService, useValue: { activeWallet: null } },
        {
          provide: WalletRpcService,
          useValue: {
            decodePsbt: async () => current.core.decoded,
            analyzePsbt: async () => current.core.analysis,
          },
        },
        {
          provide: BtcxWalletService,
          useValue: {
            psbtDecode: async () => current.remote.decoded,
            psbtAnalyze: async () => current.remote.analysis,
            utxos: async () => [],
          },
        },
      ],
    });
    service = TestBed.inject(PsbtService);
  });

  async function both(testCase: ParityCase): Promise<{ core: PsbtDocument; remote: PsbtDocument }> {
    current = testCase;
    remoteMode = false;
    const core = await service.buildDocument(testCase.psbt);
    remoteMode = true;
    const remote = await service.buildDocument(testCase.psbt);
    return { core, remote };
  }

  const byName = (name: string): ParityCase => {
    const found = CASES.find(c => c.name === name);
    if (!found) throw new Error(`no fixture "${name}"`);
    return found;
  };

  it('has fixtures for every input class', () => {
    expect(CASES.map(c => c.name)).toEqual([
      'wallet-composed, unsigned',
      'wallet-signed, final',
      '2-of-3 multisig, unsigned',
      '2-of-3 multisig, 1 signature',
      '2-of-3 multisig, 2 signatures',
      'legacy input, unsigned',
      'legacy input, signed',
      'p2sh-segwit input, unsigned',
      'p2sh-segwit input, signed',
    ]);
  });

  for (const testCase of CASES) {
    it(`reads the same in both modes: ${testCase.name}`, async () => {
      const { core, remote } = await both(testCase);

      // Signature progress, input by input, field by field.
      expect(remote.inputs).withContext('inputs').toEqual(core.inputs);
      expect(remote.outputs).withContext('outputs').toEqual(core.outputs);

      expect(remote.status).toBe(core.status);
      expect(remote.nextRole).toBe(core.nextRole);
      expect(remote.unsignedTxid).toBe(core.unsignedTxid);
      expect(remote.locktime).toBe(core.locktime);
      expect(remote.satisfiedInputs).toBe(core.satisfiedInputs);
      expect(remote.sigsCollected).toBe(core.sigsCollected);
      expect(remote.sigsRequired).toBe(core.sigsRequired);
      expect(remote.changeAbsorbed).toBe(core.changeAbsorbed);
      expect(remote.sizeBytes).toBe(core.sizeBytes);

      const sats = (btc: number | undefined) =>
        btc === undefined ? undefined : Math.round(btc * 1e8);
      expect(sats(remote.fee)).toBe(sats(core.fee));
      expect(sats(remote.totalInput)).toBe(sats(core.totalInput));
      expect(sats(remote.sendingTotal)).toBe(sats(core.sendingTotal));
      expect(sats(remote.changeTotal)).toBe(sats(core.changeTotal));

      // Both estimate the signed size with maximum-length signatures; the
      // node shaves a byte off some. Never more than 2 vB apart.
      expect(remote.vsize).toBeDefined();
      expect(Math.abs((remote.vsize ?? 0) - (core.vsize ?? 0))).toBeLessThanOrEqual(2);
      expect(remote.feeRate).toBeDefined();
      expect((remote.feeRate ?? 0) / (core.feeRate ?? 1)).toBeCloseTo(1, 1);
    });
  }

  it('a 2-of-3 multisig needs TWO signatures, not three', async () => {
    const unsigned = await both(byName('2-of-3 multisig, unsigned'));
    for (const doc of [unsigned.core, unsigned.remote]) {
      expect(doc.inputs[0].requiredSigs).toBe(2);
      expect(doc.inputs[0].missingSigs).toBe(2);
      expect(doc.sigsRequired).toBe(2);
      expect(doc.status).toBe('unsigned');
    }

    const one = await both(byName('2-of-3 multisig, 1 signature'));
    for (const doc of [one.core, one.remote]) {
      expect(doc.inputs[0].sigCount).toBe(1);
      expect(doc.inputs[0].missingSigs).toBe(1);
      expect(doc.inputs[0].satisfied).toBeFalse();
      expect(doc.status).withContext('one signature is not "ready"').toBe('partial');
    }

    const two = await both(byName('2-of-3 multisig, 2 signatures'));
    for (const doc of [two.core, two.remote]) {
      expect(doc.inputs[0].missingSigs).toBe(0);
      expect(doc.inputs[0].satisfied).toBeTrue();
      expect(doc.status).toBe('ready');
    }
  });

  it('legacy and nested-segwit inputs show address, amount and script type', async () => {
    for (const [name, type] of [
      ['legacy input, unsigned', 'pubkeyhash'],
      ['p2sh-segwit input, unsigned', 'scripthash'],
    ]) {
      const { core, remote } = await both(byName(name));
      for (const doc of [core, remote]) {
        expect(doc.inputs[0].scriptType).toBe(type);
        expect(doc.inputs[0].address).toBeTruthy();
        expect(doc.inputs[0].amount).toBe(0.3);
        expect(doc.totalInput).toBe(0.3);
        expect(doc.inputs[0].requiredSigs).toBe(1);
      }
    }
  });

  it('a finalized PSBT is finalized in both', async () => {
    const { core, remote } = await both(byName('wallet-signed, final'));
    expect(core.status).toBe('finalized');
    expect(remote.status).toBe('finalized');
    expect(remote.inputs[0].satisfied).toBeTrue();
  });
});

describe('signingNeed', () => {
  const key = (n: number) => '02' + n.toString(16).padStart(2, '0').repeat(32);
  const multi = (k: number, keys: string[]) =>
    (0x50 + k).toString(16) +
    keys.map(x => '21' + x).join('') +
    (0x50 + keys.length).toString(16) +
    'ae';
  const base = { isFinal: false, hasUtxo: true, sigPubkeys: [] as string[], taprootKeySig: false };
  const p2wsh = '0020' + 'ab'.repeat(32);

  it('parses k-of-n multisig scripts', () => {
    const script = multi(2, [key(1), key(2), key(3)]);
    expect(parseMultisig(script)).toEqual({ required: 2, pubkeys: [key(1), key(2), key(3)] });
    expect(parseMultisig('0014' + 'ab'.repeat(20))).toBeUndefined();
    expect(parseMultisig(undefined)).toBeUndefined();
  });

  it('counts only signatures of keys in the script, capped at k', () => {
    const witnessScriptHex = multi(2, [key(1), key(2), key(3)]);
    const need = (sigPubkeys: string[]) =>
      signingNeed({ ...base, scriptHex: p2wsh, witnessScriptHex, sigPubkeys });
    expect(need([])).toEqual({ required: 2, have: 0 });
    expect(need([key(9)])).toEqual({ required: 2, have: 0 });
    expect(need([key(1)])).toEqual({ required: 2, have: 1 });
    expect(need([key(1), key(2), key(3)])).toEqual({ required: 2, have: 2 });
  });

  it('is unknown without the script or the UTXO, and for final inputs', () => {
    expect(signingNeed({ ...base, scriptHex: p2wsh })).toBeUndefined();
    expect(signingNeed({ ...base, hasUtxo: false })).toBeUndefined();
    expect(
      signingNeed({ ...base, isFinal: true, scriptHex: '0014' + 'ab'.repeat(20) })
    ).toBeUndefined();
  });

  it('single-key scripts need one signature', () => {
    expect(signingNeed({ ...base, scriptHex: '0014' + 'ab'.repeat(20) })).toEqual({
      required: 1,
      have: 0,
    });
    expect(
      signingNeed({ ...base, scriptHex: '5120' + 'ab'.repeat(32), taprootKeySig: true })
    ).toEqual({
      required: 1,
      have: 1,
    });
    expect(
      signingNeed({
        ...base,
        scriptHex: 'a914' + 'ab'.repeat(20) + '87',
        redeemScriptHex: '0014' + 'cd'.repeat(20),
        sigPubkeys: [key(1)],
      })
    ).toEqual({ required: 1, have: 1 });
  });
});
