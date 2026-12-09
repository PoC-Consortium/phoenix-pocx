import { Injectable, inject } from '@angular/core';
import { WalletRpcService } from '../../../bitcoin/services/rpc/wallet-rpc.service';
import type { DecodedPsbt, PsbtAnalysis } from '../../../bitcoin/services/rpc/wallet-rpc.service';
import { WalletManagerService } from '../../../bitcoin/services/wallet/wallet-manager.service';
import { NodeService } from '../../../node/services/node.service';
import { BtcxWalletService } from '../../../core/services/btcx-wallet.service';
import type { BtcxPsbtAnalyze, BtcxPsbtDecode } from '../../../core/services/btcx-wallet.service';
import { downloadTextFile, downloadBinaryFile } from '../../../shared/utils/download';
import { signingNeed, type InputSigningFacts } from './psbt-signing';
import type {
  FeeWarning,
  PsbtDocument,
  PsbtDraft,
  PsbtInputView,
  PsbtOutputView,
  PsbtStatus,
} from '../psbt.models';

const DRAFTS_STORAGE_KEY = 'psbt_drafts_v1';

/** Binary .psbt files start with the magic bytes "psbt\xff" */
const PSBT_MAGIC = [0x70, 0x73, 0x62, 0x74, 0xff];

/**
 * The data carried by an OP_RETURN script, as hex (all pushes concatenated).
 *
 * Read from the script bytes, not from the node's `asm`: asm prints pushes
 * of up to four bytes as decimal numbers ("OP_RETURN -7274432" for c0ffee).
 */
export function opReturnPayloadHex(scriptHex: string | undefined): string | undefined {
  if (!scriptHex || !scriptHex.toLowerCase().startsWith('6a')) return undefined;
  const hex = scriptHex.toLowerCase();
  let pos = 2;
  let payload = '';
  while (pos < hex.length) {
    const opcode = parseInt(hex.slice(pos, pos + 2), 16);
    pos += 2;
    let length: number;
    if (opcode >= 0x01 && opcode <= 0x4b) {
      length = opcode;
    } else if (opcode === 0x4c) {
      length = parseInt(hex.slice(pos, pos + 2), 16);
      pos += 2;
    } else if (opcode === 0x4d) {
      // little-endian 16-bit length
      length = parseInt(hex.slice(pos + 2, pos + 4) + hex.slice(pos, pos + 2), 16);
      pos += 4;
    } else {
      // Not a data push (OP_0, OP_1…OP_16, …): nothing to show for it.
      continue;
    }
    payload += hex.slice(pos, pos + length * 2);
    pos += length * 2;
  }
  return payload || undefined;
}

/** The node's decodepsbt/analyzepsbt input, in backend-neutral form. */
export function coreInputs(decoded: DecodedPsbt, analysis: PsbtAnalysis): RawInput[] {
  return decoded.tx.vin.map((vin, index) => {
    const psbtIn = decoded.inputs[index] ?? {};
    const inAnalysis = analysis.inputs?.[index];
    // Segwit inputs carry the spent output itself; legacy inputs carry the
    // whole previous transaction — read the same facts from either.
    const prevout = psbtIn.witness_utxo
      ? { value: psbtIn.witness_utxo.amount, scriptPubKey: psbtIn.witness_utxo.scriptPubKey }
      : psbtIn.non_witness_utxo?.vout?.find(o => o.n === vin.vout);
    const missing = inAnalysis?.missing;
    // analyzepsbt can only enumerate missing signatures once it has the
    // UTXO and the full script.
    const nodeKnowsRequirement =
      inAnalysis !== undefined &&
      missing?.witnessscript === undefined &&
      missing?.redeemscript === undefined &&
      (missing?.pubkeys?.length ?? 0) === 0;
    return {
      txid: vin.txid,
      vout: vin.vout,
      address: prevout?.scriptPubKey?.address,
      amount: prevout?.value,
      scriptType: prevout?.scriptPubKey?.type,
      isFinal:
        inAnalysis?.is_final ??
        (psbtIn.final_scriptwitness !== undefined || psbtIn.final_scriptSig !== undefined),
      hasUtxo:
        inAnalysis?.has_utxo ??
        (psbtIn.witness_utxo !== undefined || psbtIn.non_witness_utxo !== undefined),
      scriptHex: prevout?.scriptPubKey?.hex,
      redeemScriptHex: psbtIn.redeem_script?.hex,
      witnessScriptHex: psbtIn.witness_script?.hex,
      sigPubkeys: Object.keys(psbtIn.partial_signatures ?? {}),
      taprootKeySig: psbtIn.taproot_key_path_sig !== undefined,
      nodeMissingSigs: nodeKnowsRequirement ? (missing?.signatures?.length ?? 0) : undefined,
    };
  });
}

