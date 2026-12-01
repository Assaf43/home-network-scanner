import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';

import { Device, NetworkInfo } from '../core/models';
import { NetworkService } from '../core/network.service';
import { isExtenderGuess, ispRouterMaker, networkView, subnetText } from '../core/network-view';
import { SelectionService } from '../core/selection.service';
import { IconComponent } from '../ui/icon.component';
import { DeviceCardComponent, toCard } from './device-card.component';
import { IspNode, IspRouterComponent } from './isp-router.component';
import { present } from '../core/text';
import { orderDevices, safeLabel } from './device-order';
import { Box, DEVICES_PER_ROW, Wire, buildWires, chipFitsBeside, flankSplit, rowsOf } from './wires';

const sameWires = (a: Wire[], b: Wire[]) =>
  a.length === b.length && a.every((w, i) => w.d === b[i].d && w.cls === b[i].cls);

/** The side chip next to the ISP router: how this PC sees the ISP router's network. */
const CHIP_VIA: Record<NetworkInfo['via'], { text: string; icon: 'wifi' | 'lan' }> = {
  wifi: { text: "seen over this PC's Wi-Fi", icon: 'wifi' },
  cable: { text: "seen over this PC's cable", icon: 'lan' },
  other: { text: 'seen over another adapter of this PC', icon: 'lan' },
};

/** A device of the upstream network drawn as a card there (the ISP router is its own node). */
function isUpstreamDevice(d: Device, upstream: NetworkInfo): boolean {
  return d.network === upstream.id && !d.isUpstreamRouter && !d.isGateway;
}

/**
 * The ISP router node's maker line: the router device's label when it is a name or a maker
 * (never "Private MAC device" or a bare address), else the network entry's maker; null if unknown.
 */
function ispNodeMaker(router: Device | null, upstream: NetworkInfo): string | null {
  if (router && (present(router.name) || (!router.randomizedMac && present(router.vendor)))) {
    return safeLabel(router);
  }
  return ispRouterMaker(router, upstream);
}

/**
 * The network tree: Internet → router → device cards in rows, with SVG wires. At home with the
 * ISP router's network scanned too, the ISP router sits above the main router with its own
 * devices beside it; with only the ISP router found, it is drawn dashed (see `networkView`).
 */
