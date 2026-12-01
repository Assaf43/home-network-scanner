// Mirrors src-tauri/src/model.rs (serde camelCase). Timestamps are Unix seconds.
// MAC addresses are uppercase "AA:BB:CC:DD:EE:FF".

export type ConnectionKind = 'wired' | 'wifi' | 'other';

export interface HostInfo {
  localIp: string;
  prefixLen: number;
  gatewayIp: string | null;
  dnsServers: string[];
  connection: ConnectionKind;
  linkSpeedMbps: number | null;
  ipv6Enabled: boolean;
  /** A second connected adapter on a network linked to home; null with one adapter (and outside). */
  secondAdapter: SecondAdapter | null;
}

/** The second adapter of this PC (its network is the upstream network in `Snapshot.networks`). */
export interface SecondAdapter {
  localIp: string;
  prefixLen: number;
  gatewayIp: string | null;
  connection: ConnectionKind;
  linkSpeedMbps: number | null;
}

/** How this PC reaches a network: note `cable`, where `ConnectionKind` says `wired`. */
export type NetworkVia = 'cable' | 'wifi' | 'other';

/** `primary`: the network of the main router; `upstream`: the ISP router's network in front of it. */
export type NetworkRole = 'primary' | 'upstream';

/** One scanned network. `id` is what `Device.network` and `OfflineDevice.network` refer to. */
export interface NetworkInfo {
  id: number;
  /** CIDR, for example "192.168.1.0/24". */
  subnet: string;
  gatewayIp: string | null;
  gatewayMac: string | null;
  gatewayVendor: string | null;
  via: NetworkVia;
  role: NetworkRole;
}

/** The router in front of the main router, found by the upstream probe, whose network is not scanned. */
export interface UpstreamRouter {
  ip: string;
}

export type DeviceType =
  | 'desktop'
  | 'laptop'
  | 'phone'
  | 'tablet'
  | 'tv'
  | 'speaker'
  | 'printer'
  | 'console'
  | 'iot'
  | 'router'
  | 'extender'
  | 'other';

export interface PingResult {
  reachable: boolean;
  rttMs: number | null;
}

export interface Device {
  mac: string;
  ip: string;
  vendor: string | null;
  name: string | null;
  known: boolean;
  randomizedMac: boolean;
  isGateway: boolean;
  isThisPc: boolean;
  deviceType: DeviceType | null;
  firstSeen: number;
  lastSeen: number;
  /** The id of the network (in `Snapshot.networks`) the device is on. */
  network: number;
  /** The main router only: its address on the upstream network, when it is seen there too. */
  upstreamIp: string | null;
  /** The gateway of the upstream network (the ISP router). */
  isUpstreamRouter: boolean;
}

/** A device the app remembers that is not connected now (seen within the last 30 days). */
export interface OfflineDevice {
  mac: string;
  lastIp: string | null;
  vendor: string | null;
  name: string | null;
  known: boolean;
  randomizedMac: boolean;
  deviceType: DeviceType | null;
  firstSeen: number;
  lastSeen: number;
  /** The id of the scanned network its last IP belongs to. */
  network: number;
}

export interface PublicIpStatus {
  ip: string | null;
  changedSinceLast: boolean;
}

export interface LeftDevice {
  mac: string;
  name: string | null;
  vendor: string | null;
  lastSeen: number;
}

export interface Changes {
  joined: string[];
  left: string[];
  leftDevices: LeftDevice[];
  previousTakenAt: number | null;
}

export interface Snapshot {
  takenAt: number;
  host: HostInfo;
  publicIp: PublicIpStatus;
  devices: Device[];
  offlineDevices: OfflineDevice[];
  changes: Changes;
  /** `home` (recorded) or `outside` (memory only); a snapshot is never `unknown`. */
  place: SnapshotPlace;
  /** What the app knows about the network this scan ran on. */
  network: NetworkFacts;
  /** Every scanned network: the primary one first, then the upstream one when it is scanned too. */
  networks: NetworkInfo[];
  /** The ISP router found in front of the main router while its network is not scanned; else null. */
  upstream: UpstreamRouter | null;
}