/** The client-side decode/analyze input, in backend-neutral form. */
export function remoteInputs(decoded: BtcxPsbtDecode, analysis: BtcxPsbtAnalyze): RawInput[] {
  const analysisByIndex = new Map(analysis.inputs.map(i => [i.index, i]));
  return decoded.vin.map((vin, index) => {
    const psbtIn = decoded.inputs[index];
    const inAnalysis = analysisByIndex.get(index);
    return {
      txid: vin.txid,
      vout: vin.vout,
      address: psbtIn?.utxoAddress,
      amount: psbtIn?.utxoValueSat !== undefined ? psbtIn.utxoValueSat / 1e8 : undefined,
      scriptType: psbtIn?.scriptType,
      isFinal: inAnalysis?.isFinal ?? psbtIn?.isFinal ?? false,
      hasUtxo:
        inAnalysis?.hasUtxo ?? (psbtIn?.hasWitnessUtxo || psbtIn?.hasNonWitnessUtxo) ?? false,
      scriptHex: psbtIn?.utxoScriptHex,
      redeemScriptHex: psbtIn?.redeemScriptHex,
      witnessScriptHex: psbtIn?.witnessScriptHex,
      sigPubkeys: psbtIn?.sigPubkeys ?? [],
      taprootKeySig: psbtIn?.taprootKeySig ?? false,
    };
  });
}

/** Signature progress of one input — the same rules for both backends. */
export function digestInput(index: number, raw: RawInput): PsbtInputView {
  const sigCount = raw.sigPubkeys.length + (raw.taprootKeySig ? 1 : 0);
  const need = signingNeed(raw);
  let requiredSigs: number | undefined;
  let missingSigs = 0;
  if (need) {
    requiredSigs = need.required;
    missingSigs = need.required - need.have;
  } else if (!raw.isFinal && raw.hasUtxo && raw.nodeMissingSigs !== undefined) {
    // A script the shared rules do not read: the node's own verdict.
    missingSigs = raw.nodeMissingSigs;
    requiredSigs = sigCount + missingSigs;
  }
  return {
    index,
    txid: raw.txid,
    vout: raw.vout,
    address: raw.address,
    amount: raw.amount,
    scriptType: raw.scriptType,
    sigCount,
    missingSigs,
    requiredSigs,
    // Nothing more needed from signers: final, or the script's requirement
    // is known and met. An unknown requirement is never "satisfied".
    satisfied: raw.isFinal || (requiredSigs !== undefined && missingSigs === 0),
    isFinal: raw.isFinal,
    hasUtxo: raw.hasUtxo,
  };
}

/** One input as either backend reports it, before the shared digest. */
export interface RawInput extends InputSigningFacts {
  txid: string;
  vout: number;
  address?: string;
  amount?: number;
  scriptType?: string;
  /**
   * The node's own count of missing signatures — only consulted for scripts
   * the shared rules cannot read (anything but single-key / plain multisig).
   */
  nodeMissingSigs?: number;
}