@Component({
  selector: 'app-topology',
  imports: [IconComponent, DeviceCardComponent, NgTemplateOutlet, IspRouterComponent],
  templateUrl: './topology.component.html',
  styleUrl: './topology.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TopologyComponent {
  private readonly network = inject(NetworkService);
  private readonly selection = inject(SelectionService);
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');

  protected readonly selectedMac = this.selection.selectedMac;
  protected readonly connected = this.network.connected;

  /** Offline with a snapshot: the last known devices are shown, dimmed, with a note. */
  protected readonly stale = computed(() => !this.network.connected() && this.network.snapshot() !== null);

  /** An Outside look: a plain router node, no NEW anywhere, no "New" legend entry. */
  protected readonly outside = this.network.outside;

  /** One network (as always), two networks, or the dashed ISP router above the main router. */
  private readonly view = computed(() => networkView(this.network.snapshot(), this.network.outside()));

  /** The dashed view: the ISP router node (IP only); null in every other view. */
  protected readonly dashedNode = computed<IspNode | null>(() => {
    const view = this.view();
    if (view.kind !== 'dashed') return null;
    return { mac: null, ip: view.upstreamIp, maker: null, ariaLabel: `ISP router, ${view.upstreamIp}` };
  });

  /**
   * The two-network view: the ISP router node with its side chip, and the upstream network's
   * devices (not the ISP router itself) flanking the main router or in their own row. Null otherwise.
   */
  protected readonly two = computed(() => {
    const view = this.view();
    if (view.kind !== 'two') return null;
    const { upstream } = view;
    const devices = this.network.snapshot()?.devices ?? [];
    const router = devices.find((d) => d.isUpstreamRouter && d.network === upstream.id) ?? null;
    const maker = ispNodeMaker(router, upstream);
    const ip = present(router?.ip ?? null) ?? present(upstream.gatewayIp) ?? 'Unknown';
    const via = CHIP_VIA[upstream.via] ?? CHIP_VIA.other;
    const routerMaker = ispRouterMaker(router, upstream);
    const cards = orderDevices(devices.filter((d) => isUpstreamDevice(d, upstream))).map((d) =>
      toCard(d, false, { isp: true, guess: isExtenderGuess(d, routerMaker, upstream.id) }),
    );
    return {
      node: {
        mac: router?.mac ?? null,
        ip,
        maker,
        ariaLabel: ['ISP router', maker, ip].filter(Boolean).join(', '),
      } satisfies IspNode,
      chip: { text: `${subnetText(upstream.subnet)} · ${via.text}`, icon: via.icon },
      ...flankSplit(cards),
    };
  });

  /** The side chip drops below the ISP router node when it does not fit beside it (measured). */
  protected readonly chipBelow = signal(false);

  protected readonly router = computed(() => {
    const snapshot = this.network.snapshot();
    if (!snapshot) return { kind: 'placeholder' as const };
    const gw = snapshot.devices.find((d) => d.isGateway);
    if (!gw) return { kind: 'missing' as const, gatewayIp: snapshot.host.gatewayIp?.trim() || 'Unknown' };
    if (this.network.outside()) {
      // Only a real maker name: a randomized gateway MAC (a phone hotspot) has no maker line.
      const label = gw.randomizedMac ? null : present(gw.vendor);
      return {
        kind: 'plain' as const,
        mac: gw.mac,
        ip: gw.ip,
        label,
        ariaLabel: ['Router', label, gw.ip].filter(Boolean).join(', '),
      };
    }
    const shown = safeLabel(gw);
    const label = shown === gw.ip ? 'Vendor unknown' : shown;
    // Its address on the ISP router's network, shown only in the two-network view.
    const upstreamIp = this.view().kind === 'two' ? present(gw.upstreamIp) : null;
    return {
      kind: 'found' as const,
      mac: gw.mac,
      ip: gw.ip,
      label,
      upstreamIp,
      ariaLabel: `Main router, ${label}, ${gw.ip}${upstreamIp ? `, ${upstreamIp} upstream` : ''}`,
    };
  });

  protected readonly rows = computed(() => {
    const devices = this.network.snapshot()?.devices ?? [];
    const outside = this.network.outside();
    const view = this.view();
    // In the two-network view the upstream network's devices are drawn in the tier above.
    const below = devices.filter(
      (d) => !d.isGateway && !(view.kind === 'two' && (d.isUpstreamRouter || isUpstreamDevice(d, view.upstream))),
    );
    const cards = orderDevices(below).map((d) => toCard(d, outside));
    return rowsOf(cards, DEVICES_PER_ROW);
  });

  protected readonly wires = signal<Wire[]>([], { equal: sameWires });

  constructor() {
    let observer: ResizeObserver | null = null;
    let destroyed = false;

    // Re-measure after every render that changed the tree (devices, router state, the ISP tier).
    afterRenderEffect(() => {
      this.rows();
      this.router();
      this.two();
      this.dashedNode();
      this.chipBelow();
      untracked(() => this.measure());
    });

    afterNextRender(() => {
      if (destroyed) return;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => this.measure());
        observer.observe(this.panel().nativeElement);
      }
      const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
      fonts?.ready?.then(() => {
        if (!destroyed) this.measure();
      });
    });

    inject(DestroyRef).onDestroy(() => {
      destroyed = true;
      observer?.disconnect();
      observer = null;
    });
  }

  protected select(mac: string): void {
    this.selection.select(mac);
  }

  /** Reads the layout and rebuilds the wires; no wires when there is no layout (jsdom, hidden). */
  private measure(): void {
    const panel = this.panel().nativeElement;
    const origin = panel.getBoundingClientRect();
    const rel = (el: Element | null): Box | null => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) return null;
      return { left: b.left - origin.left, top: b.top - origin.top, width: b.width, height: b.height };
    };
    const inet = rel(panel.querySelector('.inet'));
    const router = rel(panel.querySelector('.node.router'));
    if (origin.width <= 0 || origin.height <= 0 || !inet || !router) {
      this.wires.set([]);
      return;
    }
    // The node's box does not move when the chip drops below it (the anchor centres both).
    const node = rel(panel.querySelector('.node.isp'));
    const chip = rel(panel.querySelector('.side-chip'));
    if (node && chip) this.chipBelow.set(!chipFitsBeside(node, chip.width, origin.width));
    // The ISP router's wires start under its anchor: the node, plus the chip when it is below.
    const isp = rel(panel.querySelector('.isp-anchor'));
    const devices: { box: Box; wire: string | null; fromIsp: boolean }[] = [];
    panel.querySelectorAll<HTMLElement>('.dev').forEach((el) => {
      const box = rel(el);
      if (box) devices.push({ box, wire: el.dataset['wire'] || null, fromIsp: el.classList.contains('ispdev') });
    });
    this.wires.set(buildWires({ inet, router, isp, devices }));
  }
}
