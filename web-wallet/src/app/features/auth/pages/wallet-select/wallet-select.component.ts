import {
  Component,
  inject,
  signal,
  computed,
  OnInit,
  OnDestroy,
  ChangeDetectionStrategy,
} from '@angular/core';
import { Subject, takeUntil } from 'rxjs';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatTableModule } from '@angular/material/table';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { MatDialog, MatDialogModule } from '@angular/material/dialog';
import { I18nPipe, I18nService } from '../../../../core/i18n';
import {
  UpgradeWalletDialogComponent,
  UpgradeWalletDialogData,
} from '../../components/upgrade-wallet-dialog/upgrade-wallet-dialog.component';
import {
  WalletManagerService,
  WalletSummary,
} from '../../../../bitcoin/services/wallet/wallet-manager.service';
import { CookieAuthService } from '../../../../core/auth/cookie-auth.service';
import { AppUpdateService } from '../../../../core/services/app-update.service';
import { WalletUnlockService } from '../../../../shared/services/wallet-unlock.service';
import { NodeService } from '../../../../node/services/node.service';
import { BtcxWalletService, BtcxCompartment } from '../../../../core/services/btcx-wallet.service';

/**
 * WalletSelectComponent displays available wallets and options to create/import.
 * This is the entry point when no wallet is active.
 * Matches the original Phoenix wallet look and feel.
 */
