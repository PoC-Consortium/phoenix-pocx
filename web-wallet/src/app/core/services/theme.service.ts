import { Injectable, inject, signal, DOCUMENT } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { selectTheme } from '../../store/settings/settings.selectors';
import { Theme } from '../../store/settings/settings.state';

/** Class toggled on <body>; `styles/_theme.scss` paints `.dark-theme` and every
 *  component carries its own `:host-context(.dark-theme)` overrides. Placed on
 *  <body> (not app-root) so CDK overlays — dialogs, menus, tooltips — inherit it. */
const DARK_CLASS = 'dark-theme';

/** Must match SettingsEffects' STORAGE_KEY. Read directly so the persisted
 *  choice can be painted at construction, before the NgRx store hydrates from
 *  localStorage (otherwise a dark-mode user gets a brief light flash on load). */
const SETTINGS_STORAGE_KEY = 'phoenix_pocx_settings';

/**
 * Applies the Light / Dark / System theme preference.
 *
 * `system` follows the OS `prefers-color-scheme` and repaints live when the OS
 * switches. The chosen mode is persisted as part of the settings slice (NgRx →
 * localStorage); this service is the one place that turns that choice into the
 * `.dark-theme` body class.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly document = inject(DOCUMENT);
  private readonly store = inject(Store);

  private readonly media = this.document.defaultView?.matchMedia?.(
    '(prefers-color-scheme: dark)'
  );

  /** The user's chosen mode. */
  private readonly _theme = signal<Theme>(this.readPersistedTheme());
  readonly theme = this._theme.asReadonly();

  /** The scheme actually painted (system resolved to a concrete light/dark). */
  private readonly _isDark = signal<boolean>(false);
  readonly isDark = this._isDark.asReadonly();

  constructor() {
    // Flash-free first paint: apply the persisted choice synchronously.
    this.apply(this._theme());

    // Repaint when the OS scheme changes, but only while following the system.
    this.media?.addEventListener?.('change', () => {
      if (this._theme() === 'system') this.apply('system');
    });

    // Follow the live setting once the store is hydrated / whenever it changes.
    this.store
      .select(selectTheme)
      .pipe(takeUntilDestroyed())
      .subscribe(theme => {
        if (!theme) return;
        this._theme.set(theme);
        this.apply(theme);
      });
  }

  private readPersistedTheme(): Theme {
    try {
      const raw = this.document.defaultView?.localStorage?.getItem(SETTINGS_STORAGE_KEY);
      const theme = raw ? (JSON.parse(raw) as { theme?: Theme }).theme : undefined;
      return theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';
    } catch {
      return 'system';
    }
  }

  private resolveDark(theme: Theme): boolean {
    if (theme === 'system') return this.media?.matches ?? false;
    return theme === 'dark';
  }

  private apply(theme: Theme): void {
    const dark = this.resolveDark(theme);
    this._isDark.set(dark);
    this.document.body.classList.toggle(DARK_CLASS, dark);
  }
}
