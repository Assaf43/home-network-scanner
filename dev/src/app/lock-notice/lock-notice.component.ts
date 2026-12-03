import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { FocusService } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { SettingsOpenerService } from '../settings/settings-opener.service';
import { IconComponent } from '../ui/icon.component';

/**
 * The amber line under the header while the lock is switched on but Windows cannot confirm the
 * owner, so the app opened without it. The shell decides when it is rendered
 * (`NetworkService.lockNotice`). Its text never changes while it is shown, so the status region is
 * announced once.
 */
@Component({
  selector: 'app-lock-notice',
  imports: [IconComponent],
  template: `
    <div class="banner" role="status">
      <app-icon name="alert" />
      <span class="txt"
        ><b>The lock is on, but Windows cannot confirm it is you on this PC.</b> The app opened without the lock.
        <small>Set up a PIN, fingerprint or face in Windows sign-in options, or switch the lock off.</small></span
      >
      <button type="button" class="btn ghost sm" (click)="openSettings()"><app-icon name="gear" />Open Settings</button>
      <button type="button" class="x" aria-label="Hide until the next start" title="Hide until the next start" (click)="hide()">×</button>
    </div>
  `,
  styleUrl: './lock-notice.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LockNoticeComponent {
  private readonly network = inject(NetworkService);
  private readonly settings = inject(SettingsOpenerService);
  private readonly focus = inject(FocusService);

  protected openSettings(): void {
    this.settings.requestOpen();
  }

  protected hide(): void {
    this.network.hideLockNotice();
    // The × goes away with the notice: focus goes to Rescan Network rather than nowhere.
    this.focus.requestRescan();
  }
}
