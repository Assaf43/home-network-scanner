import {
  ChangeDetectionStrategy,
  Component,
  DOCUMENT,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  viewChild,
} from '@angular/core';

import { ClockService } from '../core/clock.service';
import { FocusService, focusIsLost } from '../core/focus.service';
import { NetworkService } from '../core/network.service';
import { networkView } from '../core/network-view';
import { relativeTime } from '../core/relative-time';
import { formatTimeOfDay } from '../core/time-of-day';
import { formatPing, formatSpeed } from '../core/speed-format';
import { SettingsMenuComponent } from '../settings/settings-menu.component';
import { IconComponent } from '../ui/icon.component';

/**
 * How long a failed speed test stays in the header (unless a new run starts first).
 * The status hides at the first clock tick at or after 30 s, so it is visible for 30 to 35 s.
 */
export const SPEED_ERROR_VISIBLE_SECONDS = 30;

@Component({
  selector: 'app-header',
  imports: [IconComponent, SettingsMenuComponent],
  templateUrl: './header.component.html',
  styleUrl: './header.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HeaderComponent {
  protected readonly network = inject(NetworkService);

  private readonly now = inject(ClockService).now;
  private readonly focus = inject(FocusService);
  private readonly rescanButton = viewChild.required<ElementRef<HTMLButtonElement>>('rescanButton');

  constructor() {
    const injector = inject(Injector);
    const doc = inject(DOCUMENT);
    // After the question dialog or the banner's confirmation closed (FocusService), focus goes to
    // Rescan Network once the button is enabled, unless the user has put focus somewhere since.
    // A button found disabled at render time (a scan started meanwhile) keeps the request
    // pending; the effect runs again when the scan ends.
    effect(() => {
      if (!this.focus.rescanWanted() || this.network.scanning()) return;
      afterNextRender(
        () => {
          const button = this.rescanButton().nativeElement;
          if (button.disabled) return;
          this.focus.clearRescan();
          if (focusIsLost(doc)) button.focus();
        },
        { injector },
      );
    });
  }

  /** Home kept while the router does not answer (never outside: the service sets it at home only). */
  protected readonly silent = computed(
    () => this.network.routerSilent() && this.network.connected() && !this.network.outside() && !this.network.asking(),
  );

  protected readonly pill = computed<{
    text: string;
    kind: 'ok' | 'bad' | 'info' | 'mute' | 'out' | 'silent';
    dot: boolean;
  }>(
    () => {
      if (this.network.manualScanning()) return { text: 'Scanning…', kind: 'info', dot: false };
      if (!this.network.connected()) return { text: 'Disconnected', kind: 'bad', dot: false };
      if (this.network.outside()) return { text: 'Outside · not saved', kind: 'out', dot: false };
      if (this.network.asking()) return { text: 'Waiting', kind: 'mute', dot: false };
      if (this.silent()) return { text: 'Router silent', kind: 'silent', dot: false };
      if (!this.network.snapshot()) {
        return this.network.error() !== null
          ? { text: 'Scan failed', kind: 'bad', dot: false }
          : { text: 'Connecting…', kind: 'mute', dot: false };
      }
      return { text: 'Connected', kind: 'ok', dot: true };
    },
  );

  private readonly updatedText = computed(() => {
    const at = this.network.lastUpdated();
    return at === null ? '—' : relativeTime(this.now(), at);
  });

  protected readonly statusLine = computed(() => {
    const secs = this.network.autoScanSeconds;
    if (!this.network.connected()) {
      return this.network.lastUpdated() === null
        ? `No network connection · retrying every ${secs} s`
        : `Last updated ${this.updatedText()} · retrying every ${secs} s`;
    }
    if (this.network.outside()) {
      // Outside nothing scans by itself; there may be no Outside snapshot yet.
      const snapshot = this.network.snapshot();
      return snapshot
        ? `Scanned once at ${formatTimeOfDay(snapshot.takenAt)} · no automatic scanning here`
        : 'Not scanned yet · no automatic scanning here';
    }
    if (this.network.asking()) return 'Nothing is scanned until you choose';
    if (this.silent()) return `Router not answering · keeping the last view · checking again every ${secs} s`;
    // With the ISP router's network scanned too (see `networkView`).
    const two = networkView(this.network.snapshot(), this.network.outside()).kind === 'two';
    return `Scanning ${two ? '2 networks ' : ''}every ${secs} s · Last updated ${this.updatedText()}`;
  });

  /** Replaces the status line while a scan error is shown. Outside nothing retries by itself. */
  protected readonly errorLine = computed(() => {
    const retry = this.network.outside()
      ? 'press Rescan to try again'
      : `retrying every ${this.network.autoScanSeconds} s`;
    return this.network.lastUpdated() === null
      ? `Scan failed · ${retry}`
      : `Scan failed · Last updated ${this.updatedText()} · ${retry}`;
  });

  protected readonly publicIp = computed(() => {
    const snapshot = this.network.snapshot();
    if (!snapshot) return { value: '—', suffix: '', changed: false };
    const { ip, changedSinceLast } = snapshot.publicIp;
    // While disconnected the value is stale, so it carries no changed/unchanged status; outside
    // there is nothing to compare with.
    const showStatus = ip !== null && this.network.connected() && !this.network.outside();
    return {
      value: ip ?? 'Unknown',
      suffix: showStatus ? ` · ${changedSinceLast ? 'changed' : 'unchanged'}` : '',
      changed: showStatus && changedSinceLast,
    };
  });

  /** What the speed area shows. A failure counts only for a short while after it happened. */
  protected readonly speedView = computed<
    | { state: 'result'; downSuffix: string; down: string; upSuffix: string; up: string }
    | { state: 'status'; value: string; soft: boolean; warn: boolean; message: string | null }
  >(() => {
    if (this.network.speedTesting()) {
      return { state: 'status', value: 'Measuring…', soft: true, warn: false, message: null };
    }
    const failure = this.network.speedFailure();
    if (failure && this.now() - failure.at < SPEED_ERROR_VISIBLE_SECONDS) {
      return {
        state: 'status',
        value: failure.kind === 'limited' ? 'Limited · try again later' : 'Failed · try again',
        soft: false,
        warn: true,
        message: failure.message,
      };
    }
    // No home result behind the question of a network the app does not know.
    if (this.network.asking()) {
      return { state: 'status', value: '—', soft: true, warn: false, message: null };
    }
    // Outside only a run of this look is shown; the home result is not.
    const outside = this.network.outside();
    const speed = outside ? this.network.outsideSpeed() : this.network.speed();
    if (!speed) {
      const value = outside ? 'Not tested here' : 'Not tested yet';
      return { state: 'status', value, soft: true, warn: false, message: null };
    }
    return {
      state: 'result',
      downSuffix: ` · tested ${relativeTime(this.now(), speed.takenAt)}`,
      down: formatSpeed(speed.downMbps),
      upSuffix: ` · ${formatPing(speed.pingMs)}`,
      up: formatSpeed(speed.upMbps),
    };
  });

  /** Full text for the permanent live region: the failure message while it is visible. */
  protected readonly speedAnnouncement = computed(() => {
    const view = this.speedView();
    return view.state === 'status' ? (view.message ?? '') : '';
  });

  protected rescan(): void {
    void this.network.scan({ manual: true });
  }

  protected runSpeedTest(): void {
    void this.network.runSpeedTest();
  }
}