/** Document-level values the backends report directly. */
interface RawTotals {
  unsignedTxid: string;
  locktime: number;
  /** BTCX */
  fee?: number;
  vsize?: number;
  /** sat/vB */
  feeRate?: number;
  /** The backend's next role: updater | signer | finalizer | extractor. */
  nextRole: string;
}

/**
 * PsbtService digests raw PSBTs into view models and persists drafts.
 *
 * Decoding is the backend's job (the node's decodepsbt/analyzepsbt, or the
 * client-side equivalents in remote mode); everything the review screen
 * DERIVES from it — signature progress, status, totals, notices — is
 * computed here by ONE code path for both backends (`assemble`), so the
 * same PSBT reads the same in either mode.
 */
@Injectable({ providedIn: 'root' })
export class PsbtService {
  private readonly walletRpc = inject(WalletRpcService);
  private readonly walletManager = inject(WalletManagerService);
  private readonly nodeService = inject(NodeService);
  private readonly btcxWallet = inject(BtcxWalletService);

  // ============================================================
  // Document building
  // ============================================================

  /**
   * Decode and analyze a PSBT into the digested form the UI renders.
   * Output ownership is classified against the active wallet when one is
   * loaded; classification failures degrade to 'external'.
   *
   * Remote (Electrum) mode uses the client-side decode/analyze commands
   * instead of the node's decodepsbt/analyzepsbt.
   */
  async buildDocument(base64: string): Promise<PsbtDocument> {
    const psbt = base64.trim();
    return this.nodeService.isRemote()
      ? this.buildDocumentRemote(psbt)
      : this.buildDocumentCore(psbt);
  }

  /** Node modes: decodepsbt + analyzepsbt, ownership via getaddressinfo. */
  private async buildDocumentCore(psbt: string): Promise<PsbtDocument> {
    const [decoded, analysis] = await Promise.all([
      this.walletRpc.decodePsbt(psbt),
      this.walletRpc.analyzePsbt(psbt),
    ]);
    const outputs = await this.buildOutputs(decoded);
    return this.assemble(psbt, coreInputs(decoded, analysis), outputs, {
      unsignedTxid: decoded.tx.txid,
      locktime: decoded.tx.locktime,
      fee: decoded.fee ?? analysis.fee,
      // analyzepsbt estimates the signed size; the unsigned size is only
      // the last resort (it understates, so the rate reads too high).
      vsize: analysis.estimated_vsize ?? decoded.tx.vsize,
      // estimated_feerate is BTC/kvB → sat/vB
      feeRate: analysis.estimated_feerate ? (analysis.estimated_feerate * 1e8) / 1000 : undefined,
      nextRole: analysis.next,
    });
  }

  /**
   * Remote mode: the client-side decode/analyze commands. Output ownership
   * comes from the open wallet's keychains (stamped by the decoder), with
   * the wallet's UTXO addresses as a fallback.
   */
  private async buildDocumentRemote(psbt: string): Promise<PsbtDocument> {
    const [decoded, analysis] = await Promise.all([
      this.btcxWallet.psbtDecode(psbt),
      this.btcxWallet.psbtAnalyze(psbt),
    ]);

    let ownAddresses = new Set<string>();
    try {
      const utxos = await this.btcxWallet.utxos();
      ownAddresses = new Set(utxos.map(u => u.address).filter((a): a is string => !!a));
    } catch {
      // Wallet closed — every non-data output classifies as external.
    }
    const outputs: PsbtOutputView[] = decoded.vout.map(vout => {
      if (vout.opReturn) {
        return {
          index: vout.n,
          amount: vout.valueSat / 1e8,
          kind: 'data',
          dataHex: opReturnPayloadHex(vout.scriptHex),
        };
      }
      const kind: PsbtOutputView['kind'] = vout.isChange
        ? 'change'
        : vout.isMine || (vout.address && ownAddresses.has(vout.address))
          ? 'mine'
          : 'external';
      return { index: vout.n, address: vout.address, amount: vout.valueSat / 1e8, kind };
    });

    return this.assemble(psbt, remoteInputs(decoded, analysis), outputs, {
      unsignedTxid: decoded.txid,
      locktime: decoded.locktime,
      fee: decoded.feeSat !== undefined ? decoded.feeSat / 1e8 : undefined,
      vsize: analysis.estimatedVsize,
      feeRate: analysis.estimatedFeeRateSatVb,
      nextRole: analysis.next,
    });
  }

