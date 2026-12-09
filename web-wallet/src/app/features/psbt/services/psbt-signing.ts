/**
 * What a PSBT input still needs from signers — derived from the PSBT's own
 * data (the spent output's script, redeem/witness script, the signatures it
 * carries), identically for BOTH backends.
 *
 * Why not the node's `analyzepsbt.missing.signatures`: for a k-of-n multisig
 * the node lists every key without a signature (n − collected), not the
 * signatures still required (k − collected) — a 2-of-3 with one signature
 * would read "1 of 3". The script itself is the reliable source.
 */

/** Backend-neutral facts about one PSBT input. */
export interface InputSigningFacts {
  isFinal: boolean;
  hasUtxo: boolean;
  /** scriptPubKey of the spent output (hex). */
  scriptHex?: string;
  redeemScriptHex?: string;
  witnessScriptHex?: string;
  /** Public keys (hex) with a partial signature on this input. */
  sigPubkeys: string[];
  /** A taproot key-path signature is present. */
  taprootKeySig: boolean;
}

export interface SigningNeed {
  /** Signatures the script requires (1 single-sig, k of a k-of-n multisig). */
  required: number;
  /** Of those, how many the PSBT already carries. */
  have: number;
}

const isP2wpkh = (hex: string) => hex.length === 44 && hex.startsWith('0014');
const isP2wsh = (hex: string) => hex.length === 68 && hex.startsWith('0020');
const isP2tr = (hex: string) => hex.length === 68 && hex.startsWith('5120');
const isP2pkh = (hex: string) =>
  hex.length === 50 && hex.startsWith('76a914') && hex.endsWith('88ac');
const isP2sh = (hex: string) => hex.length === 46 && hex.startsWith('a914') && hex.endsWith('87');
const isP2pk = (hex: string) =>
  (hex.length === 70 && hex.startsWith('21') && hex.endsWith('ac')) ||
  (hex.length === 134 && hex.startsWith('41') && hex.endsWith('ac'));

/** `OP_k <pubkey>… OP_n OP_CHECKMULTISIG` → k and the pubkeys (hex). */
export function parseMultisig(
  scriptHex: string | undefined
): { required: number; pubkeys: string[] } | undefined {
  if (!scriptHex) return undefined;
  const hex = scriptHex.toLowerCase();
  if (hex.length < 8 || !hex.endsWith('ae')) return undefined;
  const smallInt = (byteHex: string): number | undefined => {
    const op = parseInt(byteHex, 16);
    return op >= 0x51 && op <= 0x60 ? op - 0x50 : undefined;
  };
  const required = smallInt(hex.slice(0, 2));
  const total = smallInt(hex.slice(hex.length - 4, hex.length - 2));
  if (required === undefined || total === undefined) return undefined;
  const pubkeys: string[] = [];
  let pos = 2;
  const end = hex.length - 4;
  while (pos < end) {
    const len = parseInt(hex.slice(pos, pos + 2), 16);
    if (len !== 33 && len !== 65) return undefined;
    pos += 2;
    const key = hex.slice(pos, pos + len * 2);
    if (key.length !== len * 2) return undefined;
    pubkeys.push(key);
    pos += len * 2;
  }
  if (pos !== end || pubkeys.length !== total || required > total) return undefined;
  return { required, pubkeys };
}

/**
 * The signing requirement of one non-final input, or undefined when the
 * PSBT does not carry enough to tell (no UTXO, a missing redeem/witness
 * script, or a script that is neither single-key nor plain multisig).
 */
export function signingNeed(facts: InputSigningFacts): SigningNeed | undefined {
  if (facts.isFinal || !facts.hasUtxo || !facts.scriptHex) return undefined;
  const spk = facts.scriptHex.toLowerCase();
  const sigs = facts.sigPubkeys.map(k => k.toLowerCase());
  const single = (): SigningNeed => ({ required: 1, have: Math.min(sigs.length, 1) });
  const multisig = (scriptHex: string | undefined): SigningNeed | undefined => {
    const parsed = parseMultisig(scriptHex);
    if (!parsed) return undefined;
    const have = sigs.filter(k => parsed.pubkeys.includes(k)).length;
    return { required: parsed.required, have: Math.min(have, parsed.required) };
  };

  if (isP2wpkh(spk) || isP2pkh(spk) || isP2pk(spk)) return single();
  if (isP2tr(spk)) return { required: 1, have: facts.taprootKeySig ? 1 : 0 };
  if (isP2wsh(spk)) return multisig(facts.witnessScriptHex);
  if (isP2sh(spk)) {
    const redeem = facts.redeemScriptHex?.toLowerCase();
    if (!redeem) return undefined;
    if (isP2wpkh(redeem)) return single();
    if (isP2wsh(redeem)) return multisig(facts.witnessScriptHex);
    return multisig(redeem);
  }
  return multisig(spk);
}