/** Where the PC is: home, a network chosen as Outside, or one the owner has not answered for. */
export type Place = 'home' | 'outside' | 'unknown';
export type SnapshotPlace = Exclude<Place, 'unknown'>;

/** What the app knows about the network the PC is on. Any fact that cannot be read is null. */
export interface NetworkFacts {
  /** The Wi-Fi network name; null on a cable. Comes from outside the app: render as text in `<bdi>`. */
  name: string | null;
  connection: ConnectionKind;
  gatewayIp: string | null;
  gatewayMac: string | null;
  gatewayVendor: string | null;
  wifiSecurity: 'open' | 'secured' | null;
  /** Signal quality 0 to 100. */
  wifiSignal: number | null;
  /** "2.4 GHz", "5 GHz" or "6 GHz". */
  wifiBand: string | null;
  windowsCategory: 'public' | 'private' | 'domain' | null;
}

/** The question asked on a network that is neither home nor chosen as Outside. */
export interface NetworkQuestion {
  facts: NetworkFacts;
  /** Remembered devices that are on this network right now. */
  knownHere: number;
  /** Remembered devices in total. */
  knownTotal: number;
  looksLikeHome: boolean;
  /** Why it looks like home: the internet line first, else the known devices; null when it does not. */
  looksLikeHomeReason: LooksLikeHomeReason | null;
  /** This network's public IP compared with home's (the address itself is never sent). */
  internetLine: InternetLine;
  /** False when the router did not identify itself: then only "Outside" can be chosen. */
  canRemember: boolean;
  /** True when the router's MAC was read and is one the owner forgot in Settings. */
  routerForgotten: boolean;
}

export type LooksLikeHomeReason = 'line' | 'devices';

/** Whether a network leaves through the same public IP as home; `unknown` when either is not known. */
export type InternetLine = 'same' | 'different' | 'unknown';

/**
 * The question asked at home about a second adapter's network that could not be proven to be part
 * of home (the main router is not seen there). Answered with `answer_second_network`.
 */
export interface SecondNetworkQuestion {
  /** The Wi-Fi name of that adapter; null on a cable. Comes from outside the app: render in `<bdi>`. */
  name: string | null;
  connection: ConnectionKind;
  gatewayIp: string | null;
  /** Uppercase `AA:BB:CC:DD:EE:FF`; the answer names it. */
  gatewayMac: string;
  gatewayVendor: string | null;
  internetLine: InternetLine;
  /**
   * True when the main router is seen on that network. Only possible for a router the owner forgot
   * (any other network where the main router is seen is linked without asking).
   */
  mainRouterSeen: boolean;
  /** True when that network's router is one the owner forgot in Settings. */
  routerForgotten: boolean;
}

/**
 * The answer of `network_place`: `question` is set only for `unknown`; `secondNetwork` only at
 * home; `routerSilent` is true while home is kept although the router did not answer.
 */
export interface PlaceReport {
  place: Place;
  question: NetworkQuestion | null;
  secondNetwork: SecondNetworkQuestion | null;
  routerSilent: boolean;
}

/** The optional app lock (`lock_state`). `available`: Windows can confirm the owner on this PC. */
export interface LockState {
  enabled: boolean;
  locked: boolean;
  available: boolean;
}

/** What Windows answered when asked to confirm the owner. */
export type LockConfirmation = 'verified' | 'cancelled' | 'unavailable' | 'notNeeded';

/** The answer of `unlock` and `set_lock_enabled`. */
export interface LockAnswer {
  state: LockState;
  confirmation: LockConfirmation;
}

/** `main`: the main router; `isp`: the ISP router in front of it; `other`: any other home router. */
export type HomeRouterRole = 'main' | 'isp' | 'other';

/** One remembered home router (`home_networks`); `addedAt` is Unix seconds. */
export interface HomeRouter {
  mac: string;
  vendor: string | null;
  addedAt: number;
  role: HomeRouterRole;
  /** The PC is on this router's network right now. */
  hereNow: boolean;
}

/** One speed test result; `takenAt` is Unix seconds. */
export interface SpeedResult {
  takenAt: number;
  downMbps: number;
  upMbps: number;
  pingMs: number;
}
