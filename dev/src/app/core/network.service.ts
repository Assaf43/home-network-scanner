import { Injectable, computed, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';

import {
  DeviceType,
  HomeRouter,
  LockAnswer,
  LockConfirmation,
  LockState,
  NetworkQuestion,
  PingResult,
  Place,
  PlaceReport,
  SecondNetworkQuestion,
  Snapshot,
  SpeedResult,
} from './models';

/** What the header needs to know about a failed speed test. `at` is Unix seconds. */
export interface SpeedFailure {
  kind: 'limited' | 'failed';
  message: string;
  at: number;
}

/** The line the question dialog shows when `answer_network` failed. */
export const ANSWER_FAILED_MESSAGE = 'Could not save your choice. Try again.';

/** The core's answer to every command but the lock's own while the app is locked. */
const LOCKED = 'LOCKED';
/** The commands the core accepts while locked. */
const LOCK_COMMANDS: ReadonlySet<string> = new Set(['lock_state', 'unlock']);

/** `checking`: `lock_state` has not answered yet; `locked`: only the lock card is shown. */
export type Access = 'checking' | 'locked' | 'open';

/**
 * Calls the Rust commands and exposes the scan state as signals.
 *
 * Where the PC is (`place`) decides what runs: at home the automatic scan runs every
 * `autoScanSeconds`; outside nothing is scanned by itself (one scan per answer or Rescan); on a
 * network the owner has not answered for (`unknown`) nothing is scanned at all and `question` is
 * set. In every place the timer keeps asking `network_place`, so the app notices a move by itself.
 */
@Injectable({ providedIn: 'root' })
export class NetworkService {
  private readonly _snapshot = signal<Snapshot | null>(null);
  private readonly _scanning = signal(false);
  private readonly _manualScanning = signal(false);
  private readonly _connected = signal(true);
  private readonly _error = signal<string | null>(null);
  private readonly _lastUpdated = signal<number | null>(null);
  private readonly _speed = signal<SpeedResult | null>(null);
  private readonly _speedTesting = signal(false);
  private readonly _speedFailure = signal<SpeedFailure | null>(null);
  private readonly _place = signal<Place | null>(null);
  /** A deep-equal question keeps the shown object (a tick's refresh does not re-render). */
  private readonly _question = signal<NetworkQuestion | null>(null, { equal: sameJson });
  private readonly _answering = signal(false);
  private readonly _answerError = signal<string | null>(null);
  private readonly _outsideSpeed = signal<SpeedResult | null>(null);
  /**
   * The gateway MAC of the Outside look `_outsideSpeed` was measured on; undefined while that
   * look had no snapshot yet (bound to the next Outside snapshot's router).
   */
  private outsideSpeedGateway: string | null | undefined = undefined;
  private readonly _access = signal<Access>('checking');
  private readonly _lockState = signal<LockState | null>(null);
  private readonly _unlocking = signal(false);
  private readonly _unlockFailed = signal(false);
  private readonly _secondNetwork = signal<SecondNetworkQuestion | null>(null, { equal: sameJson });
  private readonly _answeringSecond = signal(false);
  private readonly _routerSilent = signal(false);
  /**
   * This run's first `lock_state` said the lock is on, not locked and Windows cannot confirm the
   * owner, so the app opened without the lock. Cleared once the app is locked in this run.
   */
  private readonly _openedWithoutLock = signal(false);
  /** The owner hid the lock notice; lasts until the app is restarted. */
  private readonly _lockNoticeHidden = signal(false);
  /** Set by `stop()`: a start or an unlock that settles afterwards opens nothing. */
  private stopped = false;
  private autoScanTimer: ReturnType<typeof setInterval> | null = null;
  /** True while a timer tick is asking the place or running its scan. */
  private ticking = false;
  /** Set while a follow-up scan is wanted once the running one finishes (see `requestScan`). */
  private followUp: Promise<void> | null = null;
  private runFollowUp: (() => void) | null = null;
  /**
   * Bumped by every `network_place` request, by the start and the end of an answer and by every
   * snapshot. A place reply is applied only while the epoch is still the one of its request, so a
   * stale reply can never overwrite a newer state (for example reopen the dialog after an answer).
   */
  private placeEpoch = 0;

  readonly snapshot = this._snapshot.asReadonly();
  /** True while any scan (manual or automatic) is in flight. */
  readonly scanning = this._scanning.asReadonly();
  /** True only while a scan the user started is in flight. */
  readonly manualScanning = this._manualScanning.asReadonly();
  readonly connected = this._connected.asReadonly();
  readonly error = this._error.asReadonly();
  /** Unix seconds of the last successful scan (`snapshot.takenAt`); null before the first one. */
  readonly lastUpdated = this._lastUpdated.asReadonly();
  readonly autoScanSeconds = 60;
  /** The latest speed test result (saved ones included); null until there is one. */
  readonly speed = this._speed.asReadonly();
  readonly speedTesting = this._speedTesting.asReadonly();
  /** Kind, text and time of the last failed run; cleared when the next run starts. */
  readonly speedFailure = this._speedFailure.asReadonly();
  /**
   * Where the PC is: from `network_place` or from the last snapshot. Null until the first answer.
   * Kept while disconnected (the snapshot is kept too).
   */
  readonly place = this._place.asReadonly();
  /** The open question; set only while `place` is `unknown`. */
  readonly question = this._question.asReadonly();
  /** True while `answer_network` is in flight (the dialog disables its choices). */
  readonly answering = this._answering.asReadonly();
  /** `ANSWER_FAILED_MESSAGE` after a failed answer; cleared when the next answer starts. */
  readonly answerError = this._answerError.asReadonly();
  /**
   * The one definition of Outside mode for the whole UI: the place is `outside`. A held snapshot
   * is then always an Outside one (a snapshot of another place is dropped), but there may be none
   * yet (before the first Outside scan, or after it failed).
   */
  readonly outside = computed(() => this._place() === 'outside');
  /** The question dialog is open: nothing is scanned until the owner chooses. */
  readonly asking = computed(() => this._place() === 'unknown' && this._question() !== null);
  /**
   * The speed result of a run made in this Outside look (never saved, never the home result).
   * Kept across Rescans on the same router; cleared when the place is no longer `outside` or the
   * Outside snapshot shows another gateway MAC.
   */
  readonly outsideSpeed = this._outsideSpeed.asReadonly();
  /**
   * Whether the app may be shown: `checking` until `lock_state` answered at start, `locked` while
   * the core is locked (only the lock card; nothing else is called), else `open`.
   */
  readonly access = this._access.asReadonly();
  /** The lock as the core last returned it; null until it was read. */
  readonly lockState = this._lockState.asReadonly();
  /** True while Windows is asked to confirm the owner for `unlock`. */
  readonly unlocking = this._unlocking.asReadonly();
  /** The last unlock was not confirmed (cancelled, unavailable or failed); cleared by the next success. */
  readonly unlockFailed = this._unlockFailed.asReadonly();
  /**
   * The second-network question of the last place report; set only at home (null in every other
   * place, while disconnected and after an answer until the next report decides).
   */
  readonly secondNetwork = this._secondNetwork.asReadonly();
  /** The second-network dialog is open (over the home screen, which keeps working behind it). */
  readonly askingSecond = computed(
    () => this._place() === 'home' && this._secondNetwork() !== null && this._question() === null,
  );
  /** True while `answer_second_network` is in flight (the dialog disables its choices). */
  readonly answeringSecond = this._answeringSecond.asReadonly();
  /**
   * The home router did not answer: home is kept by the grace period and the screen keeps the
   * last view. From the last place report, at home only; cleared by a report that says false and
   * by a successful home scan.
   */
  readonly routerSilent = this._routerSilent.asReadonly();
  /**
   * Show the notice that the lock is on but the app opened without it: this run's first
   * `lock_state` (read by `start`) said on, not locked and unconfirmable, the latest reading still
   * says on and unconfirmable, the app is open, and the owner has not hidden it. A run that opened
   * through a confirmed unlock never shows it ("opened without the lock" would be untrue then).
   */
  readonly lockNotice = computed(() => {
    const state = this._lockState();
    return (
      this._access() === 'open' &&
      this._openedWithoutLock() &&
      !this._lockNoticeHidden() &&
      state !== null &&
      state.enabled &&
      !state.available
    );
  });

  /** Hides the lock notice until the app is restarted (kept in memory only, never stored). */
  hideLockNotice(): void {
    this._lockNoticeHidden.set(true);
  }

  /**
   * Runs one scan. Does nothing if a scan is already in flight, while the place is `unknown`,
   * and also when the Rust side reports SCAN_IN_PROGRESS or ROUTER_SILENT (home kept while the
   * router misses an answer: the screen keeps its data). `manual` marks a scan the user started
   * (for the header's pill). A manual scan on an unknown network whose question never arrived
   * asks the place again and scans only if the PC is now home or outside.
   */
  scan(opts: { manual?: boolean } = {}): Promise<void> {
    return this.runScan(opts.manual === true, true);
  }

  /** `mayFollowUp`: after NETWORK_CHANGED, scan once more if the new place is home. */
  private async runScan(manual: boolean, mayFollowUp: boolean): Promise<void> {
    if (this._scanning() || this._access() === 'locked') {
      return;
    }
    // Nothing is scanned on a network the owner has not answered for (Rust refuses it as well).
    if (this._place() === 'unknown') {
      if (!manual || this._question() !== null) {
        return;
      }
      // The question did not arrive (`network_place` failed): the owner asked, so look again.
      const now = await this.askPlace();
      if ((now !== 'home' && now !== 'outside') || this._scanning()) {
        return;
      }
    }
    this._scanning.set(true);
    this._manualScanning.set(manual);
    let scanAgain = false;
    try {
      const snapshot = await this.call<Snapshot>('scan_network');
      // A scan that settles after the lock engaged shows nothing.
      if (this._access() === 'locked') return;
      // Newer than any place reply still in flight.
      this.placeEpoch++;
      this._snapshot.set(snapshot);
      this._lastUpdated.set(snapshot.takenAt);
      this._connected.set(true);
      this._error.set(null);
      this._place.set(snapshot.place);
      this._question.set(null);
      // The router answered this scan; a second-network question belongs to home only.
      this._routerSilent.set(false);
      if (snapshot.place !== 'home') this._secondNetwork.set(null);
      this.syncOutsideSpeed();
    } catch (e) {
      if (e === LOCKED) {
        // The lock card is shown (see `call`): not a scan error.
      } else if (e === 'SCAN_IN_PROGRESS' || e === 'ROUTER_SILENT') {
        // Another scan is already running in Rust, or the home router is silent for a moment
        // (home kept by grace, nothing scanned): nothing to report, state stays as it is.
      } else if (e === 'NO_NETWORK') {
        this._connected.set(false);
        this._error.set(null);
        // No home network now: neither a second network nor a silent router to show.
        this._secondNetwork.set(null);
        this._routerSilent.set(false);
      } else if (e === 'NETWORK_UNKNOWN') {
        // Not an error: the owner is asked where he is.
        const question = this._question();
        this.applyPlace('unknown', question);
        if (question === null) {
          await this.askPlace();
        }
      } else if (e === 'NETWORK_CHANGED') {
        // The PC moved during the scan: nothing was saved. Look where it is now.
        scanAgain = (await this.askPlace()) === 'home' && mayFollowUp;
      } else {
        this._connected.set(true);
        this._error.set(String(e));
      }
    } finally {
      this._scanning.set(false);
      this._manualScanning.set(false);
      const run = this.runFollowUp;
      this.runFollowUp = null;
      this.followUp = null;
      run?.();
    }
    if (scanAgain) {
      await this.runScan(manual, false);
    }
  }

  /**
   * Makes sure a scan that starts now (or right after the one in flight) reflects a change the
   * user just made. Idle: scans now. During a scan: exactly one more scan runs when it finishes,
   * however many times this is called meanwhile. Resolves when the scan it asked for is done.
   */
  requestScan(): Promise<void> {
    if (!this._scanning()) {
      return this.scan();
    }
    this.followUp ??= new Promise<void>((resolve) => {
      this.runFollowUp = () => void this.scan().then(resolve);
    });
    return this.followUp;
  }

  /**
   * Starts the timer: one tick now, then one every `autoScanSeconds`. A tick asks `network_place`
   * and scans only at home. Calling it again while running does nothing.
   */
  startAutoScan(): void {
    if (this.autoScanTimer !== null || this._access() === 'locked') {
      return;
    }
    void this.tick();
    this.autoScanTimer = setInterval(() => void this.tick(), this.autoScanSeconds * 1000);
  }

  stopAutoScan(): void {
    if (this.autoScanTimer !== null) {
      clearInterval(this.autoScanTimer);
      this.autoScanTimer = null;
    }
  }

  /**
   * Answers the question: `home` remembers this router, `outside` looks at this network once
   * without saving. Then scans once (shown as a user-started scan). `gatewayMac` is the router
   * the owner was shown; when it is not passed, the open question's, else the current
   * snapshot's (the Outside screen), else null. Does nothing while an answer is in flight.
   */
  async answerNetwork(place: 'home' | 'outside', gatewayMac?: string | null): Promise<void> {
    if (this._answering()) {
      return;
    }
    const question = this._question();
    const snapshot = this._snapshot();
    const shown =
      gatewayMac !== undefined
        ? gatewayMac
        : question !== null
          ? question.facts.gatewayMac
          : (snapshot?.network.gatewayMac ?? null);
    this._answering.set(true);
    this._answerError.set(null);
    // A place reply requested before or during the answer is stale once the answer settles.
    this.placeEpoch++;
    try {
      await this.call<void>('answer_network', { place, gatewayMac: shown });
    } catch (e) {
      this.placeEpoch++;
      if (e === LOCKED) {
        this._answering.set(false);
        return;
      }
      if (e === 'NETWORK_CHANGED') {
        // The PC is on another network than the one shown: reflect where it is now.
        const now = await this.askPlace();
        this._answering.set(false);
        if (now === 'home') {
          await this.runScan(true, false);
        }
        return;
      }
      if (e === 'NO_NETWORK') {
        // Disconnected: the timer keeps asking the place, so the app recovers by itself.
        this._connected.set(false);
      }
      this._answerError.set(ANSWER_FAILED_MESSAGE);
      this._answering.set(false);
      return;
    }
    this.placeEpoch++;
    this._answering.set(false);
    this.applyPlace(place, null);
    await (this._scanning() ? this.requestScan() : this.runScan(true, true));
  }

  /**
   * Answers the second-network question shown: `include` adds that network to home (its router is
   * remembered) and a scan starts at once; `false` ignores it for this run. The dialog closes
   * either way and the next place report decides whether it comes back. Any failure also closes
   * it and checks the place again (LOCKED locks the UI). Does nothing while an answer is in flight.
   */
  async answerSecondNetwork(include: boolean): Promise<void> {
    const shown = this._secondNetwork();
    if (shown === null || this._answeringSecond()) {
      return;
    }
    this._answeringSecond.set(true);
    // A place reply requested before or during the answer is stale once the answer settles.
    this.placeEpoch++;
    try {
      await this.call<null>('answer_second_network', { gatewayMac: shown.gatewayMac, include });
    } catch (e) {
      this.placeEpoch++;
      this._secondNetwork.set(null);
      this._answeringSecond.set(false);
      if (e !== LOCKED) {
        await this.checkPlace();
      }
      return;
    }
    this.placeEpoch++;
    this._secondNetwork.set(null);
    this._answeringSecond.set(false);
    if (include) {
      await this.requestScan();
    }
  }

  /**
   * One timer tick. In every place (home, outside, unknown with or without its question,
   * disconnected) it asks `network_place` and applies the reply; it scans only when that reply
   * is home. Outside it never scans (`network_place` itself never sweeps).
   */
  private async tick(): Promise<void> {
    if (this.ticking || this._scanning() || this._answering() || this._access() === 'locked') {
      return;
    }
    this.ticking = true;
    try {
      if ((await this.askPlace()) === 'home') {
        await this.runScan(false, true);
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The one place that asks `network_place` and applies the reply. Returns the place, or null
   * when it failed or when the reply is stale (a newer request, answer or snapshot came first;
   * a stale reply, failure included, is ignored entirely).
   */
  private async askPlace(): Promise<Place | null> {
    const epoch = ++this.placeEpoch;
    try {
      const report = await this.call<PlaceReport>('network_place');
      if (epoch !== this.placeEpoch) {
        return null;
      }
      this.applyPlace(report.place, report.question, report.secondNetwork, report.routerSilent);
      return report.place;
    } catch (e) {
      if (epoch !== this.placeEpoch || e === LOCKED) {
        return null;
      }
      if (e === 'NO_NETWORK') {
        this._connected.set(false);
        this._error.set(null);
        // No home network now: neither a second network nor a silent router to show.
        this._secondNetwork.set(null);
        this._routerSilent.set(false);
      } else {
        this._connected.set(true);
        this._error.set(String(e));
      }
      return null;
    }
  }

  /**
   * Sets the place. A snapshot of another place is dropped (no home data behind the question or
   * on another network); on `unknown` the question is set. A scan error belongs to the place it
   * happened in: it is cleared when the place changes, and never shown on `unknown`. The
   * second-network question and the silent router are kept at home only; called without a report
   * (after an answer, or a scan that found an unknown network) both are cleared until the next one.
   */
  private applyPlace(
    place: Place,
    question: NetworkQuestion | null,
    second: SecondNetworkQuestion | null = null,
    routerSilent = false,
  ): void {
    const changed = this._place() !== place;
    this._connected.set(true);
    this._place.set(place);
    this._question.set(place === 'unknown' ? question : null);
    this._secondNetwork.set(place === 'home' ? second : null);
    this._routerSilent.set(place === 'home' && routerSilent);
    if (changed || place === 'unknown') {
      this._error.set(null);
    }
    if (this._snapshot()?.place !== place) {
      this._snapshot.set(null);
      this._lastUpdated.set(null);
    }
    this.syncOutsideSpeed();
  }

  /** True while the PC is in an Outside look on the router `gatewayMac` (any router when undefined). */
  private outsideOn(gatewayMac: string | null | undefined): boolean {
    if (this._place() !== 'outside') return false;
    const snapshot = this._snapshot();
    if (snapshot === null || snapshot.place !== 'outside') return gatewayMac === undefined;
    return gatewayMac === undefined || snapshot.network.gatewayMac === gatewayMac;
  }

  /**
   * Drops the Outside speed result once the PC has left that Outside look. A result measured
   * before the look's first snapshot is bound to the router of that snapshot.
   */
  private syncOutsideSpeed(): void {
    if (this._outsideSpeed() === null) return;
    if (!this.outsideOn(this.outsideSpeedGateway)) {
      this._outsideSpeed.set(null);
      this.outsideSpeedGateway = undefined;
      return;
    }
    const snapshot = this._snapshot();
    if (this.outsideSpeedGateway === undefined && snapshot?.place === 'outside') {
      this.outsideSpeedGateway = snapshot.network.gatewayMac;
    }
  }

  /**
   * The device actions reject with the Rust error string (for example "INVALID_NAME"). On
   * "NOT_ALLOWED" (the PC moved since the last tick) the place is asked once and applied, and a
   * scan follows when it is home; then the same rejection is passed on to the caller.
   */
  async renameDevice(mac: string, name: string): Promise<void> {
    await this.action(() => this.call<void>('rename_device', { mac, name }));
  }

  async setDeviceKnown(mac: string, known: boolean): Promise<void> {
    await this.action(() => this.call<void>('set_device_known', { mac, known }));
  }

  async setDeviceType(mac: string, type: DeviceType | null): Promise<void> {
    await this.action(() => this.call<void>('set_device_type', { mac, deviceType: type }));
  }

  async pingDevice(mac: string): Promise<PingResult> {
    return this.action(() => this.call<PingResult>('ping_device', { mac }));
  }

  async wakeDevice(mac: string): Promise<void> {
    await this.action(() => this.call<void>('wake_device', { mac }));
  }

  private async action<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (e === 'NOT_ALLOWED' && (await this.askPlace()) === 'home') {
        void this.requestScan();
      }
      throw e;
    }
  }

  /** Loads the last saved speed test result at startup. Failures leave `speed` as it is. */
  async loadLastSpeed(): Promise<void> {
    try {
      const saved = await this.call<SpeedResult | null>('last_speed_test');
      if (this._access() !== 'locked') this._speed.set(saved);
    } catch {
      // No saved result is the same as a first start: the header shows "Not tested yet".
    }
  }

  /**
   * Runs a speed test (about 20 s). Does nothing while one is running. A run started outside
   * fills `outsideSpeed` (Rust does not save it), and only if the PC is still in that look when
   * it ends; otherwise its result is dropped. A run started anywhere else fills `speed`, unless
   * the place is `outside` or `unknown` when it ends (then it is dropped).
   */
  async runSpeedTest(): Promise<void> {
    if (this._speedTesting() || this._access() === 'locked') {
      return;
    }
    const startedOutside = this._place() === 'outside';
    const snapshot = this._snapshot();
    // The router of the look; undefined while no Outside snapshot is held yet.
    const gateway = snapshot?.place === 'outside' ? snapshot.network.gatewayMac : undefined;
    this._speedTesting.set(true);
    this._speedFailure.set(null);
    try {
      const result = await this.call<SpeedResult>('run_speed_test_cmd');
      const endPlace = this._place();
      if (this._access() === 'locked') {
        // Locked meanwhile: nothing is shown.
      } else if (!startedOutside) {
        // A run that ends outside or on an unknown network is not a home result (Rust does not save it).
        if (endPlace !== 'outside' && endPlace !== 'unknown') {
          this._speed.set(result);
        }
      } else if (this.outsideOn(gateway)) {
        this._outsideSpeed.set(result);
        this.outsideSpeedGateway = gateway;
        this.syncOutsideSpeed();
      }
      this._speedFailure.set(null);
    } catch (e) {
      if (e === LOCKED) {
        // The lock card is shown: not a speed test failure.
      } else if (e === 'SPEED_TEST_RATE_LIMITED') {
        this.failSpeed('limited', 'Speed test is limited right now. Try again in a few minutes.');
      } else if (e !== 'SPEED_TEST_IN_PROGRESS') {
        this.failSpeed('failed', 'Speed test failed');
      }
    } finally {
      this._speedTesting.set(false);
    }
  }

  /**
   * Starts the app: asks `lock_state` first and nothing else until it answers. Locked: the lock
   * card is shown and nothing more is called until `unlock` succeeds. Otherwise (a failed
   * `lock_state` included: the core refuses everything while locked anyway) the normal start
   * runs: the automatic scan and the saved speed result.
   */
  async start(): Promise<void> {
    this.stopped = false;
    let state: LockState | null = null;
    try {
      state = await this.call<LockState>('lock_state');
    } catch {
      // Opened below; a LOCKED from any later command shows the card.
    }
    if (this.stopped || this._access() === 'locked') return;
    if (state !== null) this._lockState.set(state);
    if (state?.locked) {
      this.enterLocked();
      return;
    }
    this._openedWithoutLock.set(state !== null && state.enabled && !state.available);
    this.openApp();
  }

  /** Stops the timer; a start or an unlock still in flight opens nothing afterwards. */
  stop(): void {
    this.stopped = true;
    this.stopAutoScan();
  }

  /**
   * Asks Windows to confirm the owner (one request at a time). Opens the app when the answer is
   * `verified` or `notNeeded`, or whenever the returned state is unlocked; otherwise (cancelled,
   * unavailable, or the call failed) stays locked and sets `unlockFailed`.
   */
  async unlock(): Promise<void> {
    if (this._unlocking() || this._access() !== 'locked') return;
    this._unlocking.set(true);
    let open = false;
    try {
      const answer = await this.call<LockAnswer>('unlock');
      this._lockState.set(answer.state);
      open = answer.confirmation === 'verified' || answer.confirmation === 'notNeeded' || !answer.state.locked;
    } catch {
      // Not confirmed.
    } finally {
      this._unlocking.set(false);
    }
    this._unlockFailed.set(!open);
    if (open) {
      this._access.set('open');
      if (!this.stopped) this.openApp();
    }
  }

  /** Reads `lock_state` into `lockState`. A failure keeps the last value and returns null. */
  async refreshLockState(): Promise<LockState | null> {
    try {
      const state = await this.call<LockState>('lock_state');
      this._lockState.set(state);
      return state;
    } catch {
      return null;
    }
  }

  /**
   * Switches the lock (Windows confirms first). `lockState` takes the state the core returned,
   * whatever the answer. A failed call is passed on.
   */
  async setLockEnabled(enabled: boolean): Promise<LockConfirmation> {
    const answer = await this.call<LockAnswer>('set_lock_enabled', { enabled });
    this._lockState.set(answer.state);
    return answer.confirmation;
  }

  /** The remembered home routers, in the core's order (main, ISP, then the others oldest first). */
  homeNetworks(): Promise<HomeRouter[]> {
    return this.call<HomeRouter[]>('home_networks');
  }

  /**
   * Forgets one home router (only its row; devices and names stay), then checks the place at once
   * so the question can appear without waiting for the tick. A failure is passed on.
   */
  async forgetHomeRouter(mac: string): Promise<void> {
    await this.call<null>('forget_home_router', { mac });
    if (this._scanning()) {
      // The scan in flight may have started before the forget: one more scan follows it.
      void this.requestScan();
    } else {
      void this.checkPlace();
    }
  }

  /** Asks the place now (a newer request wins over one in flight) and scans when it is home. */
  private async checkPlace(): Promise<void> {
    if ((await this.askPlace()) === 'home' && !this._scanning()) {
      await this.runScan(false, true);
    }
  }

  private openApp(): void {
    this._access.set('open');
    this.startAutoScan();
    void this.loadLastSpeed();
  }

  /**
   * The core is locked (at start, or it answered LOCKED): the card is shown, the timer stops and
   * everything shown so far is dropped. Nothing but `lock_state` and `unlock` is called until an
   * unlock succeeds.
   */
  private enterLocked(): void {
    const wasLocked = this._access() === 'locked';
    this._access.set('locked');
    if (wasLocked) return;
    // Whatever opens the app from now on goes through the lock.
    this._openedWithoutLock.set(false);
    this._unlockFailed.set(false);
    this.stopAutoScan();
    this.placeEpoch++;
    this._snapshot.set(null);
    this._lastUpdated.set(null);
    this._place.set(null);
    this._question.set(null);
    this._secondNetwork.set(null);
    this._routerSilent.set(false);
    this._error.set(null);
    this._connected.set(true);
    this._answerError.set(null);
    this._speed.set(null);
    this._speedFailure.set(null);
    this._outsideSpeed.set(null);
    this.outsideSpeedGateway = undefined;
  }

  /**
   * The one place that calls `invoke`. While locked only `lock_state` and `unlock` reach the
   * core; every other command is refused here with LOCKED. A LOCKED answer locks the UI.
   */
  private async call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    if (this._access() === 'locked' && !LOCK_COMMANDS.has(cmd)) {
      throw LOCKED;
    }
    try {
      return await (args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args));
    } catch (e) {
      if (e === LOCKED) this.enterLocked();
      throw e;
    }
  }

  private failSpeed(kind: SpeedFailure['kind'], message: string): void {
    this._speedFailure.set({ kind, message, at: Math.floor(Date.now() / 1000) });
  }
}

/** Structural equality of two JSON values (a question as it came from Rust). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = Object.keys(ra);
  return (
    keys.length === Object.keys(rb).length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(rb, k) && sameJson(ra[k], rb[k]))
  );
}
