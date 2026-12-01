import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';

import { ClockService } from '../core/clock.service';
import { iconFor } from '../core/device-label';
import { Device, HostInfo, NetworkInfo, Place } from '../core/models';
import { NetworkService } from '../core/network.service';
import { adapterKindText, isExtenderGuess, ispRouterMaker, networkView, subnetText } from '../core/network-view';
import { present } from '../core/text';
import { relativeTime } from '../core/relative-time';
import { SelectionService } from '../core/selection.service';
import { orderDevices, outsideLabel, safeLabel } from '../topology/device-order';
import { IconComponent, IconName } from '../ui/icon.component';
import { DeviceFilter, counts, filterDevices, filterOffline, offlineAsDevice } from './device-filter';
import { formatDateTime } from './format-date-time';
import { RowActionsComponent } from './row-actions.component';

interface Row {
  device: Device;
  mac: string;
  label: string;
  icon: IconName;
  subtitle: string;
  /** The subtitle's tooltip: the subtitle itself, or today's subtitle (the maker) behind a role subtitle. */
  subtitleTitle: string;
  firstSeen: string;
  firstSeenTitle: string;
  lastSeen: string;
  lastSeenTitle: string;
  /** Two-network view only: the network chip (violet `isp` or `accent`); null otherwise. */
  net: { text: string; cls: 'isp' | 'accent' } | null;
  /** Two-network view only: the ISP router (`ISP ROUTER` badge). */
  ispRouter: boolean;
  /** Two-network view only: the `EXTENDER?` guess (badge, mesh icon, subtitle). */
  guess: boolean;
}

/** A row of a device connected now: it may be new (never outside, never an offline row). */
interface CurrentRow extends Row {
  isNew: boolean;
}

const FILTER_PILLS: ReadonlyArray<{ key: DeviceFilter; text: string }> = [
  { key: 'all', text: 'All' },
  { key: 'known', text: 'Known' },
  { key: 'new', text: 'New' },
  { key: 'private', text: 'Private MAC' },
  { key: 'offline', text: 'Offline' },
];

const PRIVATE_SUBTITLE = 'Randomized address · vendor hidden';

/** What the row says under the label. A private MAC never shows a vendor. */
function subtitleFor(d: Device, label: string): string {
  const vendor = d.randomizedMac ? '' : (d.vendor?.trim() ?? '');
  if (d.isGateway) return vendor && vendor !== label ? vendor : 'Router';
  if (d.randomizedMac) return PRIVATE_SUBTITLE;
  if (d.name?.trim()) return vendor || 'Vendor unknown';
  return 'Not named yet';
}

/** The router first, then this PC, known devices by IP and new devices by IP (as the topology). */
function tableOrder(devices: readonly Device[]): Device[] {
  return [...orderDevices(devices.filter((d) => d.isGateway)), ...orderDevices(devices.filter((d) => !d.isGateway))];
}

/**
 * Two networks: the ISP router, the ISP network's devices, then the home network as `tableOrder`
 * (main router, this PC, the rest); the existing order rule inside each group.
 */
function twoNetworkOrder(devices: readonly Device[], upstream: NetworkInfo): Device[] {
  const onUpstream = (d: Device) => d.network === upstream.id && !d.isGateway;
  return [
    ...orderDevices(devices.filter((d) => d.isUpstreamRouter)),
    ...orderDevices(devices.filter((d) => !d.isUpstreamRouter && onUpstream(d))),
    ...tableOrder(devices.filter((d) => !d.isUpstreamRouter && !onUpstream(d))),
  ];
}

const GUESS_SUBTITLE = 'Same maker as the ISP router · likely its range extender';

/**
 * The subtitle in the two-network view. The main router's and this PC's role subtitles, and the
 * `EXTENDER?` guess subtitle, show whether or not the device is named; the ISP router's
 * "ISP router" only when it has no name (a named one keeps today's rule). Null: today's subtitle.
 */
function twoNetworkSubtitle(d: Device, guess: boolean, host: HostInfo): string | null {
  if (d.isUpstreamRouter) return present(d.name) === null ? 'ISP router' : null;
  const upstreamIp = present(d.upstreamIp);
  if (d.isGateway && upstreamIp) return `Main router · also ${upstreamIp} on the ISP network`;
  const second = host.secondAdapter;
  if (d.isThisPc && second) {
    return `${adapterKindText(host.connection)} to the main router · ${adapterKindText(second.connection)} on the ISP network`;
  }
  return guess ? GUESS_SUBTITLE : null;
}

