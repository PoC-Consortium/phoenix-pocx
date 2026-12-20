import {
  Component,
  inject,
  OnInit,
  OnDestroy,
  signal,
  DOCUMENT,
  NgZone,
  ChangeDetectionStrategy,
} from '@angular/core';
import { Subscription } from 'rxjs';
import { Router, RouterOutlet } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { BlockchainStateService } from './bitcoin/services/blockchain-state.service';
import { ElectronService } from './core/services/electron.service';
import { AppModeService } from './core/services/app-mode.service';
import { PlatformService } from './core/services/platform.service';
import { AppUpdateService } from './core/services/app-update.service';
import { ClockDriftService } from './core/services/clock-drift.service';
import { CookieAuthService } from './core/auth/cookie-auth.service';
import { BtcxWalletService } from './core/services/btcx-wallet.service';
import { MiningService } from './mining/services';
import { NodeService } from './node';
import { AggregatorService } from './aggregator/services/aggregator.service';
import { I18nService } from './core/i18n';
import { Store } from '@ngrx/store';
import { WalletActions } from './store/wallet/wallet.actions';
import { ConfirmDialogComponent } from './shared/components/confirm-dialog/confirm-dialog.component';

/**
 * Root app component - just a router outlet.
 * Layout (toolbar, sidenav) is handled by route-specific layout components:
 * - AuthLayoutComponent for auth routes (toolbar only)
 * - MainLayoutComponent for protected routes (sidenav + toolbar)
 *
 * Also initializes global state polling:
 * - BlockchainStateService starts polling on app init
 * - WalletService auto-starts when a wallet becomes active
 */
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, MatProgressSpinnerModule],
  template: `
    @if (isStartingNode()) {
      <div class="node-startup-overlay">
        <mat-spinner diameter="48"></mat-spinner>
        <span class="startup-text">Starting node...</span>
      </div>
    } @else {
      <router-outlet></router-outlet>
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: [
    `
      :host {
        display: block;
        /* Viewport height minus the Android status-bar padding on <body>.
           100vh fallback first; 100dvh where supported so mobile browser
           UI / system bars don't push the bottom navigation off-screen. */
        height: calc(100vh - var(--android-safe-top, 0px));
        height: calc(100dvh - var(--android-safe-top, 0px));
        overflow: hidden;
      }

      .node-startup-overlay {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        background: #eceff1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        z-index: 9999;
        color: rgba(0, 0, 0, 0.87);
      }

      .startup-text {
        margin-top: 16px;
        font-size: 16px;
        color: rgba(0, 0, 0, 0.6);
      }

      :host-context(.dark-theme) {
        .node-startup-overlay {
          background: #1c2126;
          color: #d6dde3;
        }

        .startup-text {
          color: rgba(255, 255, 255, 0.6);
        }
      }
    `,
  ],
})
export class AppComponent implements OnInit, OnDestroy {
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly blockchainState = inject(BlockchainStateService);
  private readonly electronService = inject(ElectronService);
  private readonly appModeService = inject(AppModeService);
  private readonly platformService = inject(PlatformService);
  private readonly appUpdateService = inject(AppUpdateService);
  private readonly clockDriftService = inject(ClockDriftService);
  private readonly cookieAuth = inject(CookieAuthService);
  private readonly btcxWallet = inject(BtcxWalletService);
  private readonly dialog = inject(MatDialog);
  private readonly miningService = inject(MiningService);
  private readonly nodeService = inject(NodeService);
  private readonly aggregatorService = inject(AggregatorService);
  private readonly i18n = inject(I18nService);
  private readonly store = inject(Store);

  private readonly ngZone = inject(NgZone);
  private closeUnlisten: (() => void) | null = null;
  private nodeStatusInterval: ReturnType<typeof setInterval> | null = null;
  private updateDialogSubscription: Subscription | null = null;

  /** Signal to show node startup overlay */
  readonly isStartingNode = signal(false);

  ngOnInit(): void {
    // Reset wallet store when node starts to clear stale network-specific data
    this.nodeService.nodeStarting$.subscribe(() => {
      this.store.dispatch(WalletActions.resetState());
    });

    // Start blockchain state polling - runs continuously for all components
    this.blockchainState.startPolling();

    // Add platform class to body for platform-specific styling (e.g., Android safe area)
    this.initPlatformClass();

    // Landing route per mode: mining-only lands on /miner; mobile mode
    // lands on /wallet (mining stays one tab away — its auto-start runs
    // app-level in initNodeService, not from the mining page).
    // Wallet-only mode has no miner: everything lands on /wallet.
    if (this.appModeService.isWalletOnly()) {
      if (!this.router.url.startsWith('/wallet')) {
        this.router.navigate(['/wallet']);
      }
    } else if (this.appModeService.isMiningOnly() || this.appModeService.isMobileMode()) {
      // Only redirect if we're not already on an allowed route
      const currentUrl = this.router.url;
      if (
        !currentUrl.startsWith('/miner') &&
        !currentUrl.startsWith('/node') &&
        !currentUrl.startsWith('/wallet')
      ) {
        this.router.navigate([this.appModeService.isMobileMode() ? '/wallet' : '/miner']);
      }
    }

    // Show the startup overlay by default on desktop so we don't briefly
    // render the wallet selector (which would try to connect and show a
    // spurious error) while NodeService is still initializing. initNodeService
    // clears it once it knows whether it needs to auto-start the node.
    if (
      this.electronService.isDesktop &&
      !this.appModeService.isMiningOnly() &&
      !this.appModeService.isMobileMode() &&
      !this.appModeService.isWalletOnly()
    ) {
      this.isStartingNode.set(true);
    }

    this.initNodeService();

    // Initialize update checking service
    this.appUpdateService.initialize();

    // Initialize clock-drift polling (silent NTP checks every hour)
    this.clockDriftService.initialize();

    // Subscribe to menu:check-update events to show update dialog (works even when logged out)
    this.updateDialogSubscription = this.appUpdateService.showUpdateDialog$.subscribe(() => {
      this.showUpdateDialog();
    });

    // Set up window close handler (Tauri only)
    this.initCloseHandler();
  }

  ngOnDestroy(): void {
    // Clean up close handler listener
    if (this.closeUnlisten) {
      this.closeUnlisten();
      this.closeUnlisten = null;
    }

    // Clean up node status polling
    if (this.nodeStatusInterval) {
      clearInterval(this.nodeStatusInterval);
      this.nodeStatusInterval = null;
    }

    // Clean up update dialog subscription
    if (this.updateDialogSubscription) {
      this.updateDialogSubscription.unsubscribe();
      this.updateDialogSubscription = null;
    }

    this.clockDriftService.destroy();
  }

  /**
   * Add platform-specific class to body for CSS targeting.
   * Adds 'platform-android' / 'platform-ios' on mobile for safe area
   * inset handling.
   */
  private async initPlatformClass(): Promise<void> {
    await this.platformService.initialize();
    if (this.platformService.isAndroid) {
      this.document.body.classList.add('platform-android');
    }
    if (this.platformService.isIos) {
      this.document.body.classList.add('platform-ios');
    }
  }

  /**
   * Auto-start the managed node when configured, then kick off aggregator/
   * mining auto-start and periodic status polling.
   *
   * Short-circuits on first launch (no config) so the overlay clears and the
   * guard's redirect to /node/setup can render without waiting for an RPC
   * timeout. NodeService is already initialized via APP_INITIALIZER by the
   * time we get here.
   */
  private async initNodeService(): Promise<void> {
    if (!this.electronService.isDesktop) {
      // Pure web / non-Tauri environments: no mining or aggregator backend.
      return;
    }

    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const configExists = await invoke<boolean>('is_first_launch_complete');

      // Node setup only applies to full-wallet launches where the user
      // configured a managed node. Mining-only (including Android) has no
      // node_config.json by design, so `configExists` is false there — we
      // skip the managed-node start but still reach the auto-start calls
      // below.
      if (configExists) {
        const shouldStartManagedNode =
          this.nodeService.isManaged() &&
          this.nodeService.isInstalled() &&
          !this.appModeService.isMiningOnly() &&
          !this.appModeService.isWalletOnly();

        if (shouldStartManagedNode) {
          await this.nodeService.ensureNodeReadyAndAuthenticated(() =>
            this.cookieAuth.refreshCredentials()
          );
        }

        // Remote (Electrum) mode: no node to start — bring up the local
        // wallet stack instead (sync-event listeners + status/config), so
        // the event-driven chain/wallet state services get their signal.
        // Skipped in the Android mining-only flavor: the wallet backend
        // isn't compiled there, so btcx_wallet_* commands are absent.
        if (this.nodeService.isRemote() && this.appModeService.hasWalletBackend()) {
          await this.btcxWallet.initialize();
        }
      }
    } catch (err) {
      console.error('Error during node startup:', err);
    } finally {
      this.isStartingNode.set(false);
    }

    // Auto-start runs on every Tauri launch that HAS the mining backend
    // enabled for this mode: hybrid (default desktop), mining-only, and the
    // full mobile flavor. Wallet-only NEVER mines — on Android the commands
    // are absent, and on desktop `--wallet-only` they are compiled in but must
    // stay dormant (no background miner in a wallet-only session). `miningEnabled`
    // captures both. Each service still has its own guards (missing config,
    // no chains/drives, node-not-ready) so the calls no-op safely otherwise.
    if (this.appModeService.miningEnabled()) {
      this.aggregatorService
        .autoStart()
        .catch(err => console.error('Aggregator auto-start failed:', err));

      this.miningService
        .autoStartMining()
        .catch(err => console.error('Mining auto-start failed:', err));
    }

    // Start periodic status refresh (every 30 seconds). Remote mode has no
    // local node process to watch — its connectivity rides the
    // `btcx-wallet:sync` events instead.
    if (!this.nodeService.isRemote()) {
      this.nodeStatusInterval = setInterval(async () => {
        try {
          await this.nodeService.refreshNodeStatus();
        } catch {
          // Silently ignore status refresh errors
        }
      }, 30000);
    }
  }

  /**
   * Initialize window close handler to warn user if mining/plotting is active.
   * Only active in Tauri desktop environment.
   */
  private async initCloseHandler(): Promise<void> {
    if (!this.electronService.isDesktop) {
      return;
    }

    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const currentWindow = getCurrentWindow();

      const { invoke } = await import('@tauri-apps/api/core');

      this.closeUnlisten = await currentWindow.onCloseRequested(async event => {
        const miningActive = this.miningService.minerRunning();
        const plottingActive =
          this.miningService.plotterUIState() === 'plotting' ||
          this.miningService.plotterUIState() === 'stopping';
        const aggregatorActive = this.aggregatorService.isRunning();
        const nodeRunning = this.nodeService.isManaged() && this.nodeService.isRunning();
        const isMiningOnly = this.appModeService.isMiningOnly();

        // If nothing active and node not running, just exit
        if (!miningActive && !plottingActive && !aggregatorActive && !nodeRunning) {
          await invoke('exit_app');
          return;
        }

        // Prevent immediate close to show confirmation/shutdown dialog
        event.preventDefault();

        // If only node needs to be stopped (no mining/plotting/aggregator):
        // - In mining-only mode: just exit without touching the node (we didn't start it)
        // - In wallet mode: ask user what to do
        if (!miningActive && !plottingActive && !aggregatorActive && nodeRunning) {
          if (isMiningOnly) {
            // Mining-only mode doesn't manage the node lifecycle - just exit
            await invoke('exit_app');
          } else {
            await this.showKeepNodeRunningDialog();
          }
          return;
        }

        // Mining, plotting, or aggregator is active - show confirmation dialog
        const activities: string[] = [];
        if (miningActive) activities.push(this.i18n.get('mining') || 'Mining');
        if (plottingActive) activities.push(this.i18n.get('plotting') || 'Plotting');
        if (aggregatorActive) activities.push(this.i18n.get('aggregator') || 'Aggregator');

        const activityMessage = `${activities.join(', ')} ${activities.length > 1 ? 'are' : 'is'} active.`;

        const message = `${activityMessage}\n\n${this.i18n.get('exit_confirm_message')}`;

        // Show confirmation dialog
        const dialogRef = this.dialog.open(ConfirmDialogComponent, {
          width: '420px',
          data: {
            title: this.i18n.get('exit_confirm_title'),
            message,
            confirmText: this.i18n.get('exit_anyway'),
            cancelText: this.i18n.get('cancel'),
            type: 'warning',
          },
        });

        dialogRef.afterClosed().subscribe(async (confirmed: boolean) => {
          if (confirmed) {
            // If node is running, ask user if they want to keep it running
            if (nodeRunning) {
              await this.showKeepNodeRunningDialog();
            } else {
              const { invoke } = await import('@tauri-apps/api/core');
              await invoke('exit_app');
            }
          }
        });
      });
    } catch (error) {
      console.error('Failed to initialize close handler:', error);
    }
  }

  /**
   * Show a dialog asking the user if they want to keep the node running in background.
   */
  private async showKeepNodeRunningDialog(): Promise<void> {
    const dialogRef = this.dialog.open(ConfirmDialogComponent, {
      width: '420px',
      data: {
        title: this.i18n.get('exit_node_running_title') || 'Node Running',
        message:
          this.i18n.get('exit_node_running_message') ||
          'The Bitcoin node is currently running. Would you like to keep it running in the background or shut it down?',
        confirmText: this.i18n.get('shut_down_node') || 'Shut Down Node',
        cancelText: this.i18n.get('keep_running') || 'Keep Running',
        type: 'info',
      },
    });

    dialogRef.afterClosed().subscribe(async (shutDown: boolean) => {
      if (shutDown) {
        await this.showNodeShutdownDialog();
      } else {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('exit_app');
      }
    });
  }

  /**
   * Show a dialog while waiting for the node to shut down gracefully.
   * Like bitcoin-qt, we wait for the node to fully stop before exiting.
   */
  private async showNodeShutdownDialog(): Promise<void> {
    // Show non-closeable dialog with spinner
    const dialogRef = this.dialog.open(ConfirmDialogComponent, {
      width: '380px',
      disableClose: true,
      data: {
        title: this.i18n.get('node_shutting_down_title') || 'Shutting Down',
        message:
          this.i18n.get('node_shutting_down_message') ||
          'Please wait while the node shuts down safely...',
        showSpinner: true,
        hideActions: true,
        type: 'info',
      },
    });

    try {
      await this.nodeService.stopNodeGracefully();
      await this.waitForNodeToStop();
    } catch (err) {
      console.error('Error during node shutdown:', err);
    } finally {
      dialogRef.close();
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('exit_app');
    }
  }

  /**
   * Poll until the node process is no longer running.
   * Returns when node has stopped or after max attempts.
   */
  private async waitForNodeToStop(): Promise<void> {
    const maxAttempts = 120; // 60 seconds max (120 * 500ms)
    let attempts = 0;

    while (attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 500));

      const isRunning = await this.nodeService.isNodeRunning();
      if (!isRunning) {
        return;
      }

      attempts++;
    }
  }

  /**
   * Show the update dialog (triggered from Help menu).
   * Works even when logged out.
   */
  private async showUpdateDialog(): Promise<void> {
    const updateInfo = this.appUpdateService.updateInfo();
    if (!updateInfo) {
      return;
    }

    const { UpdateDialogComponent } =
      await import('./shared/components/update-dialog/update-dialog.component');

    this.ngZone.run(() => {
      const dialogRef = this.dialog.open(UpdateDialogComponent, {
        data: updateInfo,
        disableClose: false,
        autoFocus: false,
      });

      dialogRef.afterClosed().subscribe((result: { dismissed?: boolean } | null) => {
        if (result?.dismissed) {
          this.appUpdateService.dismissUpdate();
        }
      });
    });
  }
}
