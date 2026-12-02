import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  viewChild,
} from '@angular/core';

import { FocusService } from '../core/focus.service';
import { ConnectionKind, InternetLine, NetworkFacts, NetworkQuestion } from '../core/models';
import { NetworkService } from '../core/network.service';
import { IconComponent } from '../ui/icon.component';

/** One row of the facts box. `tone` colours the value; `mono` is the address style. */
export interface FactRow {
  key: string;
  /** Text from outside the app (the Wi-Fi name), rendered inside `<bdi>` before `value`. */
  name: string | null;
  value: string;
  tone: 'warn' | 'ok' | null;
  mono: boolean;
}

const CONNECTION_TEXT = { wifi: 'Wi-Fi', wired: 'Cable', other: 'Other connection' } as const;

function fact(key: string, value: string, more: Partial<FactRow> = {}): FactRow {
  return { key, name: null, value, tone: null, mono: false, ...more };
}

/** `Network`: the Wi-Fi name (never on a cable) and the connection kind, or the kind alone. */
export function networkRow(name: string | null, connection: ConnectionKind): FactRow {
  const shown = connection === 'wired' ? null : name;
  const kind = CONNECTION_TEXT[connection];
  return fact('Network', shown ? ` · ${kind}` : kind, { name: shown || null });
}

/** `Router`: its address in the address style, or `Unknown`. */
export function routerRow(gatewayIp: string | null): FactRow {
  return fact('Router', gatewayIp ?? 'Unknown', { mono: gatewayIp !== null });
}

/** `Internet line` compared with home's; no row when it is not known. */
export function internetLineRow(line: InternetLine): FactRow | null {
  if (line === 'same') return fact('Internet line', 'Same as your home', { tone: 'ok' });
  if (line === 'different') return fact('Internet line', 'Different from your home');
  return null;
}

/** The facts list of the question, leaving out what is not known. */
export function factRows(f: NetworkFacts, line: InternetLine = 'unknown'): FactRow[] {
  const rows: FactRow[] = [];
  const row = (key: string, value: string, more: Partial<FactRow> = {}) => rows.push(fact(key, value, more));

  rows.push(networkRow(f.name, f.connection));
  rows.push(routerRow(f.gatewayIp));
  if (f.gatewayVendor) {
    row('Router maker', f.gatewayVendor);
  }
  const lineRow = internetLineRow(line);
  if (lineRow !== null) {
    rows.push(lineRow);
  }
  if (f.connection === 'wifi' && f.wifiSecurity !== null) {
    row('Wi-Fi security', f.wifiSecurity === 'open' ? 'Open · no password' : 'Password protected', {
      tone: f.wifiSecurity === 'open' ? 'warn' : null,
    });
  }
  if (f.windowsCategory === 'public') {
    row('Windows treats it as', 'Public network', { tone: 'warn' });
  } else if (f.windowsCategory === 'private') {
    row('Windows treats it as', 'Private network', { tone: 'ok' });
  } else if (f.windowsCategory === 'domain') {
    row('Windows treats it as', 'Domain network');
  }
  return rows;
}

let nextId = 0;

/**
 * The modal question on a network the app does not know: home or outside.
 * It cannot be dismissed without choosing; focus stays inside it.
 */
@Component({
  selector: 'app-network-question',
  imports: [IconComponent],
  templateUrl: './network-question.component.html',
  styleUrl: './network-question.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NetworkQuestionComponent {
  protected readonly network = inject(NetworkService);
  private readonly dialog = viewChild.required<ElementRef<HTMLElement>>('dialog');

  protected readonly ids = { title: `nq-title-${nextId}`, line: `nq-line-${nextId++}` };

  protected readonly question = computed<NetworkQuestion | null>(() => this.network.question());
  /** The "new router at home" variant; never when the router cannot be remembered. */
  protected readonly newRouter = computed(() => {
    const q = this.question();
    return q !== null && q.looksLikeHome && q.canRemember;
  });
  protected readonly canRemember = computed(() => this.question()?.canRemember === true);
  protected readonly rows = computed(() => {
    const q = this.question();
    return q === null ? [] : factRows(q.facts, q.internetLine);
  });

  constructor() {
    // Focus the dialog itself, not a choice, so a stray Enter or Space cannot answer.
    afterNextRender(() => this.dialog().nativeElement.focus());
    // The dialog held focus; once it closed (a choice, or a tick found another place) focus goes
    // to Rescan Network. Not when the whole app is torn down with the question still open.
    const focus = inject(FocusService);
    inject(DestroyRef).onDestroy(() => {
      if (!this.network.asking()) focus.requestRescan();
    });
  }

  protected choose(place: 'home' | 'outside'): void {
    const q = this.question();
    if (q === null || this.network.answering()) {
      return;
    }
    // The choices are disabled while the answer is in flight: keep focus inside the dialog.
    this.dialog().nativeElement.focus();
    void this.network.answerNetwork(place, q.facts.gatewayMac);
  }

  /** Tab cycles among the enabled choices; Escape does nothing. */
  protected onKeydown(event: KeyboardEvent): void {
    modalKeydown(event, this.dialog().nativeElement);
  }
}

/**
 * The keyboard rules of a question dialog that cannot be dismissed: Escape does nothing, and Tab
 * and Shift+Tab cycle among its enabled `button.choice` elements (the dialog itself keeps focus
 * while none is enabled).
 */
export function modalKeydown(event: KeyboardEvent, dialog: HTMLElement): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key !== 'Tab') {
    return;
  }
  event.preventDefault();
  const enabled = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button.choice')).filter((b) => !b.disabled);
  if (enabled.length === 0) {
    dialog.focus();
    return;
  }
  const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
  const step = event.shiftKey ? -1 : 1;
  const next = at === -1 ? (event.shiftKey ? enabled.length - 1 : 0) : (at + step + enabled.length) % enabled.length;
  enabled[next].focus();
}