@Component({
  selector: 'app-wallet-select',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    MatTooltipModule,
    MatTableModule,
    MatProgressSpinnerModule,
    MatSnackBarModule,
    MatDialogModule,
    I18nPipe,
  ],
  template: `
    <!-- Main Content - uses shared toolbar from app.component -->
    <div class="wallet-select-container">
      <div class="logo-container">
        <img src="assets/images/logos/phoenix_trans.svg" alt="Phoenix" class="logo logo-light" />
        <img
          src="assets/images/logos/phoenix_trans_dark.svg"
          alt="Phoenix"
          class="logo logo-dark"
        />
      </div>

      <div class="wallet-selector-box">
        <div class="box-header">
          <h2>{{ 'wallets' | i18n }}</h2>
        </div>

        <div class="box-content">
          <!-- Connecting State -->
          @if (isConnecting()) {
            <div class="state-container">
              <mat-spinner diameter="48"></mat-spinner>
              <p>{{ 'connecting_to_bitcoin_core' | i18n }}</p>
            </div>
          }

          <!-- Connection Error -->
          @if (connectionError() && !isConnecting()) {
            <div class="state-container error-state">
              <mat-icon class="error-icon">error_outline</mat-icon>
              <h3>{{ 'connection_failed' | i18n }}</h3>
              <p>{{ connectionError() }}</p>
              <div class="connection-help">
                <p>{{ 'please_ensure' | i18n }}:</p>
                @if (isRemote()) {
                  <ul>
                    <li>{{ 'electrum_help_server_configured' | i18n }}</li>
                    <li>{{ 'electrum_help_server_reachable' | i18n }}</li>
                  </ul>
                } @else {
                  <ul>
                    <li>Bitcoin-PoCX is running</li>
                    <li>RPC server is enabled</li>
                    <li>Cookie authentication is accessible</li>
                  </ul>
                }
              </div>
              <div class="error-actions">
                <button mat-raised-button color="primary" (click)="retryConnection()">
                  <mat-icon>refresh</mat-icon>
                  {{ 'retry' | i18n }}
                </button>
                <button mat-stroked-button routerLink="/settings">
                  <mat-icon>settings</mat-icon>
                  {{ 'settings' | i18n }}
                </button>
                <button mat-stroked-button routerLink="/node/setup">
                  <mat-icon>download</mat-icon>
                  {{ 're_run_node_setup' | i18n }}
                </button>
              </div>
            </div>
          }

          <!-- Loading Wallets -->
          @if (!isConnecting() && !connectionError() && isLoading()) {
            <div class="state-container">
              <mat-spinner diameter="48"></mat-spinner>
              <p>{{ 'loading' | i18n }}...</p>
            </div>
          }

          <!-- Welcome State (no wallets yet) -->
          @if (!isConnecting() && !connectionError() && !isLoading() && wallets().length === 0) {
            <div class="welcome-state">
              <mat-icon class="welcome-icon">rocket_launch</mat-icon>
              <h3>{{ 'welcome_heading' | i18n }}</h3>
              <p class="welcome-node-status">
                <mat-icon class="node-ready-icon">check_circle</mat-icon>
                {{ (isRemote() ? 'welcome_electrum_ready' : 'welcome_node_ready') | i18n }}
              </p>
              <p class="welcome-body">{{ 'welcome_body' | i18n }}</p>
            </div>
          }

          <!-- Wallet Table -->
          @if (!isConnecting() && !connectionError() && !isLoading() && wallets().length > 0) {
            <div class="wallet-table-container">
              <table mat-table [dataSource]="wallets()" class="wallet-table">
                <!-- Status Column -->
                <ng-container matColumnDef="status">
                  <th mat-header-cell *matHeaderCellDef>{{ 'status' | i18n }}</th>
                  <td mat-cell *matCellDef="let wallet">
                    <span
                      class="status-badge"
                      [class.loaded]="wallet.isLoaded"
                      [class.unloaded]="!wallet.isLoaded"
                    >
                      <mat-icon class="status-icon">{{
                        wallet.isLoaded ? 'check_circle' : 'radio_button_unchecked'
                      }}</mat-icon>
                      {{ wallet.isLoaded ? ('loaded' | i18n) : ('not_loaded' | i18n) }}
                    </span>
                  </td>
                </ng-container>

                <!-- Name Column -->
                <ng-container matColumnDef="name">
                  <th mat-header-cell *matHeaderCellDef class="name-header">
                    {{ 'wallet_name' | i18n }}
                  </th>
                  <td mat-cell *matCellDef="let wallet" [class.unloaded]="!wallet.isLoaded">
                    {{ wallet.name || '(default)' }}
                    @if (isV30(wallet.name)) {
                      <span class="v30-badge">{{ 'wallet_legacy_badge' | i18n }}</span>
                    }
                    @if (wallet.multisig) {
                      <mat-icon
                        class="multisig-icon"
                        [matTooltip]="
                          'msig_wallet_tooltip'
                            | i18n
                              : {
                                  required: wallet.multisig.requiredSigs,
                                  total: wallet.multisig.totalKeys,
                                }
                        "
                        >group</mat-icon
                      >
                    }
                    @if (needsUpgrade(wallet.name)) {
                      <button
                        mat-icon-button
                        class="upgrade-badge"
                        [matTooltip]="'wallet_upgrade_tooltip' | i18n"
                        (click)="openUpgradeDialog(wallet, $event)"
                      >
                        <mat-icon>system_update_alt</mat-icon>
                      </button>
                    }
                  </td>
                </ng-container>

                <!-- Pocket Column (remote mode): the compartment badge with
                     its radio dropdown. Picking while loaded switches right
                     away; while unloaded it arms what Load will open. -->
                <ng-container matColumnDef="pocket">
                  <th mat-header-cell *matHeaderCellDef class="pocket-header">
                    {{ 'wallet_pocket' | i18n }}
                  </th>
                  <td
                    mat-cell
                    *matCellDef="let wallet"
                    class="pocket-cell"
                    [class.unloaded]="!wallet.isLoaded"
                  >
                    @if (pocketsOf(wallet.name).length > 1) {
                      <button
                        type="button"
                        class="pocket-badge"
                        [disabled]="isWalletLoading(wallet.name)"
                        [matMenuTriggerFor]="pocketMenu"
                        (click)="$event.stopPropagation()"
                      >
                        {{ chosenPocketLabel(wallet.name) }}
                        <mat-icon class="pocket-badge-arrow">arrow_drop_down</mat-icon>
                      </button>
                      <mat-menu #pocketMenu="matMenu">
                        @for (c of pocketsOf(wallet.name); track c.name) {
                          <button mat-menu-item (click)="choosePocket(wallet, c)">
                            <mat-icon>{{
                              chosenPocket(wallet.name) === c.name
                                ? 'radio_button_checked'
                                : 'radio_button_unchecked'
                            }}</mat-icon>
                            <span class="pocket-item-role">{{ pocketRoleLabel(c) }}</span>
                            @if (c.balanceSat !== undefined) {
                              <span class="pocket-item-balance">
                                {{ c.balanceSat / 100000000 | number: '1.8-8' }}
                              </span>
                            }
                          </button>
                        }
                      </mat-menu>
                    }
                  </td>
                </ng-container>

                <!-- Balance Column -->
                <ng-container matColumnDef="balance">
                  <th mat-header-cell *matHeaderCellDef class="balance-header">
                    {{ 'balance' | i18n }}
                  </th>
                  <td
                    mat-cell
                    *matCellDef="let wallet"
                    [class.unloaded]="!wallet.isLoaded"
                    class="balance-cell"
                  >
                    @if (wallet.isLoaded && wallet.balance !== undefined) {
                      <span>{{ wallet.balance | number: '1.8-8' }} BTCX</span>
                    } @else if (remoteBalance(wallet.name) !== null) {
                      <!-- Remote mode: last known snapshot, selector display. -->
                      <span class="snapshot-balance">
                        {{ remoteBalance(wallet.name) | number: '1.8-8' }} BTCX
                      </span>
                    } @else {
                      <span class="no-balance">--</span>
                    }
                  </td>
                </ng-container>

                <!-- Lock/Encryption Column (or Eye for watch-only) -->
                <ng-container matColumnDef="encryption">
                  <th mat-header-cell *matHeaderCellDef class="encryption-header"></th>
                  <td mat-cell *matCellDef="let wallet" class="encryption-cell">
                    @if (wallet.isLoaded && wallet.isWatchOnly) {
                      <mat-icon
                        class="encryption-icon wallet-lock-watch-only"
                        matTooltip="{{ 'watch_only_wallet' | i18n }}"
                        >visibility</mat-icon
                      >
                    } @else if (isWalletLocked(wallet)) {
                      <!-- Not gated on isLoaded: a LOCKED btcx wallet is by
                           definition unloaded (the runtime cannot open), and
                           this padlock is its only visible unlock affordance. -->
                      <mat-icon
                        class="encryption-icon encryption-icon-action wallet-lock-encrypted-locked"
                        (click)="onUnlockClick(wallet, $event)"
                        [matTooltip]="'unlock_wallet_for_session_tooltip' | i18n"
                        >lock</mat-icon
                      >
                    } @else if (wallet.isLoaded && wallet.isEncrypted) {
                      <mat-icon
                        class="encryption-icon encryption-icon-action wallet-lock-encrypted-unlocked"
                        (click)="onLockClick(wallet, $event)"
                        [matTooltip]="'lock_wallet_tooltip' | i18n"
                        >lock_open</mat-icon
                      >
                    } @else if (!wallet.isLoaded) {
                      <span class="no-encryption">--</span>
                    }
                  </td>
                </ng-container>

                <!-- Action Column -->
                <ng-container matColumnDef="action">
                  <th mat-header-cell *matHeaderCellDef></th>
                  <td mat-cell *matCellDef="let wallet" class="action-cell">
                    @if (isWalletLoading(wallet.name)) {
                      <mat-spinner diameter="24"></mat-spinner>
                    } @else {
                      <button
                        mat-stroked-button
                        class="action-button"
                        [class.load-button]="!wallet.isLoaded"
                        [class.unload-button]="wallet.isLoaded"
                        (click)="toggleWalletLoad(wallet, $event)"
                      >
                        {{ wallet.isLoaded ? ('unload' | i18n) : ('load' | i18n) }}
                      </button>
                    }
                  </td>
                </ng-container>

                <tr mat-header-row *matHeaderRowDef="displayedColumns()"></tr>
                <tr
                  mat-row
                  *matRowDef="let wallet; columns: displayedColumns()"
                  [class.selected]="selectedWallet() === wallet.name"
                  (click)="selectRow(wallet)"
                ></tr>
              </table>
            </div>
          }
        </div>

        <!-- Bottom Actions -->
        <div class="box-actions">
          <div class="left-actions">
            <button
              mat-stroked-button
              [matMenuTriggerFor]="addWalletMenu"
              [disabled]="!isConnected()"
              class="add-wallet-button"
            >
              <mat-icon>add</mat-icon>
              {{ 'add_wallet' | i18n }}
            </button>
            <mat-menu #addWalletMenu="matMenu">
              <button mat-menu-item routerLink="/auth/create">
                <mat-icon>add</mat-icon>
                <span>{{ 'create_new' | i18n }}</span>
              </button>
              <button mat-menu-item routerLink="/auth/import">
                <mat-icon>import_export</mat-icon>
                <span>{{ 'import' | i18n }}</span>
              </button>
              @if (!isRemote()) {
                <button mat-menu-item routerLink="/auth/watch-only">
                  <mat-icon>visibility</mat-icon>
                  <span>{{ 'watch_only' | i18n }}</span>
                </button>
                <button mat-menu-item routerLink="/auth/multisig">
                  <mat-icon>group</mat-icon>
                  <span>{{ 'msig_multisig' | i18n }}</span>
                </button>
              }
            </mat-menu>
          </div>
          <div class="right-actions">
            <button
              mat-raised-button
              color="primary"
              [disabled]="!isConnected() || !selectedWallet() || isOpening()"
              (click)="openWallet()"
              class="primary-action-button"
            >
              @if (isOpening()) {
                <mat-spinner diameter="20"></mat-spinner>
              }
              @if (!isOpening()) {
                <mat-icon>arrow_forward</mat-icon>
              }
              {{ !isOpening() ? ('open_wallet' | i18n) : '' }}
            </button>
          </div>
        </div>
      </div>

      <p class="version-info">v{{ appVersion() }}</p>
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [
    `
      @use 'breakpoints' as bp;

      /* Main Container - uses flex layout from app.component */
      :host {
        display: block;
        height: 100%;
        overflow: auto;
      }

      .wallet-select-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-height: 100%;
        background: #eceff1;
        padding: 24px;
        gap: 24px;
        box-sizing: border-box;
      }

      .logo-container {
        text-align: center;

        .logo {
          width: 140px;
          height: auto;
        }

        .logo-dark {
          display: none;
        }
      }

      /* Wallet Selector Box - fixed width (widened for the pocket column) */
      .wallet-selector-box {
        background: white;
        border-radius: 8px;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
        width: 840px;
        max-width: 100%;
        overflow: hidden;
      }

      .box-header {
        padding: 24px 24px 16px;
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);

        h2 {
          margin: 0;
          font-size: 20px;
          font-weight: 500;
          color: rgba(0, 0, 0, 0.87);
        }
      }

      .box-content {
        padding: 16px 24px;
        min-height: 200px;
      }

      /* State containers */
      .state-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 48px 24px;
        text-align: center;

        p {
          margin-top: 16px;
          color: rgba(0, 0, 0, 0.6);
        }

        h3 {
          margin: 16px 0 8px;
          color: rgba(0, 0, 0, 0.87);
        }

        &.error-state {
          .error-icon {
            font-size: 48px;
            width: 48px;
            height: 48px;
            color: #f44336;
          }
        }

        .connection-help {
          text-align: left;
          margin: 16px 0;
          padding: 16px;
          background: rgba(0, 0, 0, 0.04);
          border-radius: 4px;

          p {
            margin: 0 0 8px;
            color: rgba(0, 0, 0, 0.6);
          }

          ul {
            margin: 0;
            padding-left: 20px;
            color: rgba(0, 0, 0, 0.6);

            li {
              margin: 4px 0;
            }
          }
        }

        .error-actions {
          display: flex;
          gap: 12px;
          margin-top: 8px;
          align-items: center;

          button {
            min-width: 120px;
            height: 36px;

            mat-icon {
              margin-right: 4px;
            }
          }
        }
      }

      .welcome-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 48px 24px;
        text-align: center;

        .welcome-icon {
          font-size: 48px;
          width: 48px;
          height: 48px;
          color: #2196f3;
        }

        h3 {
          margin: 16px 0 0;
          font-size: 20px;
          font-weight: 500;
          color: rgba(0, 0, 0, 0.87);
        }

        .welcome-node-status {
          display: flex;
          align-items: center;
          gap: 6px;
          margin: 16px 0 0;
          color: #4caf50;
          font-size: 14px;
          font-weight: 500;

          .node-ready-icon {
            font-size: 18px;
            width: 18px;
            height: 18px;
          }
        }

        .welcome-body {
          margin: 12px 0 0;
          color: rgba(0, 0, 0, 0.6);
          font-size: 14px;
          line-height: 1.5;
          max-width: 400px;
        }
      }

      /* Wallet Table */
      .wallet-table-container {
        overflow-x: auto;
      }

      .wallet-table {
        width: 100%;

        th.mat-mdc-header-cell {
          font-weight: 600;
          color: rgba(0, 0, 0, 0.6);
          font-size: 12px;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        td.mat-mdc-cell {
          padding: 12px 16px;
        }

        tr.mat-mdc-row {
          cursor: pointer;
          transition: background-color 0.15s ease;

          &:hover {
            background-color: rgba(0, 0, 0, 0.04);
          }

          &.selected {
            background-color: rgba(33, 150, 243, 0.12);

            &:hover {
              background-color: rgba(33, 150, 243, 0.18);
            }
          }
        }

        .unloaded {
          color: rgba(0, 0, 0, 0.4);
        }

        .no-balance {
          color: rgba(0, 0, 0, 0.3);
        }

        /* Remote mode: last known (snapshot) balance of a closed wallet. */
        .snapshot-balance {
          color: rgba(0, 0, 0, 0.45);
        }

        /* Pocket column: narrow, badge-sized. */
        .pocket-cell,
        .pocket-header {
          white-space: nowrap;
          padding-right: 8px;
        }

        /* Pocket badge (remote groups): the compartment the wallet opens
           as, v30-badge family with a dropdown arrow. */
        .pocket-badge {
          display: inline-flex;
          align-items: center;
          padding: 1px 2px 1px 6px;
          border: none;
          border-radius: 4px;
          font-size: 11px;
          font-weight: 600;
          line-height: 1.4;
          vertical-align: middle;
          color: #1565c0;
          background: rgba(25, 118, 210, 0.1);
          cursor: pointer;

          &:disabled {
            opacity: 0.5;
            cursor: default;
          }

          .pocket-badge-arrow {
            font-size: 16px;
            width: 16px;
            height: 16px;
            margin-left: -1px;
          }
        }

        .pocket-item-role {
          font-weight: 500;
        }

        .pocket-item-balance {
          margin-left: 16px;
          font-size: 12px;
          font-variant-numeric: tabular-nums;
          color: rgba(0, 0, 0, 0.5);
        }

        .name-header {
          white-space: nowrap;
        }

        .balance-header {
          text-align: center !important;
          white-space: nowrap;
        }

        .balance-cell {
          text-align: right !important;
          font-family: monospace;
          white-space: nowrap;
        }

        .action-cell {
          text-align: right !important;
          width: 90px;
        }

        .action-button {
          font-size: 12px;
          line-height: 24px;
          min-width: 70px;
          width: 70px;
          padding: 0 8px;
          height: 28px;
        }

        .load-button {
          color: rgba(0, 0, 0, 0.6);
          border-color: rgba(0, 0, 0, 0.3);
        }

        .unload-button {
          color: rgba(0, 0, 0, 0.4);
          border-color: rgba(0, 0, 0, 0.2);
        }

        .encryption-header,
        .encryption-cell {
          text-align: center !important;
          width: 48px;
          min-width: 48px;
          max-width: 48px;
        }

        .encryption-cell {
          font-size: 0; /* Hide stray template text — .no-encryption opts back in */
        }

        .multisig-icon {
          font-size: 18px;
          width: 18px;
          height: 18px;
          vertical-align: text-bottom;
          margin-left: 6px;
          color: #9c27b0;
        }

        /* v30→v31 upgrade affordance: amber, compact, inline after the name. */
        .v30-badge {
          display: inline-block;
          margin-left: 6px;
          padding: 1px 6px;
          border-radius: 4px;
          font-size: 11px;
          font-weight: 600;
          line-height: 1.4;
          vertical-align: middle;
          color: #b26a00;
          background: rgba(255, 152, 0, 0.14);
        }

        .upgrade-badge {
          width: 28px;
          height: 28px;
          padding: 0;
          line-height: 28px;
          vertical-align: middle;
          margin-left: 4px;
          color: #ff9800;

          mat-icon {
            font-size: 18px;
            width: 18px;
            height: 18px;
          }
        }

        .encryption-icon {
          font-size: 20px;
          width: 20px;
          height: 20px;
          vertical-align: middle;

          &.wallet-lock-encrypted-locked {
            color: #4caf50;
          }

          &.wallet-lock-encrypted-unlocked {
            color: #ff9800;
          }

          &.wallet-lock-not-encrypted {
            color: rgba(0, 0, 0, 0.38);
          }

          &.wallet-lock-watch-only {
            color: #2196f3;
          }
        }

        .encryption-icon-action {
          cursor: pointer;
          opacity: 0.85;

          &:hover {
            opacity: 1;
          }
        }

        .no-encryption {
          color: rgba(0, 0, 0, 0.3);
          font-size: 14px; /* Reset from cell's font-size: 0 */
        }
      }

      /* Status badge */
      .status-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 12px;
        font-weight: 500;
        white-space: nowrap;

        .status-icon {
          font-size: 16px;
          width: 16px;
          height: 16px;
        }

        &.loaded {
          color: #4caf50;
        }

        &.unloaded {
          color: rgba(0, 0, 0, 0.4);
        }
      }

      /* Bottom Actions */
      .box-actions {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 16px 24px;
        border-top: 1px solid rgba(0, 0, 0, 0.08);
        background: rgba(0, 0, 0, 0.02);
        flex-wrap: wrap;
        gap: 12px;

        .left-actions {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;

          button mat-icon {
            margin-right: 4px;
          }
        }

        .right-actions {
          .primary-action-button {
            min-width: 140px;

            mat-icon {
              margin-right: 4px;
            }

            mat-spinner {
              display: inline-block;
              margin-right: 8px;
            }
          }
        }
      }

      .version-info {
        color: rgba(0, 0, 0, 0.54);
        font-size: 12px;
      }

      /* Responsive */
      @include bp.phone {
        .box-actions {
          flex-direction: column;
          align-items: stretch;

          .left-actions {
            justify-content: center;
          }

          .right-actions {
            display: flex;
            justify-content: center;

            .primary-action-button {
              flex: 1;
            }
          }
        }
      }

      :host-context(.dark-theme) {
        .wallet-select-container {
          background: #14171a;
        }

        /* Swap to the blue-wing logo variant so the dark navy wing is visible. */
        .logo-light {
          display: none;
        }

        .logo-dark {
          display: inline-block;
        }

        .wallet-selector-box {
          background: #1c2126;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
        }

        .box-header {
          border-bottom: 1px solid #2c343b;

          h2 {
            color: #d6dde3;
          }
        }

        .state-container {
          p {
            color: rgba(255, 255, 255, 0.6);
          }

          h3 {
            color: #d6dde3;
          }

          .connection-help {
            background: rgba(255, 255, 255, 0.04);

            p {
              color: rgba(255, 255, 255, 0.6);
            }

            ul {
              color: rgba(255, 255, 255, 0.6);
            }
          }
        }

        .welcome-state {
          h3 {
            color: #d6dde3;
          }

          .welcome-body {
            color: rgba(255, 255, 255, 0.6);
          }
        }

        .wallet-table {
          th.mat-mdc-header-cell {
            color: rgba(255, 255, 255, 0.6);
          }

          tr.mat-mdc-row {
            &:hover {
              background-color: rgba(255, 255, 255, 0.04);
            }
          }

          .unloaded {
            color: rgba(255, 255, 255, 0.4);
          }

          .no-balance {
            color: rgba(255, 255, 255, 0.4);
          }

          .snapshot-balance {
            color: rgba(255, 255, 255, 0.4);
          }

          .pocket-item-balance {
            color: rgba(255, 255, 255, 0.6);
          }

          .load-button {
            color: rgba(255, 255, 255, 0.6);
            border-color: #2c343b;
          }

          .unload-button {
            color: rgba(255, 255, 255, 0.4);
            border-color: #2c343b;
          }

          .encryption-icon.wallet-lock-not-encrypted {
            color: rgba(255, 255, 255, 0.38);
          }

          .no-encryption {
            color: rgba(255, 255, 255, 0.4);
          }
        }

        .status-badge.unloaded {
          color: rgba(255, 255, 255, 0.4);
        }

        .box-actions {
          border-top: 1px solid #2c343b;
          background: rgba(255, 255, 255, 0.02);
        }

        .version-info {
          color: rgba(255, 255, 255, 0.6);
        }
      }
    `,
  ],
})
export class WalletSelectComponent implements OnInit, OnDestroy {
  private readonly router = inject(Router);
  private readonly walletManager = inject(WalletManagerService);
  private readonly cookieAuth = inject(CookieAuthService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);
  private readonly i18n = inject(I18nService);
  private readonly appUpdateService = inject(AppUpdateService);
  private readonly walletUnlock = inject(WalletUnlockService);
  private readonly nodeService = inject(NodeService);
  private readonly btcxWallet = inject(BtcxWalletService);
  private readonly destroy$ = new Subject<void>();

  /** Remote (Electrum) mode: local wallet store, no Core-only affordances. */
  readonly isRemote = this.nodeService.isRemote;

  /** App version from backend */
  readonly appVersion = this.appUpdateService.currentVersion;

  // State signals
  isConnecting = signal(true);
  isLoading = signal(false);
  isOpening = signal(false);
  connectionError = signal<string | null>(null);
  wallets = signal<WalletSummary[]>([]);
  selectedWallet = signal<string | null>(null);

  /**
   * Per-wallet v31-upgrade need, cached from `needsV31Upgrade` (an RPC call —
   * never invoked from the template). Always empty in remote mode, where the
   * local BDK wallets already derive at the BTCX coin type.
   */
  private readonly upgradeNeeded = signal<Record<string, boolean>>({});

  // Computed: are we connected to the node?
  isConnected = computed(() => !this.isConnecting() && !this.connectionError());

  // Loading wallets tracking
  loadingWallets = new Set<string>();

  // Table columns
  /** Table columns — remote mode adds the pocket-badge column. */
  readonly displayedColumns = computed(() =>
    this.isRemote()
      ? ['status', 'name', 'pocket', 'balance', 'encryption', 'action']
      : ['status', 'name', 'balance', 'encryption', 'action']
  );

  ngOnInit(): void {
    // Subscribe to wallet changes (sync with toolbar)
    this.walletManager.walletsChanged$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      this.loadWallets();
    });

    this.checkConnection();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  async checkConnection(): Promise<void> {
    this.isConnecting.set(true);
    this.connectionError.set(null);

    // Remote (Electrum) mode: NO cookie/RPC — the wallet store is local.
    // This branch must run before any cookie access or the user would see
    // a spurious "Is Bitcoin Core running?" error.
    if (this.isRemote()) {
      try {
        await this.btcxWallet.initialize();
        if (!this.btcxWallet.hasElectrumServer()) {
          this.connectionError.set(this.i18n.get('electrum_no_server_configured'));
          this.isConnecting.set(false);
          return;
        }
        await this.loadWallets();
        this.isConnecting.set(false);
      } catch (err) {
        console.error('Remote wallet check failed:', err);
        this.connectionError.set(err instanceof Error ? err.message : `${err}`);
        this.isConnecting.set(false);
      }
      return;
    }

    // Check if we have RPC credentials
    if (!this.cookieAuth.isAuthenticated) {
      // Try to load credentials
      const success = await this.cookieAuth.loadCredentials();
      if (!success) {
        this.connectionError.set('No RPC credentials available. Is Bitcoin Core running?');
        this.isConnecting.set(false);
        return;
      }
    }

    // Try to load wallets
    try {
      await this.loadWallets();
      this.isConnecting.set(false);
    } catch (err) {
      console.error('Connection check failed:', err);
      const message = err instanceof Error ? err.message : 'Connection failed';
      this.connectionError.set(message);
      this.isConnecting.set(false);
    }
  }

  async loadWallets(): Promise<void> {
    this.isLoading.set(true);

    try {
      const summaries = await this.walletManager.getWalletSummaries();
      this.wallets.set(summaries);

      // Remote mode: the v30 badge and the group/role labels read the BDK
      // registry, so keep both views fresh.
      if (this.isRemote()) {
        await this.btcxWallet.refreshWallets();
        await this.btcxWallet.refreshGroups();
      }

      // Auto-select first loaded wallet
      if (!this.selectedWallet() && summaries.length > 0) {
        const firstLoaded = summaries.find(w => w.isLoaded);
        if (firstLoaded) {
          this.selectedWallet.set(firstLoaded.name);
        }
      }

      void this.refreshUpgradeFlags(summaries);
    } finally {
      this.isLoading.set(false);
    }
  }

  /**
   * Populate the upgrade-need cache for the listed wallets (one RPC each,
   * `needsV31Upgrade` is a no-op in remote mode). Runs off the render path so
   * the table paints immediately; the amber badge appears as answers arrive.
   */
  private async refreshUpgradeFlags(summaries: WalletSummary[]): Promise<void> {
    const entries = await Promise.all(
      summaries.map(async w => {
        try {
          return [w.name, await this.walletManager.needsV31Upgrade(w.name)] as const;
        } catch {
          return [w.name, false] as const;
        }
      })
    );
    this.upgradeNeeded.set(Object.fromEntries(entries));
  }

  /**
   * Whether the named row is a legacy v30 (coin-0') SINGLETON wallet —
   * remote rows are groups, and a real group carries the era on its pocket
   * labels instead of the row. Remote (BDK) mode only.
   */
  isV30(walletName: string): boolean {
    if (!this.isRemote()) return false;
    const group = this.btcxWallet.groups().find(g => g.group === walletName);
    return (
      !!group && group.compartments.length === 1 && group.compartments[0].policy.coinType === 0
    );
  }

  /** The pockets of a remote group row ([] off remote / unknown rows). */
  pocketsOf(walletName: string): BtcxCompartment[] {
    if (!this.isRemote()) return [];
    return this.btcxWallet.groups().find(g => g.group === walletName)?.compartments ?? [];
  }

  /**
   * The user's pocket pick per group (the Pocket column). Only a PENDING
   * choice lives here — while a pocket is open, the registry is the truth.
   */
  private readonly pocketChoice = signal<Record<string, string>>({});

  /**
   * The pocket the group opens as: the OPEN pocket while loaded, else the
   * user's pending pick, else the registry's last-selected member, else
   * the primary (current SegWit).
   */
  chosenPocket(walletName: string): string {
    const pockets = this.pocketsOf(walletName);
    if (pockets.length === 0) return walletName;
    const open = pockets.find(c => c.isOpen);
    if (open) return open.name;
    const picked = this.pocketChoice()[walletName];
    if (picked && pockets.some(c => c.name === picked)) return picked;
    return (pockets.find(c => c.isActive) ?? pockets[0]).name;
  }

  /** Display label of the group's chosen pocket (the dropdown trigger). */
  chosenPocketLabel(walletName: string): string {
    const chosen = this.chosenPocket(walletName);
    const pocket = this.pocketsOf(walletName).find(c => c.name === chosen);
    return pocket ? this.pocketRoleLabel(pocket) : '';
  }

  /**
   * Pick a pocket: while the group is LOADED this switches right away
   * (close + open, Core-load semantics); while unloaded it only arms what
   * the Load button will open.
   */
  async choosePocket(wallet: WalletSummary, pocket: BtcxCompartment): Promise<void> {
    this.pocketChoice.update(current => ({ ...current, [wallet.name]: pocket.name }));
    if (wallet.isLoaded && !pocket.isOpen) {
      await this.loadPocket(wallet, pocket);
    }
  }

  /** Display label of one pocket: role, plus the era tag ("SegWit · v30"). */
  pocketRoleLabel(c: BtcxCompartment): string {
    const role = this.i18n.get(
      c.policy.kind === 'bip86'
        ? 'mwallet_kind_taproot'
        : c.policy.kind === 'legacy'
          ? 'mwallet_kind_legacy'
          : 'mwallet_kind_segwit'
    );
    return c.policy.coinType === 0 ? `${role} · ${this.i18n.get('wallet_legacy_badge')}` : role;
  }

  /** Load one EXACT pocket of a remote group (the Load button's picker). */
  async loadPocket(wallet: WalletSummary, pocket: BtcxCompartment): Promise<void> {
    if (this.isWalletLoading(wallet.name)) return;
    this.loadingWallets.add(wallet.name);
    try {
      await this.walletManager.loadRemotePocket(pocket.name);
      this.selectedWallet.set(wallet.name);
      await this.loadWallets();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load wallet';
      this.snackBar.open(message, this.i18n.get('dismiss'), { duration: 5000 });
    } finally {
      this.loadingWallets.delete(wallet.name);
    }
  }

  /**
   * Whether the named wallet needs a v31 upgrade (cached; template-safe).
   * Core-managed mode only — remote (BDK) wallets materialize their
   * compartments in the background, there is nothing to offer.
   */
  needsUpgrade(walletName: string): boolean {
    if (this.isRemote()) return false;
    return this.upgradeNeeded()[walletName] === true;
  }

  /**
   * Last known balance (BTCX) of the group's CHOSEN pocket from its
   * selector snapshot — fills the balance column for non-open rows (never
   * a sum). Null when unknown (or off remote mode).
   */
  remoteBalance(walletName: string): number | null {
    if (!this.isRemote()) return null;
    const chosen = this.chosenPocket(walletName);
    const pocket = this.pocketsOf(walletName).find(c => c.name === chosen);
    return pocket?.balanceSat !== undefined ? pocket.balanceSat / 1e8 : null;
  }

  /**
   * Open the guided re-enter upgrade dialog for a wallet (Core-managed
   * mode; `needsUpgrade` never offers it in remote mode). On success the
   * wallet has been upgraded (badge clears) — reload the list.
   */
  openUpgradeDialog(wallet: WalletSummary, event: Event): void {
    event.stopPropagation();
    const data: UpgradeWalletDialogData = { walletName: wallet.name };
    this.dialog
      .open(UpgradeWalletDialogComponent, { data, width: '560px', disableClose: true })
      .afterClosed()
      .subscribe((upgraded: boolean | undefined) => {
        if (!upgraded) return;
        this.snackBar.open(this.i18n.get('wallet_upgrade_success'), this.i18n.get('dismiss'), {
          duration: 4000,
        });
        void this.loadWallets();
      });
  }

  retryConnection(): void {
    this.checkConnection();
  }

  selectRow(wallet: WalletSummary): void {
    this.selectedWallet.set(wallet.name);
  }

  isWalletLoading(walletName: string): boolean {
    return this.loadingWallets.has(walletName);
  }

  isWalletLocked(wallet: WalletSummary): boolean {
    return !!wallet.isEncrypted && (wallet.unlockedUntil ?? 0) === 0;
  }

  async onUnlockClick(wallet: WalletSummary, event: Event): Promise<void> {
    event.stopPropagation();
    if (await this.walletUnlock.promptAndUnlockSession(wallet.name)) {
      await this.activateUnlocked(wallet.name);
    }
  }

  /**
   * Remote: unlocking OPENS the runtime (one open wallet) — the unlocked
   * wallet IS the wallet now, so the active selection must follow or the
   * toolbar keeps naming the previous one. Core session-unlocks change
   * nothing about which wallet is active.
   */
  private async activateUnlocked(walletName: string): Promise<void> {
    await this.loadWallets();
    if (this.isRemote()) {
      try {
        this.walletManager.setActiveWallet(walletName);
      } catch (err) {
        console.error('Failed to activate unlocked wallet:', err);
      }
    }
  }

  async onLockClick(wallet: WalletSummary, event: Event): Promise<void> {
    event.stopPropagation();
    await this.walletUnlock.lockNow(wallet.name);
  }

  /**
   * Toggle wallet load/unload state
   */
  async toggleWalletLoad(wallet: WalletSummary, event: Event): Promise<void> {
    event.stopPropagation();
    if (this.isWalletLoading(wallet.name)) return;

    this.loadingWallets.add(wallet.name);

    try {
      if (wallet.isLoaded) {
        // Unload wallet
        await this.walletManager.unloadWallet(wallet.name);
        // Clear selection if we unloaded the selected wallet
        if (this.selectedWallet() === wallet.name) {
          this.selectedWallet.set(null);
        }
      } else if (this.pocketsOf(wallet.name).length > 1) {
        // Remote group: load exactly the pocket the Pocket column shows.
        await this.walletManager.loadRemotePocket(this.chosenPocket(wallet.name));
        this.selectedWallet.set(wallet.name);
      } else {
        // Load wallet
        await this.walletManager.loadWallet(wallet.name, true);
        this.selectedWallet.set(wallet.name);
      }
      await this.loadWallets();
    } catch (err) {
      if (err instanceof Error && err.message === WalletManagerService.WALLET_LOCKED) {
        // Locked btcx seed: route into the passphrase prompt, then retry.
        this.loadingWallets.delete(wallet.name);
        if (await this.walletUnlock.promptAndUnlockSession(wallet.name)) {
          this.selectedWallet.set(wallet.name);
          await this.activateUnlocked(wallet.name);
        }
        return;
      }
      const action = wallet.isLoaded ? 'unload' : 'load';
      const message = err instanceof Error ? err.message : `Failed to ${action} wallet`;
      this.snackBar.open(message, this.i18n.get('dismiss'), { duration: 5000 });
    } finally {
      this.loadingWallets.delete(wallet.name);
    }
  }

  async openWallet(): Promise<void> {
    const walletName = this.selectedWallet();
    if (!walletName) return;

    const wallet = this.wallets().find(w => w.name === walletName);
    if (!wallet) return;

    this.isOpening.set(true);

    try {
      // Load wallet if not loaded
      if (!wallet.isLoaded) {
        await this.walletManager.loadWallet(walletName, true);
      }

      // Set as active wallet
      this.walletManager.setActiveWallet(walletName);

      // Navigate to dashboard
      this.router.navigate(['/dashboard']);
    } catch (err) {
      if (err instanceof Error && err.message === WalletManagerService.WALLET_LOCKED) {
        // Locked btcx seed: prompt for the at-rest passphrase (the unlock
        // opens the runtime), then finish the open exactly as intended.
        this.isOpening.set(false);
        if (await this.walletUnlock.promptAndUnlockSession(walletName)) {
          await this.loadWallets();
          void this.openWallet();
        }
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to open wallet';
      this.snackBar.open(message, this.i18n.get('dismiss'), { duration: 5000 });
      this.isOpening.set(false);
    }
  }
}