  /**
   * THE digest — everything the review screen derives, for both backends.
   */
  private assemble(
    psbt: string,
    rawInputs: RawInput[],
    outputs: PsbtOutputView[],
    totals: RawTotals
  ): PsbtDocument {
    const inputs = rawInputs.map((raw, index) => digestInput(index, raw));

    const sendingTotal = outputs
      .filter(o => o.kind === 'external' || o.kind === 'mine')
      .reduce((sum, o) => sum + o.amount, 0);
    const changeTotal = outputs
      .filter(o => o.kind === 'change')
      .reduce((sum, o) => sum + o.amount, 0);
    const totalInput = inputs.every(i => i.hasUtxo && i.amount !== undefined)
      ? inputs.reduce((sum, i) => sum + (i.amount ?? 0), 0)
      : undefined;

    const { fee, vsize } = totals;
    // No change output, yet the fee could have paid for one: the fee exceeds
    // a P2WSH dust change (330 sat, the highest dust bar among our output
    // types) plus min relay (0.1 sat/vB) for this size, so the leftover was
    // folded into the fee by the dust rule
    const changeAbsorbed =
      fee !== undefined &&
      vsize !== undefined &&
      outputs.length > 0 &&
      changeTotal === 0 &&
      fee * 1e8 > 330 + vsize * 0.1;
    let feeRate = totals.feeRate;
    if (feeRate === undefined && fee !== undefined && vsize) {
      feeRate = (fee * 1e8) / vsize;
    }

    const allFinal = inputs.length > 0 && inputs.every(i => i.isFinal);
    const allSatisfied = inputs.length > 0 && inputs.every(i => i.satisfied);
    const status: PsbtStatus = allFinal
      ? 'finalized'
      : allSatisfied || totals.nextRole === 'finalizer' || totals.nextRole === 'extractor'
        ? 'ready'
        : inputs.some(i => i.sigCount > 0 || i.isFinal)
          ? 'partial'
          : 'unsigned';

    return {
      base64: psbt,
      sizeBytes: this.base64ByteLength(psbt),
      unsignedTxid: totals.unsignedTxid,
      status,
      nextRole: totals.nextRole,
      inputs,
      outputs,
      satisfiedInputs: inputs.filter(i => i.satisfied).length,
      sigsCollected: inputs.filter(i => !i.isFinal).reduce((sum, i) => sum + i.sigCount, 0),
      sigsRequired: inputs.every(i => i.requiredSigs !== undefined)
        ? inputs.reduce((sum, i) => sum + (i.requiredSigs ?? 0), 0)
        : undefined,
      fee,
      feeRate,
      vsize,
      sendingTotal,
      changeTotal,
      changeAbsorbed,
      totalInput,
      locktime: totals.locktime,
    };
  }

  private async buildOutputs(decoded: DecodedPsbt): Promise<PsbtOutputView[]> {
    const walletName = this.walletManager.activeWallet;
    return Promise.all(
      decoded.tx.vout.map(async (vout, index): Promise<PsbtOutputView> => {
        const address = vout.scriptPubKey.address;
        if (vout.scriptPubKey.type === 'nulldata') {
          const dataHex = opReturnPayloadHex(vout.scriptPubKey.hex);
          return { index, amount: vout.value, kind: 'data', dataHex };
        }
        let kind: PsbtOutputView['kind'] = 'external';
        if (address && walletName) {
          try {
            const info = await this.walletRpc.getAddressInfo(walletName, address);
            if (info.ismine) kind = info.ischange ? 'change' : 'mine';
          } catch {
            // Not classifiable (e.g. foreign network address) — treat as external
          }
        }
        return { index, address, amount: vout.value, kind };
      })
    );
  }