/** The Devices panel of the dashboard: search, filters, the table and each row's actions. */
@Component({
  selector: 'app-device-table',
  imports: [IconComponent, RowActionsComponent],
  templateUrl: './device-table.component.html',
  styleUrl: './device-table.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeviceTableComponent {
  private readonly network = inject(NetworkService);
  private readonly now = inject(ClockService).now;
  private readonly selection = inject(SelectionService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly pills = FILTER_PILLS;
  protected readonly skeletons = [0, 1, 2];
  protected readonly filter = signal<DeviceFilter>('all');
  protected readonly query = signal('');
  protected readonly selectedMac = this.selection.selectedMac;
  protected readonly offline = computed(() => !this.network.connected());
  /** Skeleton rows only while the first scan is still pending: a failed one (error set) is not loading. */
  protected readonly loading = computed(
    () => this.network.connected() && this.network.snapshot() === null && this.network.error() === null,
  );
  /** Offline with a snapshot: the last known devices stay, dimmed, with a note. */
  protected readonly stale = computed(() => this.offline() && this.network.snapshot() !== null);

  /**
   * An Outside look: four columns, no filter pills, no offline group, nothing new, only Ping.
   * Nothing is remembered there, so the labels never use a name (`outsideLabel`).
   */
  protected readonly outside = this.network.outside;

  /** One network (as always), two networks, or the dashed ISP router (the table as with one). */
  private readonly view = computed(() => networkView(this.network.snapshot(), this.network.outside()));

  /** The two-network view: the networks by id, the ISP network and its router's maker; null otherwise. */
  private readonly twoNets = computed(() => {
    const view = this.view();
    if (view.kind !== 'two') return null;
    const snapshot = this.network.snapshot();
    const devices = snapshot?.devices ?? [];
    const router = devices.find((d) => d.isUpstreamRouter) ?? null;
    return {
      upstream: view.upstream,
      byId: new Map((snapshot?.networks ?? []).map((n) => [n.id, n])),
      routerMaker: ispRouterMaker(router, view.upstream),
      host: snapshot!.host,
    };
  });

  /** The two-network table: a Network column after Device, and no First seen column. */
  protected readonly two = computed(() => this.twoNets() !== null);

  /** The chip text of a device's network (searchable), in the two-network view only. */
  private readonly chipText = computed(() => {
    const nets = this.twoNets();
    if (!nets) return undefined;
    return (d: Device) => {
      const n = nets.byId.get(d.network);
      return n ? subnetText(n.subnet) : null;
    };
  });

  private readonly devices = computed(() => {
    const devices = this.network.snapshot()?.devices ?? [];
    const nets = this.twoNets();
    return nets ? twoNetworkOrder(devices, nets.upstream) : tableOrder(devices);
  });
  /** Remembered devices that are not connected now, in the order the backend sent (newest first). */
  private readonly offlineDevices = computed(() =>
    this.outside() ? [] : (this.network.snapshot()?.offlineDevices ?? []).map(offlineAsDevice),
  );
  protected readonly counts = computed(() => counts(this.devices(), this.offlineDevices()));
  protected readonly hasSnapshot = computed(() => this.network.snapshot() !== null);
  /** Outside there are no filter pills, so a filter picked at home must not hide anything. */
  private readonly activeFilter = computed<DeviceFilter>(() => (this.outside() ? 'all' : this.filter()));
  protected readonly columns = computed(() => (this.outside() ? 4 : 6));

  private readonly visible = computed(() =>
    filterDevices(this.devices(), this.activeFilter(), this.query(), this.chipText()),
  );
  private readonly visibleOffline = computed(() =>
    filterOffline(this.offlineDevices(), this.activeFilter(), this.query(), this.chipText()),
  );

  /** `remembered`: an offline row (no ISP router badge, no guess: it is not on the network now). */
  private toRow(d: Device, now: number, remembered = false): Row {
    const outside = this.outside();
    const label = outside ? outsideLabel(d) : safeLabel(d);
    const firstSeen = relativeTime(now, d.firstSeen);
    const subtitle = outside ? (d.randomizedMac ? PRIVATE_SUBTITLE : 'Seen in this look only') : subtitleFor(d, label);
    const row: Row = {
      device: d,
      mac: d.mac,
      label,
      icon: iconFor(d),
      subtitle,
      subtitleTitle: subtitle,
      firstSeen,
      firstSeenTitle: formatDateTime(d.firstSeen),
      lastSeen: relativeTime(now, d.lastSeen),
      lastSeenTitle: formatDateTime(d.lastSeen),
      net: null,
      ispRouter: false,
      guess: false,
    };
    const nets = this.twoNets();
    if (!nets) return row;
    const net = nets.byId.get(d.network);
    const guess = !remembered && isExtenderGuess(d, nets.routerMaker, nets.upstream.id);
    const role = remembered ? null : twoNetworkSubtitle(d, guess, nets.host);
    return {
      ...row,
      icon: guess ? 'mesh' : row.icon,
      subtitle: role ?? row.subtitle,
      // A named device's maker (today's subtitle) stays reachable behind its role subtitle.
      subtitleTitle: role !== null && present(d.name) !== null ? row.subtitle : (role ?? row.subtitle),
      // First seen is no column here: both dates and times stay reachable on the Last seen cell.
      lastSeenTitle: `First seen ${row.firstSeenTitle} · Last seen ${row.lastSeenTitle}`,
      net: net ? { text: subnetText(net.subnet), cls: net.role === 'upstream' ? 'isp' : 'accent' } : null,
      ispRouter: !remembered && d.isUpstreamRouter,
      guess,
    };
  }

  protected readonly rows = computed<CurrentRow[]>(() => {
    const now = this.now();
    const outside = this.outside();
    return this.visible().map((d) => ({ ...this.toRow(d, now), isNew: !outside && !d.known }));
  });

  /** The rows under the "Offline" group row; empty when none passes the filter and the search. */
  protected readonly offlineRows = computed<Row[]>(() => {
    const now = this.now();
    return this.visibleOffline().map((d) => this.toRow(d, now, true));
  });

  protected readonly groupText = computed(() => {
    const n = this.visibleOffline().length;
    return `Offline · ${n} ${n === 1 ? 'device' : 'devices'} seen in the last 30 days`;
  });

  protected readonly noRows = computed(() => this.visible().length === 0 && this.visibleOffline().length === 0);

  protected readonly emptyText = computed(() => {
    if (this.devices().length === 0 && this.offlineDevices().length === 0) {
      // No snapshot while connected means the first scan failed (otherwise the skeleton shows).
      return this.hasSnapshot() || this.network.connected() ? 'No devices found' : 'No network connection';
    }
    return 'No devices match';
  });

  /**
   * The row whose Edit Name popover is open; cleared when that row is no longer shown and
   * whenever the place changes (so it never reappears after home → outside → home).
   */
  private readonly allVisible = computed(() => [...this.visible(), ...this.visibleOffline()]);
  protected readonly editMac = linkedSignal<{ rows: Device[]; place: Place | null }, string | null>({
    source: () => ({ rows: this.allVisible(), place: this.network.place() }),
    computation: ({ rows, place }, previous) => {
      if (previous && previous.source.place !== place) return null;
      const mac = previous?.value ?? null;
      return mac !== null && rows.some((d) => d.mac === mac) ? mac : null;
    },
  });

  constructor() {
    afterRenderEffect(() => {
      const mac = this.selectedMac();
      if (mac === null) return;
      const rows = this.host.nativeElement.querySelectorAll<HTMLElement>('tbody tr[data-mac]:not(.off)');
      const row = Array.from(rows).find((r) => r.dataset['mac'] === mac);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  protected setQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  protected toggleEdit(mac: string): void {
    this.editMac.update((current) => (current === mac ? null : mac));
  }

  protected closeEdit(mac: string): void {
    if (this.editMac() === mac) this.editMac.set(null);
  }

  /** A click anywhere in the row selects its device, except on a control inside it. */
  protected onRowClick(event: MouseEvent, mac: string): void {
    const target = event.target as Element | null;
    if (target?.closest('button, input, select, label, [role="dialog"]')) return;
    this.selection.select(mac);
  }
}
