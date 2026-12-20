import { Injectable, inject } from '@angular/core';
import { RpcClientService } from './rpc-client.service';

/**
 * Block template for mining
 */
export interface BlockTemplate {
  capabilities: string[];
  version: number;
  rules: string[];
  vbavailable: Record<string, number>;
  vbrequired: number;
  previousblockhash: string;
  transactions: BlockTemplateTransaction[];
  coinbaseaux: Record<string, string>;
  coinbasevalue: number;
  longpollid: string;
  /** Proof-of-work field: absent on Bitcoin-PoCX. */
  target?: string;
  mintime: number;
  mutable: string[];
  /** Proof-of-work field: absent on Bitcoin-PoCX. */
  noncerange?: string;
  sigoplimit: number;
  sizelimit: number;
  weightlimit: number;
  curtime: number;
  /** Proof-of-work field: absent on Bitcoin-PoCX. */
  bits?: string;
  height: number;
  default_witness_commitment?: string;
}

export interface BlockTemplateTransaction {
  data: string;
  txid: string;
  hash: string;
  depends: number[];
  fee: number;
  sigops: number;
  weight: number;
}

/**
 * Forging Assignment State (Bitcoin-PoCX specific)
 */
export type AssignmentState = 'UNASSIGNED' | 'ASSIGNING' | 'ASSIGNED' | 'REVOKING' | 'REVOKED';

/**
 * Forging Assignment Status (Bitcoin-PoCX specific)
 * Returns the current state of a plot address's forging assignment
 */
export interface AssignmentStatus {
  plot_address: string;
  height: number;
  has_assignment: boolean;
  state: AssignmentState;
  forging_address?: string;
  assignment_txid?: string;
  assignment_height?: number;
  activation_height?: number;
  revoked?: boolean;
  revocation_txid?: string;
  revocation_height?: number;
  revocation_effective_height?: number;
  /**
   * An unconfirmed assignment / revocation for this plot in the node's
   * mempool. OPTIONAL: only nodes that implement bitcoin-pocx#13 send it;
   * older nodes report the confirmed view alone.
   */
  pending?: AssignmentPending;
}

export interface AssignmentPending {
  type: 'assignment' | 'revocation';
  txid: string;
  /** Only for `type: 'assignment'`. */
  forging_address?: string;
}

/**
 * Fold the node's optional `pending` operation into the status the way the
 * Electrum-derived status already presents an unconfirmed marker: the
 * transition state (ASSIGNING / REVOKING) with the heights still unknown.
 * Without `pending` (older nodes, or nothing in the mempool) the status is
 * returned unchanged.
 */
export function applyPendingAssignment(status: AssignmentStatus): AssignmentStatus {
  const pending = status.pending;
  if (!pending) return status;
  if (pending.type === 'assignment') {
    return {
      plot_address: status.plot_address,
      height: status.height,
      has_assignment: true,
      state: 'ASSIGNING',
      forging_address: pending.forging_address,
      assignment_txid: pending.txid,
      revoked: false,
      pending,
    };
  }
  return {
    ...status,
    state: 'REVOKING',
    revoked: true,
    revocation_txid: pending.txid,
    revocation_height: undefined,
    revocation_effective_height: undefined,
  };
}

/**
 * Result of creating a forging assignment
 */
export interface CreateAssignmentResult {
  txid: string;
  hex: string;
  plot_address: string;
  forging_address: string;
}

/**
 * Result of revoking a forging assignment
 */
export interface RevokeAssignmentResult {
  txid: string;
  hex: string;
  plot_address: string;
}

/**
 * MiningRpcService handles all mining-related RPC calls.
 *
 * This service provides methods for:
 * - Standard Bitcoin mining operations (getblocktemplate, submitblock)
 * - Bitcoin-PoCX forging assignments (get/create/revoke)
 *
 * Note: Bitcoin-PoCX uses Proof-of-Capacity-X instead of Proof-of-Work,
 * so some standard mining RPCs may behave differently.
 */
@Injectable({ providedIn: 'root' })
export class MiningRpcService {
  private readonly rpc = inject(RpcClientService);

  // ============================================================
  // Standard Mining RPCs
  // ============================================================