  /**
   * Fee sanity check before broadcast (issue #70 security notes).
   * Warns when the fee exceeds 1% of the sent value or 500 sat/vB.
   */
  checkFee(doc: PsbtDocument): FeeWarning | null {
    if (doc.fee === undefined || doc.sendingTotal <= 0) return null;
    const feePercent = (doc.fee / doc.sendingTotal) * 100;
    if (feePercent >= 1 || (doc.feeRate !== undefined && doc.feeRate >= 500)) {
      return { feePercent, feeRate: doc.feeRate };
    }
    return null;
  }

  // ============================================================
  // Draft persistence (localStorage, per network)
  // ============================================================

  listDrafts(network: string): PsbtDraft[] {
    return this.readDrafts()
      .filter(d => d.network === network)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getDraft(id: string): PsbtDraft | undefined {
    return this.readDrafts().find(d => d.id === id);
  }

  saveDraft(draft: PsbtDraft): void {
    const drafts = this.readDrafts().filter(d => d.id !== draft.id);
    drafts.push(draft);
    this.writeDrafts(drafts);
  }

  deleteDraft(id: string): void {
    this.writeDrafts(this.readDrafts().filter(d => d.id !== id));
  }

  createDraft(network: string, psbt: string, doc: PsbtDocument, name?: string): PsbtDraft {
    const now = Date.now();
    return {
      id: crypto.randomUUID(),
      name: name || `PSBT ${new Date(now).toLocaleDateString()}`,
      network,
      psbt,
      status: doc.status,
      amountLabel: `${doc.sendingTotal.toFixed(8)} BTCX`,
      walletName: this.walletManager.activeWallet ?? undefined,
      createdAt: now,
      updatedAt: now,
    };
  }

  private readDrafts(): PsbtDraft[] {
    try {
      const raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as PsbtDraft[]) : [];
    } catch {
      return [];
    }
  }

  private writeDrafts(drafts: PsbtDraft[]): void {
    try {
      localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
    } catch {
      // Storage full/unavailable — drafts are a convenience, not critical
    }
  }

  // ============================================================
  // Encoding & file helpers
  // ============================================================

  /** Rough base64 → byte length (ignores padding subtleties by design) */
  base64ByteLength(base64: string): number {
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    return Math.floor((base64.length * 3) / 4) - padding;
  }

  /** Quick shape check so we can fail fast before hitting the node */
  looksLikeBase64Psbt(text: string): boolean {
    const trimmed = text.trim();
    // "psbt\xff" base64-encodes to "cHNidP"
    return trimmed.startsWith('cHNidP') && /^[A-Za-z0-9+/=\s]+$/.test(trimmed);
  }

  /**
   * Read a user-supplied file into PSBT Base64.
   * Accepts binary .psbt files (magic "psbt\xff") and text files that
   * already contain Base64.
   */
  async readPsbtFile(file: File): Promise<string> {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const isBinary =
      bytes.length >= PSBT_MAGIC.length && PSBT_MAGIC.every((b, i) => bytes[i] === b);
    if (isBinary) {
      return this.bytesToBase64(bytes);
    }
    const text = new TextDecoder().decode(bytes).trim();
    if (this.looksLikeBase64Psbt(text)) {
      return text.replace(/\s+/g, '');
    }
    throw new Error('not_a_psbt_file');
  }

  /** Save the PSBT as a standard binary .psbt file (native dialog in Tauri). */
  async savePsbtFile(name: string, base64: string): Promise<void> {
    await downloadBinaryFile(`${name}.psbt`, this.base64ToBytes(base64));
  }

  /** Save the final raw transaction hex as a text file. */
  async saveHexFile(name: string, hex: string): Promise<void> {
    await downloadTextFile(`${name}.txn`, hex, 'text/plain');
  }

  private bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  private base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(base64.replace(/\s+/g, ''));
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
}