  /**
   * Get block template for mining
   * Note: In Bitcoin-PoCX, this may return PoCX-specific fields
   */
  async getBlockTemplate(
    templateRequest: {
      mode?: 'template' | 'proposal';
      capabilities?: string[];
      rules?: string[];
    } = {}
  ): Promise<BlockTemplate> {
    return this.rpc.call<BlockTemplate>('getblocktemplate', [templateRequest]);
  }

  /**
   * Submit a mined block
   * @param hexdata - Block hex data
   * @param dummy - Optional dummy parameter (ignored)
   */
  async submitBlock(hexdata: string, dummy?: string): Promise<string | null> {
    const params: unknown[] = [hexdata];
    if (dummy) params.push(dummy);
    return this.rpc.call<string | null>('submitblock', params);
  }

  /**
   * Submit block header
   */
  async submitHeader(hexdata: string): Promise<void> {
    return this.rpc.call('submitheader', [hexdata]);
  }

  /**
   * Generate blocks (regtest only)
   * @param nblocks - Number of blocks to generate
   * @param address - Address to send rewards to
   * @param maxtries - Maximum attempts (default 1000000)
   */
  async generateToAddress(nblocks: number, address: string, maxtries = 1000000): Promise<string[]> {
    return this.rpc.call<string[]>('generatetoaddress', [nblocks, address, maxtries]);
  }

  /**
   * Generate blocks to a descriptor (regtest only)
   */
  async generateToDescriptor(
    nblocks: number,
    descriptor: string,
    maxtries = 1000000
  ): Promise<string[]> {
    return this.rpc.call<string[]>('generatetodescriptor', [nblocks, descriptor, maxtries]);
  }

  /**
   * Generate a block with specific transactions (regtest only)
   */
  async generateBlock(address: string, transactions: string[]): Promise<{ hash: string }> {
    return this.rpc.call('generateblock', [address, transactions]);
  }

  // ============================================================
  // Forging Assignment RPCs (Bitcoin-PoCX)
  // Manage delegation of forging rights between addresses
  // ============================================================

  /**
   * Get assignment status for a plot address
   * RPC: get_assignment (node category - no wallet required)
   *
   * @param plotAddress - The plot address to check
   * @param height - Optional block height to check at
   */
  async getAssignmentStatus(plotAddress: string, height?: number): Promise<AssignmentStatus> {
    const params: unknown[] = [plotAddress];
    if (height !== undefined) {
      params.push(height);
    }
    return this.rpc.call<AssignmentStatus>('get_assignment', params);
  }

  /**
   * Create a forging assignment transaction
   * RPC: create_assignment (wallet category)
   * Delegates forging rights from plot address to forging address
   *
   * @param walletName - Wallet containing the plot address
   * @param plotAddress - Address that owns the plot
   * @param forgingAddress - Address to delegate forging to
   * @param feeRate - Optional fee rate in sat/vB (converted to BTC/kvB for the RPC)
   */
  async createForgingAssignment(
    walletName: string,
    plotAddress: string,
    forgingAddress: string,
    feeRate?: number
  ): Promise<CreateAssignmentResult> {
    const params: unknown[] = [plotAddress, forgingAddress];
    if (feeRate !== undefined) {
      // RPC expects BTC/kvB, UI uses sat/vB: 1 sat/vB = 0.00001 BTC/kvB
      params.push(feeRate / 100_000);
    }
    return this.rpc.call<CreateAssignmentResult>('create_assignment', params, walletName);
  }

  /**
   * Revoke a forging assignment transaction
   * RPC: revoke_assignment (wallet category)
   * Reclaims forging rights back to plot owner
   *
   * @param walletName - Wallet containing the plot address
   * @param plotAddress - Address to revoke assignment for
   * @param feeRate - Optional fee rate in sat/vB (converted to BTC/kvB for the RPC)
   */
  async revokeForgingAssignment(
    walletName: string,
    plotAddress: string,
    feeRate?: number
  ): Promise<RevokeAssignmentResult> {
    const params: unknown[] = [plotAddress];
    if (feeRate !== undefined) {
      // RPC expects BTC/kvB, UI uses sat/vB: 1 sat/vB = 0.00001 BTC/kvB
      params.push(feeRate / 100_000);
    }
    return this.rpc.call<RevokeAssignmentResult>('revoke_assignment', params, walletName);
  }
}
