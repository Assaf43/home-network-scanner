use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::adapter::ActiveAdapter;
use crate::changes::Subnet;
use crate::error::ScanError;
use crate::grace::{HomeGrace, MissCount};
use crate::link::{
    confirm_secondary, downstream_skip, drop_downstream, drop_forgotten, merge_seen, unforgotten_record, plan_secondary, scanned_home, secondary_inputs,
    DownstreamSecondary, LinkContext, ScannedHome, SecondaryInputs,
};
use crate::lock::LockMemory;
use crate::model::{
    Changes, Device, MacAddr, Neighbor, NetworkFacts, NetworkInfo, NetworkRole, NetworkVia, Place, PublicIpStatus,
    SecondAdapter, Snapshot, UpstreamRouter,
};
use crate::neighbors::{filter_neighbors, read_neighbor_table};
use crate::network::{
    check_same_network, current_network, read_adapter_neighbors, read_gateway_mac, resolve_gateway_mac_blocking, subnet_of,
    CurrentNetwork, ScanKind, NETWORK_CHANGED,
};
use crate::oui::{is_randomized, OuiDb};
use crate::probe::{upstream_router, ProbeMemo};
use crate::public_ip::fetch_public_ip;
use crate::store::{compare_ips, HomeSubnet, SeenDevice, Store};
use crate::sweep::{poke, sweep_targets};

/// Shared application state, managed by Tauri.
pub struct AppState {
    pub store: Mutex<Store>,
    pub oui: OuiDb,
    pub session: i64,
    /// The last public IP lookup and the network it was made on (memory only).
    pub public_ip_cache: Mutex<NetworkIpCache>,
    /// The devices of the last Outside scan (memory only, never stored).
    pub outside_look: Mutex<Option<OutsideLook>>,
    /// True while a scan runs; guards against overlapping scans.
    pub scan_in_progress: AtomicBool,
    /// True while a speed test runs; only one at a time.
    pub speed_in_progress: AtomicBool,
    /// The network the owner chose to look at as "Outside" during this run, by network key
    /// (the gateway MAC, or `no-mac:<network>/<prefix>`). Never stored.
    pub outside_choice: Mutex<Option<String>>,
    /// The last home proven by a gateway MAC read in this run and the consecutive checks that
    /// could not read the MAC since (the grace rule, `grace::apply_grace`). Never stored.
    pub home_grace: Mutex<HomeGrace>,
    /// The upstream probe's result for the current primary network (`probe::upstream_router`):
    /// one probe per primary gateway, again after `PROBE_RETRY_SECS` while it found nothing (a
    /// found hop stays for the run). The place report reads the hop without probing. Never stored.
    pub upstream_probe: Mutex<Option<ProbeMemo>>,
    /// The networks the last home scan of this run covered, for Ping and Wake. Never stored.
    pub home_networks: Mutex<Option<ScannedHome>>,
    /// A second network found behind the main router (downstream) and the primary network it was
    /// found on: not swept again on that primary network during this run. Never stored.
    pub downstream_secondary: Mutex<Option<DownstreamSecondary>>,
    /// The gateway MACs of the second networks the owner answered "No" for during this run
    /// (`answer_second_network(.., false)`): not asked about, looked up or linked again until
    /// restart. Never stored.
    pub declined_second: Mutex<Vec<MacAddr>>,
    /// The one public-IP lookup bound to a second adapter, per that network's gateway MAC, made
    /// only when its question has to be asked; a failure is kept too (at most one lookup per run
    /// and network). Never stored.
    pub second_ip_lookups: Mutex<HashMap<MacAddr, Option<String>>>,
    /// The app lock of this run (`lock::LockMemory`): locked from the start when the setting is
    /// on. Every command but the lock's own checks it first (`lock::guard`). Never stored.
    pub lock: Mutex<LockMemory>,
}

/// Holds an "in progress" flag (scan or speed test); releases it when dropped (also when the future is dropped).
pub struct BusyGuard<'a>(&'a AtomicBool);

impl<'a> BusyGuard<'a> {
    /// Takes the flag, or returns `None` when someone already holds it.
    pub fn try_acquire(flag: &'a AtomicBool) -> Option<BusyGuard<'a>> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| BusyGuard(flag))
    }
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// The last public IP lookup: `fetched_at` is set after every attempt, `ip` is `None` when it failed.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct PublicIpCache {
    pub ip: Option<String>,
    pub fetched_at: Option<i64>,
}

/// How long a successful public IP lookup is reused.
pub const PUBLIC_IP_TTL_SECS: i64 = 600;

/// How long a FAILED public IP lookup is remembered before the service is tried again.
pub const PUBLIC_IP_RETRY_SECS: i64 = 300;

/// True while the last attempt is recent enough to skip the service: a successful lookup is
/// fresh for `PUBLIC_IP_TTL_SECS`, a failed one (`ip == None`) for `PUBLIC_IP_RETRY_SECS`.
/// A clock that went backwards is never fresh.
pub fn public_ip_is_fresh(cache: &PublicIpCache, now: i64) -> bool {
    let Some(at) = cache.fetched_at else {
        return false;
    };
    let ttl = if cache.ip.is_some() { PUBLIC_IP_TTL_SECS } else { PUBLIC_IP_RETRY_SECS };
    now >= at && now - at < ttl
}

/// The public IP cache together with the key of the network the lookup was made on
/// (`CurrentNetwork::key`). A lookup is never reused on another network: the public IP of a
/// cafe must not be recorded at home, nor the home one shown at the cafe.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct NetworkIpCache {
    pub network_key: Option<String>,
    pub last: PublicIpCache,
}

/// The cached answer to reuse on network `key` at `now`: `Some(ip)` (where `ip` may be `None`
/// for a remembered failure) when the lookup was made on this network and is still fresh;
/// `None` when the service must be asked.
pub fn reusable_public_ip(cache: &NetworkIpCache, key: &str, now: i64) -> Option<Option<String>> {
    let same_network = cache.network_key.as_deref().is_some_and(|k| k.eq_ignore_ascii_case(key));
    (same_network && public_ip_is_fresh(&cache.last, now)).then(|| cache.last.ip.clone())
}

/// Remembers a lookup made on network `key` at `at`, replacing whatever was cached.
pub fn remember_public_ip(cache: &mut NetworkIpCache, key: &str, ip: Option<String>, at: i64) {
    *cache = NetworkIpCache {
        network_key: Some(key.to_string()),
        last: PublicIpCache { ip, fetched_at: Some(at) },
    };
}

/// The devices of the last Outside scan: MAC → IP, for the network `network_key` it was made
/// on. Lives in memory only; Ping outside resolves its target from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutsideLook {
    pub network_key: String,
    pub ips: HashMap<MacAddr, Ipv4Addr>,
}

impl OutsideLook {
    /// The look of an Outside snapshot's devices on network `network_key`.
    pub fn from_devices(network_key: &str, devices: &[Device]) -> OutsideLook {
        // The devices come from typed MACs and IPs, so every entry parses; anything that
        // would not is simply left out (it then cannot be pinged).
        let ips = devices
            .iter()
            .filter_map(|d| Some((d.mac.parse::<MacAddr>().ok()?, d.ip.parse::<Ipv4Addr>().ok()?)))
            .collect();
        OutsideLook { network_key: network_key.to_string(), ips }
    }
}

/// True while the look still describes where the PC is: the place is Outside and the
/// network key is the one the look was made on.
pub fn look_is_current(look: &OutsideLook, place: Place, key: &str) -> bool {
    place == Place::Outside && look.network_key.eq_ignore_ascii_case(key)
}

/// Drops the look once it no longer describes where the PC is.
pub fn prune_look(slot: &mut Option<OutsideLook>, place: Place, key: &str) {
    if slot.as_ref().is_some_and(|l| !look_is_current(l, place, key)) {
        *slot = None;
    }
}

/// Reads the IEEE OUI CSV from disk into a vendor table.
pub fn load_oui_file(path: &std::path::Path) -> Result<OuiDb, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(OuiDb::from_csv(&text))
}

/// Turns the neighbor table into the devices seen by this scan: this PC (from the
/// adapter's own MAC and IP) plus every neighbor, with the gateway flagged.
pub fn build_seen(neighbors: &[Neighbor], adapter: &ActiveAdapter, oui: &OuiDb) -> Vec<SeenDevice> {
    let mut seen = Vec::with_capacity(neighbors.len() + 1);
    seen.push(SeenDevice {
        mac: adapter.mac.to_string(),
        ip: adapter.local_ip.to_string(),
        vendor: oui.vendor(&adapter.mac).map(str::to_string),
        randomized_mac: is_randomized(&adapter.mac),
        is_gateway: false,
        is_this_pc: true,
        network: 0,
        upstream_ip: None,
        is_upstream_router: false,
    });
    for n in neighbors.iter().filter(|n| n.mac != adapter.mac) {
        seen.push(SeenDevice {
            mac: n.mac.to_string(),
            ip: n.ip.to_string(),
            vendor: oui.vendor(&n.mac).map(str::to_string),
            randomized_mac: is_randomized(&n.mac),
            is_gateway: adapter.gateway == Some(n.ip),
            is_this_pc: false,
            network: 0,
            upstream_ip: None,
            is_upstream_router: false,
        });
    }
    seen
}

pub(crate) fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The snapshot of an Outside scan, built from what the OS showed and nothing else: every
/// device is "known" (nothing is flagged as new outside), has no name and no type, and was
/// first and last seen `now`; no changes, no offline devices; the public IP is never compared.
/// This PC and the gateway are flagged as at home; a randomized MAC never gets a vendor.
pub fn build_outside_snapshot(
    adapter: &ActiveAdapter,
    neighbors: &[Neighbor],
    oui: &OuiDb,
    public_ip: Option<String>,
    network: NetworkFacts,
    now: i64,
) -> Snapshot {
    // Keep the first occurrence of each MAC, as a home scan does.
    let mut taken: HashSet<String> = HashSet::new();
    let mut devices: Vec<Device> = build_seen(neighbors, adapter, oui)
        .into_iter()
        .filter(|d| taken.insert(d.mac.clone()))
        .map(|d| Device {
            mac: d.mac,
            ip: d.ip,
            vendor: d.vendor,
            name: None,
            known: true,
            randomized_mac: d.randomized_mac,
            is_gateway: d.is_gateway,
            is_this_pc: d.is_this_pc,
            device_type: None,
            first_seen: now,
            last_seen: now,
            network: 0,
            upstream_ip: None,
            is_upstream_router: false,
        })
        .collect();
    devices.sort_by(|a, b| compare_ips(&a.ip, &b.ip));
    Snapshot {
        taken_at: now,
        host: adapter.info.clone(),
        public_ip: PublicIpStatus { ip: public_ip, changed_since_last: false },
        devices,
        offline_devices: Vec::new(),
        changes: Changes { joined: Vec::new(), left: Vec::new(), left_devices: Vec::new(), previous_taken_at: None },
        place: Place::Outside,
        networks: vec![primary_network_info(adapter, &network)],
        network,
        upstream: None,
    }
}

/// The primary network's entry of `Snapshot::networks` (id 0): the adapter's subnet and how
/// this PC reaches it, the gateway from the network facts.
pub fn primary_network_info(adapter: &ActiveAdapter, facts: &NetworkFacts) -> NetworkInfo {
    NetworkInfo {
        id: 0,
        subnet: cidr(adapter.local_ip, adapter.prefix_len),
        gateway_ip: facts.gateway_ip.clone(),
        gateway_mac: facts.gateway_mac.clone(),
        gateway_vendor: facts.gateway_vendor.clone(),
        via: NetworkVia::of(adapter.info.connection),
        role: NetworkRole::Primary,
    }
}

/// The network of `local_ip`/`prefix_len` in CIDR form, for example `192.168.1.0/24`.
pub fn cidr(local_ip: Ipv4Addr, prefix_len: u8) -> String {
    let (net, prefix) = subnet_of(local_ip, prefix_len);
    format!("{net}/{prefix}")
}

/// The devices of the upstream network (id 1) as the second adapter's neighbor table shows them:
/// its gateway is flagged as the upstream router; the adapter's own MAC is left out (this PC is
/// listed once, on the primary network).
pub fn build_upstream_seen(neighbors: &[Neighbor], adapter: &ActiveAdapter, oui: &OuiDb) -> Vec<SeenDevice> {
    neighbors
        .iter()
        .filter(|n| n.mac != adapter.mac)
        .map(|n| SeenDevice {
            mac: n.mac.to_string(),
            ip: n.ip.to_string(),
            vendor: oui.vendor(&n.mac).map(str::to_string),
            randomized_mac: is_randomized(&n.mac),
            is_gateway: false,
            is_this_pc: false,
            network: 1,
            upstream_ip: None,
            is_upstream_router: adapter.gateway == Some(n.ip),
        })
        .collect()
}

/// The upstream network's entry of `Snapshot::networks` (id 1).
pub fn upstream_network_info(s: &SecondaryInputs, oui: &OuiDb) -> NetworkInfo {
    NetworkInfo {
        id: 1,
        subnet: cidr(s.adapter.local_ip, s.adapter.prefix_len),
        gateway_ip: s.adapter.gateway.map(|g| g.to_string()),
        gateway_mac: s.gateway_mac.map(|m| m.to_string()),
        gateway_vendor: s.gateway_mac.and_then(|m| oui.vendor(&m)).map(str::to_string),
        via: NetworkVia::of(s.adapter.info.connection),
        role: NetworkRole::Upstream,
    }
}

/// The router found by the upstream probe, reported only when none of `networks` has it as its
/// gateway (this PC has no adapter on its network).
pub fn upstream_router_entry(hop: Option<Ipv4Addr>, networks: &[NetworkInfo]) -> Option<UpstreamRouter> {
    let ip = hop?.to_string();
    (!networks.iter().any(|n| n.gateway_ip.as_deref() == Some(ip.as_str()))).then_some(UpstreamRouter { ip })
}

/// What one scan read from the OS (and the public IP service), before it is turned into a
/// snapshot.
pub struct ScanInputs {
    pub adapter: ActiveAdapter,
    pub neighbors: Vec<Neighbor>,
    pub public_ip: Option<String>,
    /// This PC's MACs (uppercase): every adapter's.
    pub pc_macs: Vec<String>,
    pub network: NetworkFacts,
    pub now: i64,
    /// The second home network (home only; an Outside scan ignores it).
    pub secondary: Option<SecondaryInputs>,
    /// The upstream probe's private hop (home only).
    pub upstream_hop: Option<Ipv4Addr>,
}

/// A finished scan: the snapshot and, for an Outside scan, the look to keep in memory; for a home
/// scan, the Ping/Wake record of the networks it actually wrote (after `drop_forgotten`).
pub struct ScanOutcome {
    pub snapshot: Snapshot,
    pub look: Option<OutsideLook>,
    pub home: Option<ScannedHome>,
}

/// Turns the inputs into the snapshot. Home merges the primary and the upstream network into one
/// list (`merge_seen`), records it in the store under `session` (one scan row), remembers a
/// router linked by proof (`LinkReason::Proof`; never a forgotten one), and lists offline devices
/// of both networks. A home scan whose main router (`network_key`) was forgotten meanwhile writes
/// nothing (`"NETWORK_CHANGED"`); a second network whose router was forgotten meanwhile is not
/// written (`link::drop_forgotten`). Outside never
/// touches `store` (it is not even locked), ignores any second network and returns the look for
/// `network_key` instead.
pub fn finish_scan(
    kind: ScanKind,
    inputs: ScanInputs,
    oui: &OuiDb,
    store: &Mutex<Store>,
    session: i64,
    network_key: &str,
) -> Result<ScanOutcome, String> {
    let ScanInputs { adapter, neighbors, public_ip, pc_macs, network, now, secondary, upstream_hop } = inputs;
    match kind {
        ScanKind::Outside => {
            let snapshot = build_outside_snapshot(&adapter, &neighbors, oui, public_ip, network, now);
            let look = OutsideLook::from_devices(network_key, &snapshot.devices);
            Ok(ScanOutcome { snapshot, look: Some(look), home: None })
        }
        ScanKind::Home => {
            // The store stays locked from this check to the last read: a Forget made while the
            // scan ran wins over the plan made before it. A forgotten main router is no home any
            // more (nothing is written); a second network whose router was forgotten is dropped.
            let guard = store.lock().map_err(|_| "SQL: store lock poisoned".to_string())?;
            let forgotten = guard.forgotten_routers().map_err(|e| e.to_string())?;
            if forgotten.iter().any(|f| f.eq_ignore_ascii_case(network_key)) {
                return Err(NETWORK_CHANGED.to_string());
            }
            let secondary = drop_forgotten(secondary, &forgotten);
            let upstream_seen = secondary
                .as_ref()
                .map(|s| build_upstream_seen(&s.neighbors, &s.adapter, oui))
                .unwrap_or_default();
            let seen = merge_seen(build_seen(&neighbors, &adapter, oui), upstream_seen, &pc_macs);
            let mut subnets = vec![HomeSubnet {
                id: 0,
                local_ip: adapter.local_ip,
                prefix_len: adapter.prefix_len,
                gateway_ip: adapter.gateway.map(|g| g.to_string()),
            }];
            if let Some(s) = &secondary {
                subnets.push(HomeSubnet {
                    id: 1,
                    local_ip: s.adapter.local_ip,
                    prefix_len: s.adapter.prefix_len,
                    gateway_ip: s.adapter.gateway.map(|g| g.to_string()),
                });
            }
            let (record, offline_devices) = {
                let covered: Vec<Subnet> = subnets.iter().map(|n| Subnet::of(n.local_ip, n.prefix_len)).collect();
                let record = guard
                    .record_scan(now, session, public_ip.as_deref(), &seen, &covered)
                    .map_err(|e| e.to_string())?;
                if let Some(mac) = secondary.as_ref().and_then(|s| s.add_home_router) {
                    // The automatic add refuses a forgotten router by itself (defence in depth:
                    // `drop_forgotten` already dropped such a network under this same lock).
                    guard.add_home_router_by_proof(&mac.to_string(), now).map_err(|e| e.to_string())?;
                }
                let current: HashSet<String> = record.devices.iter().map(|d| d.mac.clone()).collect();
                let offline = guard
                    .offline_devices(now, &current, &pc_macs, &subnets)
                    .map_err(|e| e.to_string())?;
                (record, offline)
            };
            drop(guard);
            // The Ping/Wake record of exactly what was written (a network dropped above is not in it).
            let home = scanned_home(network_key, secondary.as_ref());
            let mut networks = vec![primary_network_info(&adapter, &network)];
            let mut host = adapter.info;
            if let Some(s) = &secondary {
                networks.push(upstream_network_info(s, oui));
                host.second_adapter = Some(SecondAdapter {
                    local_ip: s.adapter.info.local_ip.clone(),
                    prefix_len: s.adapter.prefix_len,
                    gateway_ip: s.adapter.info.gateway_ip.clone(),
                    connection: s.adapter.info.connection,
                    link_speed_mbps: s.adapter.info.link_speed_mbps,
                });
            }
            let upstream = upstream_router_entry(upstream_hop, &networks);
            let snapshot = Snapshot {
                taken_at: now,
                host,
                public_ip: PublicIpStatus {
                    ip: public_ip,
                    changed_since_last: record.public_ip_changed,
                },
                devices: record.devices,
                offline_devices,
                changes: record.changes,
                place: Place::Home,
                network,
                networks,
                upstream,
            };
            Ok(ScanOutcome { snapshot, look: None, home: Some(home) })
        }
    }
}

/// One full scan of `net`. At home: the upstream probe (once per run and primary gateway, again
/// after `PROBE_RETRY_SECS` while it found nothing), the choice of a second home network
/// (`plan_secondary` with the linking rule `second_network_decision`, on a blocking thread: it may
/// send one datagram to a candidate's gateway; the proof is read passively from that adapter's
/// neighbor rows; a network to ask about is not swept). Then the sweep of every included network through its own
/// adapter, one read of the neighbor table, the public IP (cached per network for
/// `PUBLIC_IP_TTL_SECS`), the re-check of both networks, the downstream check of the second one
/// (`drop_downstream`) and `finish_scan`. The caller has decided
/// `kind` from the place (an unknown network never gets here; Outside never probes and scans the
/// primary adapter only). No lock is held across an `.await`; the store lock is taken after the
/// last one.
pub async fn run_scan(
    kind: ScanKind,
    net: CurrentNetwork,
    network: NetworkFacts,
    state: &AppState,
) -> Result<ScanOutcome, String> {
    let adapter = net.adapter.clone();
    let (upstream_hop, plan) = match kind {
        ScanKind::Outside => (None, None),
        ScanKind::Home => {
            let hop = upstream_router(&state.upstream_probe, &net.key, adapter.local_ip).await?;
            let (routers, forgotten) = {
                let store = state.store.lock().map_err(|_| "SQL: store lock poisoned".to_string())?;
                (store.home_routers().map_err(|e| e.to_string())?, store.forgotten_routers().map_err(|e| e.to_string())?)
            };
            let skip = {
                let memo = state.downstream_secondary.lock().map_err(|_| "STATE: downstream lock poisoned".to_string())?;
                downstream_skip(memo.as_ref(), &net.key)
            };
            let declined = state.declined_second.lock().map_err(|_| "STATE: declined lock poisoned".to_string())?.clone();
            let (place, graced, main_router) = (net.place, net.graced, net.gateway_mac);
            let (primary, others) = (adapter.clone(), net.others.clone());
            let plan = tauri::async_runtime::spawn_blocking(move || {
                let ctx = LinkContext {
                    place,
                    graced,
                    main_router,
                    home_routers: &routers,
                    upstream_hop: hop,
                    declined: &declined,
                    forgotten: &forgotten,
                };
                plan_secondary(&ctx, &primary, &others, skip, resolve_gateway_mac_blocking, read_adapter_neighbors).linked
            })
            .await
            .map_err(|e| format!("OS: {e}"))?;
            (hop, plan)
        }
    };

    let mut sweeps = vec![(adapter.local_ip, sweep_targets(adapter.local_ip, adapter.prefix_len))];
    if let Some(p) = &plan {
        sweeps.push((p.adapter.local_ip, sweep_targets(p.adapter.local_ip, p.adapter.prefix_len)));
    }
    poke(&sweeps).await;
    let raw = read_neighbor_table().map_err(|e: ScanError| e.to_string())?;
    let neighbors = filter_neighbors(raw.clone(), adapter.if_index, adapter.local_ip, adapter.prefix_len);
    let secondary = plan.map(|p| secondary_inputs(p, raw));

    let decision_time = unix_now();
    let cached = {
        let cache = state.public_ip_cache.lock().map_err(|_| "STATE: cache lock poisoned".to_string())?;
        reusable_public_ip(&cache, &net.key, decision_time)
    };
    let (public_ip, fetched) = match cached {
        Some(ip) => (ip, false),
        None => (fetch_public_ip().await.map(|ip| ip.to_string()), true),
    };

    // The sweep and the lookup take seconds and the laptop may have moved: finish only on the
    // network the scan started on, and a home scan only while the router still gives its MAC
    // (never on grace). This is the last await; nothing has been written yet.
    let now_net = current_network(state, MissCount::Keep).await?;
    check_same_network(&net.key, net.place, &now_net.key, now_net.place, now_net.graced).map_err(str::to_string)?;
    // The second network must still be the one that was swept; otherwise its results are dropped
    // and the primary network is written alone. Its gateway MAC is read passively here.
    let secondary = confirm_secondary(secondary, &now_net.others, |a| {
        let gateway = a.gateway?;
        read_gateway_mac(a.if_index, gateway)
    });

    if fetched {
        let mut cache = state.public_ip_cache.lock().map_err(|_| "STATE: cache lock poisoned".to_string())?;
        remember_public_ip(&mut cache, &net.key, public_ip.clone(), decision_time);
    }

    // This PC's MACs (every adapter's), read with the adapters at the start and at the end.
    let mut pc_macs: Vec<String> = Vec::new();
    for mac in net.pc_macs.iter().chain(&now_net.pc_macs) {
        let mac = mac.to_string();
        if !pc_macs.contains(&mac) {
            pc_macs.push(mac);
        }
    }

    // A second network whose router is a device of the primary network is behind the main router
    // (downstream, not a second home network): dropped like a lost one, and not swept again on this
    // primary network.
    let (secondary, downstream) = drop_downstream(secondary, &neighbors, &pc_macs);
    if let Some(gateway_mac) = downstream {
        *state.downstream_secondary.lock().map_err(|_| "STATE: downstream lock poisoned".to_string())? =
            Some(DownstreamSecondary { primary_key: net.key.clone(), gateway_mac });
    }

    let inputs = ScanInputs { adapter, neighbors, public_ip, pc_macs, network, now: unix_now(), secondary, upstream_hop };
    let outcome = finish_scan(kind, inputs, &state.oui, &state.store, state.session, &net.key)?;
    record_home_networks(&state.store, &state.home_networks, outcome.home.clone())?;
    Ok(outcome)
}

/// Sets the Ping/Wake record of a finished home scan (`home`; `None`, an Outside scan, leaves the
/// record as it is), keeping only what is not forgotten (`link::unforgotten_record`). One lock at a
/// time: the forgotten list is read from the store in its own statement, then the record is set;
/// then the list is read once more and the record (whatever it is by then) filtered again.
/// `forget_router` writes the store before it clears the record, so a Forget whose store write
/// comes before the second read is caught by that read, and one whose store write comes after it
/// clears the record after this function wrote it. No window remains in which a Forget is undone;
/// between the set and the second filter the record may hold, for an instant, a network forgotten
/// in that same instant.
pub fn record_home_networks(
    store: &Mutex<Store>,
    networks: &Mutex<Option<ScannedHome>>,
    home: Option<ScannedHome>,
) -> Result<(), String> {
    let Some(home) = home else {
        return Ok(());
    };
    let forgotten = read_forgotten(store)?;
    *networks.lock().map_err(|_| "STATE: networks lock poisoned".to_string())? = unforgotten_record(home, &forgotten);
    let forgotten = read_forgotten(store)?;
    let mut slot = networks.lock().map_err(|_| "STATE: networks lock poisoned".to_string())?;
    *slot = slot.take().and_then(|h| unforgotten_record(h, &forgotten));
    Ok(())
}

/// The forgotten routers, the store lock taken alone.
fn read_forgotten(store: &Mutex<Store>) -> Result<Vec<String>, String> {
    store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .forgotten_routers()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ConnectionKind, HostInfo};

    fn test_adapter(ip: &str, mac: &str, gateway: Option<&str>) -> ActiveAdapter {
        ActiveAdapter {
            if_index: 1,
            mac: mac.parse().unwrap(),
            local_ip: ip.parse().unwrap(),
            prefix_len: 24,
            gateway: gateway.map(|g| g.parse().unwrap()),
            info: HostInfo {
                local_ip: ip.to_string(),
                prefix_len: 24,
                gateway_ip: gateway.map(str::to_string),
                dns_servers: vec![],
                connection: ConnectionKind::Wired,
                link_speed_mbps: None,
                ipv6_enabled: false,
                second_adapter: None,
            },
        }
    }

    fn neighbor(ip: &str, mac: &str) -> Neighbor {
        Neighbor { ip: ip.parse().unwrap(), mac: mac.parse().unwrap() }
    }

    fn cache(ip: Option<&str>, fetched_at: Option<i64>) -> PublicIpCache {
        PublicIpCache { ip: ip.map(str::to_string), fetched_at }
    }

    #[test]
    fn never_fetched_cache_is_not_fresh() {
        assert!(!public_ip_is_fresh(&cache(None, None), 1_000));
    }

    #[test]
    fn cache_is_fresh_until_the_ttl_is_reached() {
        let c = cache(Some("203.0.113.4"), Some(1_000));
        assert!(public_ip_is_fresh(&c, 1_000));
        assert!(public_ip_is_fresh(&c, 1_000 + PUBLIC_IP_TTL_SECS - 1));
        assert!(!public_ip_is_fresh(&c, 1_000 + PUBLIC_IP_TTL_SECS));
    }

    #[test]
    fn failed_lookup_is_fresh_for_the_shorter_retry_backoff() {
        let c = cache(None, Some(1_000));
        assert!(public_ip_is_fresh(&c, 1_000));
        assert!(public_ip_is_fresh(&c, 1_000 + PUBLIC_IP_RETRY_SECS - 1));
        assert!(!public_ip_is_fresh(&c, 1_000 + PUBLIC_IP_RETRY_SECS));
        assert_eq!(PUBLIC_IP_RETRY_SECS, 300);
    }

    #[test]
    fn failed_lookup_clock_going_backwards_is_not_fresh() {
        assert!(!public_ip_is_fresh(&cache(None, Some(1_000)), 900));
    }

    #[test]
    fn clock_going_backwards_is_not_fresh() {
        assert!(!public_ip_is_fresh(&cache(Some("203.0.113.4"), Some(1_000)), 900));
    }

    #[test]
    fn adds_this_pc_and_flags_gateway() {
        let adapter = test_adapter("192.168.50.20", "AA:AA:AA:00:00:20", Some("192.168.50.1"));
        let n = vec![Neighbor { ip: "192.168.50.1".parse().unwrap(), mac: "A4:5E:60:00:00:01".parse().unwrap() }];
        let seen = build_seen(&n, &adapter, &OuiDb::from_csv(""));
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().any(|d| d.is_this_pc && d.ip == "192.168.50.20"));
        assert!(seen.iter().any(|d| d.is_gateway && d.ip == "192.168.50.1"));
    }

    #[test]
    fn randomized_neighbor_is_flagged_and_has_no_vendor() {
        let adapter = test_adapter("192.168.50.20", "AA:AA:AA:00:00:20", Some("192.168.50.1"));
        let csv = "Registry,Assignment,Organization Name,Organization Address\nMA-L,DA7000,Acme,X\n";
        let n = vec![neighbor("192.168.50.9", "DA:70:00:00:00:09")];
        let seen = build_seen(&n, &adapter, &OuiDb::from_csv(csv));
        let d = seen.iter().find(|d| d.ip == "192.168.50.9").unwrap();
        assert!(d.randomized_mac);
        assert_eq!(d.vendor, None);
    }

    #[test]
    fn no_gateway_means_nobody_is_flagged() {
        let adapter = test_adapter("192.168.50.20", "AA:AA:AA:00:00:20", None);
        let n = vec![neighbor("192.168.50.1", "A4:5E:60:00:00:01")];
        let seen = build_seen(&n, &adapter, &OuiDb::from_csv(""));
        assert!(seen.iter().all(|d| !d.is_gateway));
    }

    #[test]
    fn vendor_comes_from_the_oui_table_for_every_entry() {
        let adapter = test_adapter("192.168.50.20", "A4:5E:60:00:00:20", Some("192.168.50.1"));
        let csv = "Registry,Assignment,Organization Name,Organization Address\nMA-L,A45E60,Acme,X\n";
        let n = vec![neighbor("192.168.50.1", "A4:5E:60:00:00:01")];
        let seen = build_seen(&n, &adapter, &OuiDb::from_csv(csv));
        assert!(seen.iter().all(|d| d.vendor.as_deref() == Some("Acme")));
    }

    #[test]
    fn neighbor_with_this_pcs_mac_is_dropped() {
        let adapter = test_adapter("192.168.50.20", "AA:AA:AA:00:00:20", Some("192.168.50.1"));
        let n = vec![neighbor("192.168.50.21", "AA:AA:AA:00:00:20")];
        let seen = build_seen(&n, &adapter, &OuiDb::from_csv(""));
        assert_eq!(seen.len(), 1);
        assert!(seen[0].is_this_pc);
        assert_eq!(seen[0].ip, "192.168.50.20");
    }

    #[test]
    fn loads_the_bundled_oui_file() {
        let path = std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/resources/oui.csv"));
        let db = load_oui_file(path).unwrap();
        assert!(db.len() > 30_000, "only {} entries", db.len());
        let mac: MacAddr = "00:00:0C:00:00:01".parse().unwrap();
        assert!(db.vendor(&mac).unwrap().contains("Cisco"));
    }

    #[test]
    fn missing_oui_file_is_an_error() {
        assert!(load_oui_file(std::path::Path::new("no/such/oui.csv")).is_err());
    }

    #[test]
    fn scan_and_speed_flags_are_independent() {
        let scan = AtomicBool::new(false);
        let speed = AtomicBool::new(false);
        let _scan_guard = BusyGuard::try_acquire(&scan).expect("scan acquire");
        let speed_guard = BusyGuard::try_acquire(&speed).expect("speed acquire while scanning");
        assert!(BusyGuard::try_acquire(&speed).is_none());
        drop(speed_guard);
        assert!(!speed.load(Ordering::SeqCst));
        assert!(scan.load(Ordering::SeqCst));
    }

    // ---- network-keyed public IP cache ----

    const NET_A: &str = "A8:00:00:00:00:01";
    const NET_B: &str = "no-mac:10.0.0.0/24";

    fn keyed(key: Option<&str>, ip: Option<&str>, at: Option<i64>) -> NetworkIpCache {
        NetworkIpCache { network_key: key.map(str::to_string), last: cache(ip, at) }
    }

    #[test]
    fn a_fresh_lookup_is_reused_on_its_own_network() {
        let c = keyed(Some(NET_A), Some("203.0.113.77"), Some(1_000));
        assert_eq!(reusable_public_ip(&c, NET_A, 1_000 + 10), Some(Some("203.0.113.77".to_string())));
        // a remembered failure is reused too (the service is not asked again yet)
        let f = keyed(Some(NET_A), None, Some(1_000));
        assert_eq!(reusable_public_ip(&f, NET_A, 1_000 + 10), Some(None));
    }

    #[test]
    fn a_lookup_is_never_reused_on_another_network() {
        let c = keyed(Some(NET_A), Some("203.0.113.77"), Some(1_000));
        assert_eq!(reusable_public_ip(&c, NET_B, 1_000 + 10), None);
        assert_eq!(reusable_public_ip(&c, "A8:00:00:00:00:02", 1_000 + 10), None);
        let f = keyed(Some(NET_A), None, Some(1_000));
        assert_eq!(reusable_public_ip(&f, NET_B, 1_000 + 10), None);
    }

    #[test]
    fn a_stale_or_empty_cache_is_not_reused() {
        let c = keyed(Some(NET_A), Some("203.0.113.77"), Some(1_000));
        assert_eq!(reusable_public_ip(&c, NET_A, 1_000 + PUBLIC_IP_TTL_SECS), None);
        assert_eq!(reusable_public_ip(&NetworkIpCache::default(), NET_A, 1_000), None);
        // a lookup without a network key (cannot happen, but) is never reused
        assert_eq!(reusable_public_ip(&keyed(None, Some("203.0.113.77"), Some(1_000)), NET_A, 1_000), None);
    }

    #[test]
    fn remembering_replaces_the_lookup_of_the_previous_network() {
        let mut c = keyed(Some(NET_A), Some("203.0.113.77"), Some(1_000));
        remember_public_ip(&mut c, NET_B, Some("198.51.100.9".into()), 2_000);
        assert_eq!(c, keyed(Some(NET_B), Some("198.51.100.9"), Some(2_000)));
        assert_eq!(reusable_public_ip(&c, NET_A, 2_001), None);
        assert_eq!(reusable_public_ip(&c, NET_B, 2_001), Some(Some("198.51.100.9".to_string())));
    }

    // ---- the Outside snapshot ----

    fn facts() -> NetworkFacts {
        NetworkFacts {
            name: Some("Cafe".into()),
            connection: ConnectionKind::Wifi,
            gateway_ip: Some("10.0.0.1".into()),
            gateway_mac: Some(NET_A.into()),
            gateway_vendor: Some("Acme".into()),
            wifi_security: None,
            wifi_signal: Some(60),
            wifi_band: None,
            windows_category: None,
        }
    }

    fn cafe_adapter() -> ActiveAdapter {
        let mut a = test_adapter("10.0.0.37", "A8:00:00:00:00:37", Some("10.0.0.1"));
        a.info.connection = ConnectionKind::Wifi;
        a
    }

    fn cafe_neighbors() -> Vec<Neighbor> {
        vec![
            neighbor("10.0.0.20", "DA:70:00:00:00:20"), // randomized, its prefix is in the table
            neighbor("10.0.0.1", NET_A),               // gateway
            neighbor("10.0.0.9", "A8:00:00:00:00:09"),
            neighbor("10.0.0.10", "A8:00:00:00:00:09"), // the same MAC twice: first one wins
        ]
    }

    fn cafe_oui() -> OuiDb {
        OuiDb::from_csv(
            "Registry,Assignment,Organization Name,Organization Address\nMA-L,A80000,Acme,X\nMA-L,DA7000,Fake Corp,X\n",
        )
    }

    #[test]
    fn outside_snapshot_lists_what_was_seen_and_nothing_remembered() {
        let snap = build_outside_snapshot(
            &cafe_adapter(),
            &cafe_neighbors(),
            &cafe_oui(),
            Some("198.51.100.9".into()),
            facts(),
            5_000,
        );
        assert_eq!(snap.place, Place::Outside);
        assert_eq!(snap.network, facts());
        assert_eq!(snap.taken_at, 5_000);
        assert_eq!(snap.host, cafe_adapter().info);
        assert_eq!(snap.public_ip, PublicIpStatus { ip: Some("198.51.100.9".into()), changed_since_last: false });
        assert!(snap.offline_devices.is_empty());
        assert_eq!(snap.changes, Changes { joined: vec![], left: vec![], left_devices: vec![], previous_taken_at: None });

        let ips: Vec<&str> = snap.devices.iter().map(|d| d.ip.as_str()).collect();
        assert_eq!(ips, ["10.0.0.1", "10.0.0.9", "10.0.0.20", "10.0.0.37"], "sorted by IP, duplicate MAC once");
        for d in &snap.devices {
            assert!(d.known, "{}: nothing is new outside", d.mac);
            assert_eq!(d.name, None);
            assert_eq!(d.device_type, None);
            assert_eq!((d.first_seen, d.last_seen), (5_000, 5_000));
        }
        let by_ip = |ip: &str| snap.devices.iter().find(|d| d.ip == ip).unwrap();
        assert!(by_ip("10.0.0.1").is_gateway);
        assert!(!by_ip("10.0.0.1").is_this_pc);
        assert!(by_ip("10.0.0.37").is_this_pc);
        assert_eq!(snap.devices.iter().filter(|d| d.is_gateway || d.is_this_pc).count(), 2);
        assert_eq!(by_ip("10.0.0.9").vendor.as_deref(), Some("Acme"));
        let random = by_ip("10.0.0.20");
        assert!(random.randomized_mac);
        assert_eq!(random.vendor, None, "never a vendor for a randomized MAC");
    }

    #[test]
    fn outside_snapshot_without_a_public_ip_reports_none() {
        let snap = build_outside_snapshot(&cafe_adapter(), &[], &cafe_oui(), None, facts(), 1);
        assert_eq!(snap.public_ip, PublicIpStatus { ip: None, changed_since_last: false });
        assert_eq!(snap.devices.len(), 1);
        assert!(snap.devices[0].is_this_pc);
    }

    // ---- the Outside look ----

    #[test]
    fn the_look_maps_every_device_to_its_ip_for_its_network() {
        let snap = build_outside_snapshot(&cafe_adapter(), &cafe_neighbors(), &cafe_oui(), None, facts(), 1);
        let look = OutsideLook::from_devices(NET_A, &snap.devices);
        assert_eq!(look.network_key, NET_A);
        assert_eq!(look.ips.len(), 4);
        assert_eq!(look.ips.get(&"A8:00:00:00:00:09".parse().unwrap()), Some(&"10.0.0.9".parse().unwrap()));
        assert_eq!(look.ips.get(&"A8:00:00:00:00:37".parse().unwrap()), Some(&"10.0.0.37".parse().unwrap()));
    }

    #[test]
    fn the_look_holds_only_while_outside_on_its_own_network() {
        let look = OutsideLook { network_key: NET_A.into(), ips: HashMap::new() };
        assert!(look_is_current(&look, Place::Outside, NET_A));
        assert!(look_is_current(&look, Place::Outside, &NET_A.to_lowercase()));
        assert!(!look_is_current(&look, Place::Outside, NET_B));
        assert!(!look_is_current(&look, Place::Home, NET_A));
        assert!(!look_is_current(&look, Place::Unknown, NET_A));
    }

    #[test]
    fn prune_drops_a_look_that_no_longer_applies() {
        let look = OutsideLook { network_key: NET_A.into(), ips: HashMap::new() };
        let mut slot = Some(look.clone());
        prune_look(&mut slot, Place::Outside, NET_A);
        assert_eq!(slot, Some(look.clone()));
        prune_look(&mut slot, Place::Outside, NET_B);
        assert_eq!(slot, None);
        let mut slot = Some(look.clone());
        prune_look(&mut slot, Place::Home, NET_A);
        assert_eq!(slot, None);
        let mut slot = Some(look);
        prune_look(&mut slot, Place::Unknown, NET_A);
        assert_eq!(slot, None);
        let mut empty = None;
        prune_look(&mut empty, Place::Outside, NET_A);
        assert_eq!(empty, None);
    }

    // ---- the store is untouched outside ----

    fn home_inputs(now: i64) -> ScanInputs {
        let adapter = test_adapter("192.168.50.20", "A8:00:00:00:00:20", Some("192.168.50.1"));
        ScanInputs {
            neighbors: vec![neighbor("192.168.50.1", "A8:00:00:00:00:01"), neighbor("192.168.50.7", "A8:00:00:00:00:07")],
            public_ip: Some("203.0.113.77".into()),
            pc_macs: vec![adapter.mac.to_string()],
            network: NetworkFacts { connection: ConnectionKind::Wired, ..facts() },
            adapter,
            now,
            secondary: None,
            upstream_hop: None,
        }
    }

    fn cafe_inputs(now: i64) -> ScanInputs {
        let adapter = cafe_adapter();
        ScanInputs {
            neighbors: cafe_neighbors(),
            public_ip: Some("198.51.100.9".into()),
            pc_macs: vec![adapter.mac.to_string()],
            network: facts(),
            adapter,
            now,
            secondary: None,
            upstream_hop: None,
        }
    }

    /// A store with a home history: two sessions of scans, a renamed device, a speed result,
    /// a home router and a setting.
    fn home_store() -> Mutex<Store> {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        finish_scan(ScanKind::Home, home_inputs(1_000), &cafe_oui(), &store, 1, "A8:00:00:00:00:01").unwrap();
        finish_scan(ScanKind::Home, home_inputs(2_000), &cafe_oui(), &store, 2, "A8:00:00:00:00:01").unwrap();
        {
            let s = store.lock().unwrap();
            s.rename_device("A8:00:00:00:00:07", "טלוויזיה").unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:01", 900).unwrap();
            s.set_setting("example", "kept").unwrap();
            s.save_speed(&crate::model::SpeedResult { taken_at: 1_500, down_mbps: 100.0, up_mbps: 20.0, ping_ms: 9.0 })
                .unwrap();
        }
        store
    }

    #[test]
    fn an_outside_scan_leaves_every_table_untouched() {
        let store = home_store();
        let (counts, rows) = {
            let s = store.lock().unwrap();
            // a forgotten router too, so that table has a row to protect
            s.add_home_router_by_owner("A8:00:00:00:03:01", 800).unwrap();
            s.forget_home_router("A8:00:00:00:03:01", 850).unwrap();
            (s.row_counts(), s.dump())
        };
        assert!(counts.iter().all(|(_, n)| *n > 0), "every table has rows to protect: {counts:?}");
        let tables: Vec<&str> = counts.iter().map(|(t, _)| t.as_str()).collect();
        assert_eq!(
            tables,
            ["devices", "forgotten_routers", "home_routers", "scan_devices", "scans", "settings", "speed_tests"],
            "read from sqlite_master"
        );

        // The same MAC as a home device appears outside too: its home row must not move.
        let mut inputs = cafe_inputs(3_000);
        inputs.neighbors.push(neighbor("10.0.0.7", "A8:00:00:00:00:07"));
        let out = finish_scan(ScanKind::Outside, inputs, &cafe_oui(), &store, 3, NET_A).unwrap();

        let s = store.lock().unwrap();
        assert_eq!(s.row_counts(), counts);
        assert_eq!(s.dump(), rows, "no row changed");
        let tv = out.snapshot.devices.iter().find(|d| d.mac == "A8:00:00:00:00:07").unwrap();
        assert_eq!(tv.name, None, "the home name is not shown outside");
        assert_eq!(out.snapshot.place, Place::Outside);
        let look = out.look.expect("an Outside scan returns its look");
        assert_eq!(look.network_key, NET_A);
        assert_eq!(look.ips.get(&"A8:00:00:00:00:07".parse().unwrap()), Some(&"10.0.0.7".parse().unwrap()));
    }

    #[test]
    fn an_outside_scan_works_on_an_empty_store_and_writes_nothing() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        finish_scan(ScanKind::Outside, cafe_inputs(3_000), &cafe_oui(), &store, 1, NET_A).unwrap();
        let s = store.lock().unwrap();
        assert!(s.row_counts().iter().all(|(_, n)| *n == 0), "{:?}", s.row_counts());
    }

    #[test]
    fn a_home_scan_still_records_and_reports_home() {
        let store = home_store();
        let before = store.lock().unwrap().row_counts();
        let out = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &store, 3, "A8:00:00:00:00:01").unwrap();
        assert!(out.look.is_none());
        assert_eq!(out.snapshot.place, Place::Home);
        assert_eq!(out.snapshot.network.connection, ConnectionKind::Wired);
        assert_eq!(out.snapshot.taken_at, 4_000);
        let tv = out.snapshot.devices.iter().find(|d| d.mac == "A8:00:00:00:00:07").unwrap();
        assert_eq!(tv.name.as_deref(), Some("טלוויזיה"));
        assert_eq!(out.snapshot.changes.previous_taken_at, Some(2_000));
        let after = store.lock().unwrap().row_counts();
        let scans = |c: &[(String, i64)]| c.iter().find(|(t, _)| t == "scans").map(|(_, n)| *n);
        assert_eq!(scans(&after), scans(&before).map(|n| n + 1), "a home scan is recorded");
    }

    #[test]
    fn scan_guard_allows_one_holder_and_releases_on_drop() {
        let flag = AtomicBool::new(false);
        let first = BusyGuard::try_acquire(&flag).expect("first acquire");
        assert!(BusyGuard::try_acquire(&flag).is_none());
        drop(first);
        let again = BusyGuard::try_acquire(&flag);
        assert!(again.is_some());
        assert!(flag.load(Ordering::SeqCst));
        drop(again);
        assert!(!flag.load(Ordering::SeqCst));
    }

    // ---- more than one network ----

    use crate::link::plan_secondary;
    use crate::neighbors::{filter_neighbors, NeighborState, RawNeighbor};

    const MAIN: &str = "A8:00:00:00:00:01"; // the main router, already a home router in home_store()
    const ISP: &str = "A8:00:00:00:01:01";
    const PC_WIFI: &str = "A8:00:00:00:01:30";

    fn raw(ip: &str, mac: &str, if_index: u32) -> RawNeighbor {
        let mac: MacAddr = mac.parse().unwrap();
        RawNeighbor { ip: ip.parse().unwrap(), mac: mac.0.to_vec(), if_index, state: NeighborState::Reachable }
    }

    fn wifi_adapter(ip: &str, gateway: &str) -> ActiveAdapter {
        let mut a = test_adapter(ip, PC_WIFI, Some(gateway));
        a.if_index = 18;
        a.info.connection = ConnectionKind::Wifi;
        a.info.link_speed_mbps = Some(433);
        a
    }

    /// The neighbor table of a PC cabled to the main router with its Wi-Fi on the ISP router's
    /// network (if 18), plus rows of the primary adapter (if 1) that must stay out of network 1.
    fn two_network_table() -> Vec<RawNeighbor> {
        vec![
            raw("192.168.1.1", ISP, 18),
            raw("192.168.1.20", MAIN, 18), // the main router's upstream side
            raw("192.168.1.9", "A8:00:00:00:01:09", 18),
            raw("192.168.1.30", PC_WIFI, 18), // this PC's own address
            raw("10.0.0.5", "A8:00:00:00:01:05", 18), // not in the subnet
            raw("192.168.50.7", "A8:00:00:00:00:07", 1),
            raw("192.168.1.77", "A8:00:00:00:00:77", 1), // another interface
        ]
    }

    fn rows(store: &Mutex<Store>) -> Vec<String> {
        store.lock().unwrap().dump()
    }

    fn routers_of(store: &Mutex<Store>) -> Vec<String> {
        store.lock().unwrap().home_routers().unwrap()
    }

    /// The plan of a home scan with `others` adapters, the probe's `hop` and gateway MACs read by
    /// `mac_of` (as `run_scan` makes it: the main router is MAIN, the proof is read from `table`),
    /// turned into `ScanInputs` with the neighbor table `table`.
    fn home_scan_inputs(
        store: &Mutex<Store>,
        others: &[ActiveAdapter],
        hop: Option<&str>,
        mac_of: impl FnMut(&ActiveAdapter) -> Option<MacAddr>,
        table: Vec<RawNeighbor>,
        now: i64,
    ) -> ScanInputs {
        let mut inputs = home_inputs(now);
        let hop = hop.map(|h| h.parse().unwrap());
        let routers = routers_of(store);
        let forgotten = store.lock().unwrap().forgotten_routers().unwrap();
        let ctx = LinkContext {
            place: Place::Home,
            graced: false,
            main_router: Some(MAIN.parse().unwrap()),
            home_routers: &routers,
            upstream_hop: hop,
            declined: &[],
            forgotten: &forgotten,
        };
        let rows = |a: &ActiveAdapter| filter_neighbors(table.clone(), a.if_index, a.local_ip, a.prefix_len);
        let plan = plan_secondary(&ctx, &inputs.adapter, others, None, mac_of, rows).linked;
        inputs.secondary = plan.map(|p| secondary_inputs(p, table));
        inputs.upstream_hop = hop;
        inputs.pc_macs.push(PC_WIFI.to_string());
        inputs
    }

    #[test]
    fn a_single_adapter_home_scan_is_the_part_1_result_plus_one_network() {
        let store = home_store();
        let out = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &store, 3, MAIN).unwrap();
        let snap = out.snapshot;
        let ips: Vec<(&str, bool, bool)> = snap.devices.iter().map(|d| (d.ip.as_str(), d.is_gateway, d.is_this_pc)).collect();
        assert_eq!(ips, [("192.168.50.1", true, false), ("192.168.50.7", false, false), ("192.168.50.20", false, true)]);
        assert!(snap.devices.iter().all(|d| d.network == 0 && d.upstream_ip.is_none() && !d.is_upstream_router));
        assert_eq!(snap.host, home_inputs(4_000).adapter.info, "no second adapter");
        assert_eq!(snap.host.second_adapter, None);
        assert_eq!(
            snap.networks,
            vec![NetworkInfo {
                id: 0,
                subnet: "192.168.50.0/24".into(),
                gateway_ip: Some("10.0.0.1".into()), // from the (made-up) facts
                gateway_mac: Some(NET_A.into()),
                gateway_vendor: Some("Acme".into()),
                via: NetworkVia::Cable,
                role: NetworkRole::Primary,
            }]
        );
        assert_eq!(snap.upstream, None);
        assert!(snap.offline_devices.iter().all(|d| d.network == 0));
    }

    #[test]
    fn a_single_adapter_with_an_upstream_router_found_shows_it_dashed() {
        let store = home_store();
        let mut inputs = home_inputs(4_000);
        inputs.upstream_hop = Some("192.168.1.1".parse().unwrap());
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;
        assert_eq!(snap.upstream, Some(UpstreamRouter { ip: "192.168.1.1".into() }));
        assert_eq!(snap.networks.len(), 1);
    }

    #[test]
    fn the_upstream_router_is_reported_only_without_a_network_behind_it() {
        let net = |gw: &str| NetworkInfo {
            id: 1,
            subnet: "192.168.1.0/24".into(),
            gateway_ip: Some(gw.into()),
            gateway_mac: None,
            gateway_vendor: None,
            via: NetworkVia::Wifi,
            role: NetworkRole::Upstream,
        };
        let hop = Some("192.168.1.1".parse().unwrap());
        assert_eq!(upstream_router_entry(None, &[]), None);
        assert_eq!(upstream_router_entry(hop, &[]), Some(UpstreamRouter { ip: "192.168.1.1".into() }));
        assert_eq!(upstream_router_entry(hop, &[net("192.168.1.1")]), None);
        assert_eq!(upstream_router_entry(hop, &[net("192.168.1.254")]), Some(UpstreamRouter { ip: "192.168.1.1".into() }));
    }

    #[test]
    fn an_unrelated_second_adapter_leaves_snapshot_store_and_home_routers_as_a_single_adapter_scan() {
        let (single, double) = (home_store(), home_store());
        let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();

        // a cafe Wi-Fi on the second adapter: its gateway is neither a home router nor the hop
        let cafe = wifi_adapter("10.0.0.37", "10.0.0.1");
        let stranger = "A8:00:00:00:09:01";
        let table = vec![raw("10.0.0.1", stranger, 18), raw("10.0.0.9", "A8:00:00:00:00:09", 18)];
        let inputs = home_scan_inputs(&double, &[cafe], Some("192.168.1.1"), |_| Some(stranger.parse().unwrap()), table, 4_000);
        assert!(inputs.secondary.is_none(), "never swept");
        let mut inputs = inputs;
        inputs.upstream_hop = None; // compared with a single-adapter scan without a hop
        let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();

        assert_eq!(with.snapshot, alone.snapshot, "nothing of the cafe is shown");
        assert_eq!(rows(&double), rows(&single), "nothing of the cafe is stored");
        assert_eq!(routers_of(&double), vec![MAIN.to_string()]);
    }

    #[test]
    fn a_linked_upstream_network_is_merged_recorded_once_and_its_router_remembered() {
        let store = home_store();
        let scans_before = store.lock().unwrap().row_counts();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let inputs =
            home_scan_inputs(&store, &[wifi], Some("192.168.1.1"), |_| Some(ISP.parse().unwrap()), two_network_table(), 4_000);
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;

        // networks, upstream, host
        assert_eq!(snap.networks.len(), 2);
        assert_eq!(snap.networks[0].role, NetworkRole::Primary);
        assert_eq!(
            snap.networks[1],
            NetworkInfo {
                id: 1,
                subnet: "192.168.1.0/24".into(),
                gateway_ip: Some("192.168.1.1".into()),
                gateway_mac: Some(ISP.into()),
                gateway_vendor: Some("Acme".into()),
                via: NetworkVia::Wifi,
                role: NetworkRole::Upstream,
            }
        );
        assert_eq!(snap.upstream, None, "the hop is network 1's gateway");
        assert_eq!(
            snap.host.second_adapter,
            Some(SecondAdapter {
                local_ip: "192.168.1.30".into(),
                prefix_len: 24,
                gateway_ip: Some("192.168.1.1".into()),
                connection: ConnectionKind::Wifi,
                link_speed_mbps: Some(433),
            })
        );
        assert_eq!(snap.host.local_ip, "192.168.50.20");

        // one row per device
        let by_mac = |m: &str| snap.devices.iter().filter(|d| d.mac == m).collect::<Vec<_>>();
        let main = by_mac(MAIN);
        assert_eq!(main.len(), 1);
        assert_eq!((main[0].ip.as_str(), main[0].network, main[0].is_gateway), ("192.168.50.1", 0, true));
        assert_eq!(main[0].upstream_ip.as_deref(), Some("192.168.1.20"));
        let isp = by_mac(ISP);
        assert_eq!(isp.len(), 1);
        assert_eq!((isp[0].ip.as_str(), isp[0].network, isp[0].is_upstream_router), ("192.168.1.1", 1, true));
        assert!(!isp[0].known, "a new device of the upstream network is new like any other");
        assert!(by_mac(PC_WIFI).is_empty(), "this PC is listed once");
        assert_eq!(snap.devices.iter().filter(|d| d.is_this_pc).count(), 1);
        let ips: Vec<(&str, u8)> = snap.devices.iter().map(|d| (d.ip.as_str(), d.network)).collect();
        assert_eq!(
            ips,
            [("192.168.1.1", 1), ("192.168.1.9", 1), ("192.168.50.1", 0), ("192.168.50.7", 0), ("192.168.50.20", 0)],
            "nothing from another interface or outside the subnet"
        );

        // the store: one scan row, the upstream devices with their own last IP, the ISP router
        // remembered as a home router (linked by proof: the main router is seen on that network)
        let after = store.lock().unwrap().row_counts();
        let n = |c: &[(String, i64)], t: &str| c.iter().find(|(x, _)| x == t).map(|(_, n)| *n);
        assert_eq!(n(&after, "scans"), n(&scans_before, "scans").map(|n| n + 1));
        assert_eq!(routers_of(&store), vec![MAIN.to_string(), ISP.to_string()]);
        let s = store.lock().unwrap();
        assert_eq!(s.device_last_ip(ISP).unwrap().as_deref(), Some("192.168.1.1"));
        assert_eq!(s.device_last_ip(MAIN).unwrap().as_deref(), Some("192.168.50.1"));
        assert!(!s.device_exists(PC_WIFI).unwrap());
    }

    #[test]
    fn a_device_of_the_upstream_network_goes_offline_on_its_network() {
        let store = home_store();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let inputs = home_scan_inputs(&store, &[wifi.clone()], Some("192.168.1.1"), |_| Some(ISP.parse().unwrap()), two_network_table(), 4_000);
        finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap();
        // the extender is gone in the next scan; it is listed offline on network 1
        let table: Vec<RawNeighbor> = two_network_table().into_iter().filter(|r| r.ip.to_string() != "192.168.1.9").collect();
        let inputs = home_scan_inputs(&store, &[wifi], Some("192.168.1.1"), |_| Some(ISP.parse().unwrap()), table, 5_000);
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 4, MAIN).unwrap().snapshot;
        let off: Vec<(&str, u8)> = snap.offline_devices.iter().map(|d| (d.mac.as_str(), d.network)).collect();
        assert_eq!(off, [("A8:00:00:00:01:09", 1)]);
        // without the second network its address is in no scanned network: not listed
        let snap = finish_scan(ScanKind::Home, home_inputs(6_000), &cafe_oui(), &store, 5, MAIN).unwrap().snapshot;
        assert!(snap.offline_devices.iter().all(|d| d.mac != "A8:00:00:00:01:09"));
        assert!(snap.offline_devices.iter().all(|d| d.mac != ISP), "the upstream router is never an offline row here");
    }

    #[test]
    fn a_router_linked_by_rule_a_or_without_a_readable_mac_adds_no_home_router() {
        // (a): the ISP router is already a home router
        let store = home_store();
        store.lock().unwrap().add_home_router_by_owner(ISP, 950).unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let inputs = home_scan_inputs(&store, &[wifi.clone()], None, |_| Some(ISP.parse().unwrap()), two_network_table(), 4_000);
        assert!(inputs.secondary.is_some(), "linked by rule (a) without any probe result");
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;
        assert_eq!(snap.networks[1].role, NetworkRole::Upstream);
        assert_eq!(routers_of(&store), vec![MAIN.to_string(), ISP.to_string()]);
        // (b) with the gateway MAC unreadable: included, nothing remembered
        let store = home_store();
        let inputs = home_scan_inputs(&store, &[wifi], Some("192.168.1.1"), |_| None, two_network_table(), 4_000);
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;
        assert_eq!(snap.networks.len(), 2);
        assert_eq!(snap.networks[1].gateway_mac, None);
        assert_eq!(snap.networks[1].gateway_vendor, None);
        assert_eq!(routers_of(&store), vec![MAIN.to_string()]);
    }

    #[test]
    fn a_second_network_lost_mid_scan_writes_the_primary_network_alone() {
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let isp: MacAddr = ISP.parse().unwrap();
        let changed_gateway = wifi_adapter("192.168.1.30", "192.168.1.254");
        let cases: [(&str, Vec<ActiveAdapter>, Option<MacAddr>); 3] = [
            ("adapter gone", vec![], Some(isp)),
            ("gateway IP changed", vec![changed_gateway], Some(isp)),
            ("gateway MAC changed", vec![wifi.clone()], Some("A8:00:00:00:09:01".parse().unwrap())),
        ];
        for (what, now_others, now_mac) in cases {
            let (single, double) = (home_store(), home_store());
            let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
            let mut inputs = home_scan_inputs(&double, &[wifi.clone()], Some("192.168.1.1"), |_| Some(isp), two_network_table(), 4_000);
            assert!(inputs.secondary.is_some());
            inputs.secondary = confirm_secondary(inputs.secondary, &now_others, |_| now_mac);
            assert!(inputs.secondary.is_none(), "{what}");
            inputs.upstream_hop = None;
            let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
            assert_eq!(with.snapshot, alone.snapshot, "{what}");
            assert_eq!(rows(&double), rows(&single), "{what}: nothing of the lost network is stored");
            assert_eq!(routers_of(&double), vec![MAIN.to_string()], "{what}");
        }
        // unchanged: kept
        let store = home_store();
        let inputs = home_scan_inputs(&store, &[wifi.clone()], Some("192.168.1.1"), |_| Some(isp), two_network_table(), 4_000);
        assert!(confirm_secondary(inputs.secondary, &[wifi], |_| Some(isp)).is_some());
    }

    #[test]
    fn a_second_network_behind_the_main_router_writes_the_primary_network_alone() {
        // Reversed setup (downstream): the second adapter's router (A8:..:07) is a device of the
        // primary network. It is linked (here by proof) and swept, then dropped before writing.
        let down: MacAddr = "A8:00:00:00:00:07".parse().unwrap();
        let lan = wifi_adapter("10.1.0.30", "10.1.0.1");
        // (made-up: the main router is seen there too, so the plan links it by proof)
        let table = vec![
            raw("10.1.0.1", "A8:00:00:00:00:07", 18),
            raw("10.1.0.9", "A8:00:00:00:02:09", 18),
            raw("10.1.0.20", MAIN, 18),
        ];
        let (single, double) = (home_store(), home_store());
        let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
        let mut inputs = home_scan_inputs(&double, &[lan], Some("10.1.0.1"), |_| Some(down), table, 4_000);
        assert_eq!(inputs.secondary.as_ref().and_then(|s| s.add_home_router), Some(down), "linked and would be remembered");
        let (kept, found) = drop_downstream(inputs.secondary, &inputs.neighbors, &inputs.pc_macs);
        assert!(kept.is_none());
        assert_eq!(found, Some(down));
        inputs.secondary = kept;
        inputs.upstream_hop = None;
        let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
        assert_eq!(with.snapshot, alone.snapshot);
        assert_eq!(rows(&double), rows(&single), "nothing of the dropped network is stored");
        assert_eq!(routers_of(&double), vec![MAIN.to_string()], "no home router added");
    }

    #[test]
    fn an_upstream_second_network_passes_the_downstream_check() {
        // the main router's MAC is seen on the second network; the ISP router is not on the primary
        let store = home_store();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let isp: MacAddr = ISP.parse().unwrap();
        let inputs = home_scan_inputs(&store, &[wifi], Some("192.168.1.1"), |_| Some(isp), two_network_table(), 4_000);
        assert!(inputs.secondary.as_ref().is_some_and(|s| s.neighbors.iter().any(|n| n.mac.to_string() == MAIN)));
        let (kept, found) = drop_downstream(inputs.secondary, &inputs.neighbors, &inputs.pc_macs);
        assert_eq!(kept.map(|s| s.gateway_mac), Some(Some(isp)));
        assert_eq!(found, None);
    }

    #[test]
    fn outside_with_two_adapters_scans_the_primary_alone_and_writes_nothing() {
        let store = home_store();
        let before = rows(&store);
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        // plan_secondary refuses outside; even a second network handed in is ignored
        let routers = [ISP.to_string()];
        let ctx = LinkContext {
            place: Place::Outside,
            graced: false,
            main_router: None,
            home_routers: &routers,
            upstream_hop: None,
            declined: &[],
            forgotten: &[],
        };
        let plan = plan_secondary(&ctx, &cafe_adapter(), &[wifi.clone()], None, |_| {
            panic!("nothing is sent to a second network outside")
        }, |_| panic!("nothing is read of a second network outside"));
        assert_eq!(plan, crate::link::SecondPlan::default());
        let mut inputs = cafe_inputs(3_000);
        inputs.secondary = Some(SecondaryInputs {
            adapter: wifi,
            gateway_mac: Some(ISP.parse().unwrap()),
            neighbors: vec![neighbor("192.168.1.9", "A8:00:00:00:01:09")],
            add_home_router: Some(ISP.parse().unwrap()),
        });
        inputs.upstream_hop = Some("192.168.1.1".parse().unwrap());
        let out = finish_scan(ScanKind::Outside, inputs, &cafe_oui(), &store, 3, NET_A).unwrap();
        let reference = finish_scan(ScanKind::Outside, cafe_inputs(3_000), &cafe_oui(), &store, 3, NET_A).unwrap();
        assert_eq!(out.snapshot, reference.snapshot);
        assert_eq!(out.snapshot.networks.len(), 1);
        assert_eq!(out.snapshot.networks[0].role, NetworkRole::Primary);
        assert_eq!(out.snapshot.networks[0].subnet, "10.0.0.0/24");
        assert_eq!(out.snapshot.upstream, None);
        assert!(out.snapshot.devices.iter().all(|d| d.network == 0));
        assert_eq!(rows(&store), before, "nothing written");
    }

    // ---- proof and changes per network ----

    #[test]
    fn an_upstream_network_without_proof_is_neither_swept_nor_stored() {
        // An IP match alone is no proof: the second adapter's gateway IP is the hop, but the main
        // router is not in that adapter's neighbor rows. Nothing of it is shown, stored or remembered.
        let (single, double) = (home_store(), home_store());
        let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let table: Vec<RawNeighbor> = two_network_table().into_iter().filter(|r| r.mac != MAIN.parse::<MacAddr>().unwrap().0.to_vec()).collect();
        let mut inputs =
            home_scan_inputs(&double, &[wifi], Some("192.168.1.1"), |_| Some(ISP.parse().unwrap()), table, 4_000);
        assert!(inputs.secondary.is_none(), "an IP match alone is not swept");
        inputs.upstream_hop = None;
        let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
        assert_eq!(with.snapshot, alone.snapshot);
        assert_eq!(rows(&double), rows(&single));
        assert_eq!(routers_of(&double), vec![MAIN.to_string()], "no home router added on an IP match");
    }

    #[test]
    fn connecting_the_second_adapter_reports_no_device_of_its_network_as_joined() {
        // home_store(): sessions 1 and 2 scanned the primary network alone
        let store = home_store();
        store.lock().unwrap().add_home_router_by_owner(ISP, 950).unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let inputs = home_scan_inputs(&store, &[wifi], None, |_| Some(ISP.parse().unwrap()), two_network_table(), 4_000);
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;
        assert_eq!(snap.networks.len(), 2, "linked by rule (a)");
        assert!(snap.changes.joined.is_empty(), "{:?}", snap.changes.joined);
        assert!(snap.changes.left.is_empty());
        assert!(snap.devices.iter().any(|d| d.network == 1 && !d.known), "still new devices, only not joined");
        // the next session without the second adapter: nothing of its network has left
        let snap = finish_scan(ScanKind::Home, home_inputs(5_000), &cafe_oui(), &store, 4, MAIN).unwrap().snapshot;
        assert!(snap.changes.left.is_empty(), "{:?}", snap.changes.left);
        assert!(snap.changes.joined.is_empty());
    }

    // ---- forget must stick ----

    use crate::commands::{record_network_answer, record_second_answer};
    use crate::network::{decide_place, Answer, NETWORK_CHANGED};
    use crate::routers::{forget_router, home_network_rows};

    const OLD: &str = "A8:00:00:00:03:01"; // a router of another home, remembered once

    /// Forgets `mac` as the Settings panel does (`routers::forget_router`), at 3 500.
    fn forget(store: &Mutex<Store>, mac: &str) {
        forget_router(store, &Mutex::new(HomeGrace::default()), &Mutex::new(None), mac, 3_500).unwrap();
    }

    fn forgotten_of(store: &Mutex<Store>) -> Vec<String> {
        store.lock().unwrap().forgotten_routers().unwrap()
    }

    /// `home_store()` with `mac` remembered by the owner at 950 and then forgotten.
    fn store_forgetting(mac: &str) -> Mutex<Store> {
        let store = home_store();
        store.lock().unwrap().add_home_router_by_owner(mac, 950).unwrap();
        forget(&store, mac);
        store
    }

    /// The MACs the Settings list shows (`home_networks`) for `store`.
    fn listed(store: &Mutex<Store>) -> Vec<String> {
        let rows = store.lock().unwrap().home_router_rows().unwrap();
        home_network_rows(&rows, Some(MAIN.parse().unwrap()), None, &cafe_oui()).into_iter().map(|r| r.mac).collect()
    }

    #[test]
    fn after_forget_the_next_home_scan_neither_sweeps_nor_stores_that_network_even_with_the_proof() {
        let isp: MacAddr = ISP.parse().unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        // with the hop the probe found (the proof holds: the main router is seen there) and without
        for hop in [Some("192.168.1.1"), None] {
            let (single, double) = (store_forgetting(ISP), store_forgetting(ISP));
            let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
            let mut inputs = home_scan_inputs(&double, &[wifi.clone()], hop, |_| Some(isp), two_network_table(), 4_000);
            assert!(inputs.secondary.is_none(), "{hop:?}: not linked, so not swept");
            inputs.upstream_hop = None;
            let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
            assert_eq!(with.snapshot, alone.snapshot, "{hop:?}: nothing of it is shown");
            assert_eq!(rows(&double), rows(&single), "{hop:?}: nothing of it is stored");
            assert_eq!(routers_of(&double), [MAIN], "{hop:?}: not re-added");
            assert_eq!(forgotten_of(&double), [ISP], "{hop:?}");
            assert_eq!(listed(&double), [MAIN], "{hop:?}: the Settings list does not show it again");
        }
    }

    #[test]
    fn a_scan_planned_before_the_forget_writes_the_primary_network_alone_and_does_not_re_add_the_router() {
        let isp: MacAddr = ISP.parse().unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        for case in ["linked by rule (a)", "linked by proof"] {
            let single = store_forgetting(ISP);
            let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
            let double = home_store();
            let mut inputs = if case == "linked by rule (a)" {
                // the ISP router was a home router when the scan planned its second network
                double.lock().unwrap().add_home_router_by_owner(ISP, 950).unwrap();
                let inputs = home_scan_inputs(&double, &[wifi.clone()], None, |_| Some(isp), two_network_table(), 4_000);
                assert_eq!(inputs.secondary.as_ref().map(|s| s.add_home_router), Some(None), "{case}");
                forget(&double, ISP);
                inputs
            } else {
                // a plan made by proof, with the router to remember; meanwhile it is forgotten
                let inputs = home_scan_inputs(&home_store(), &[wifi.clone()], Some("192.168.1.1"), |_| Some(isp), two_network_table(), 4_000);
                assert_eq!(inputs.secondary.as_ref().and_then(|s| s.add_home_router), Some(isp), "{case}");
                double.lock().unwrap().add_home_router_by_owner(ISP, 950).unwrap();
                forget(&double, ISP);
                inputs
            };
            inputs.upstream_hop = None;
            let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
            assert_eq!(with.snapshot, alone.snapshot, "{case}");
            assert_eq!(rows(&double), rows(&single), "{case}: nothing of the forgotten router's network is stored");
            assert_eq!(routers_of(&double), [MAIN], "{case}");
            assert_eq!(forgotten_of(&double), [ISP], "{case}");
        }
    }

    #[test]
    fn a_proof_with_an_unreadable_mac_planned_before_a_forget_is_not_written() {
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let single = store_forgetting(OLD);
        let alone = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &single, 3, MAIN).unwrap();
        // planned with nothing forgotten: linked by proof without a readable gateway MAC
        let double = home_store();
        let mut inputs = home_scan_inputs(&double, &[wifi.clone()], Some("192.168.1.1"), |_| None, two_network_table(), 4_000);
        assert!(inputs.secondary.is_some());
        // then a router is forgotten: this network might be it
        double.lock().unwrap().add_home_router_by_owner(OLD, 950).unwrap();
        forget(&double, OLD);
        inputs.upstream_hop = None;
        let with = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &double, 3, MAIN).unwrap();
        assert_eq!(with.snapshot, alone.snapshot);
        assert_eq!(rows(&double), rows(&single));
        // and a fresh plan while that router is forgotten does not take it either
        let inputs = home_scan_inputs(&double, &[wifi], Some("192.168.1.1"), |_| None, two_network_table(), 5_000);
        assert!(inputs.secondary.is_none());
    }

    #[test]
    fn a_home_scan_whose_main_router_was_forgotten_meanwhile_writes_nothing() {
        let store = home_store();
        forget(&store, MAIN);
        let before = rows(&store);
        let result = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &store, 3, MAIN);
        assert_eq!(result.err().as_deref(), Some(NETWORK_CHANGED));
        assert_eq!(rows(&store), before, "no scan, no device, no home router");
        assert!(routers_of(&store).is_empty());
        // in any case of the key
        let result = finish_scan(ScanKind::Home, home_inputs(4_000), &cafe_oui(), &store, 3, &MAIN.to_lowercase());
        assert_eq!(result.err().as_deref(), Some(NETWORK_CHANGED));
        // an Outside look of that network is no home write and still works
        assert!(finish_scan(ScanKind::Outside, home_inputs(4_000), &cafe_oui(), &store, 3, MAIN).is_ok());
        assert_eq!(rows(&store), before);
    }

    #[test]
    fn yes_to_the_second_network_unforgets_the_router_and_the_next_scan_links_it_by_rule_a() {
        let isp: MacAddr = ISP.parse().unwrap();
        let store = store_forgetting(ISP);
        let declined = Mutex::new(Vec::new());
        record_second_answer(&store, &declined, isp, true, 3_600).unwrap();
        assert_eq!(routers_of(&store), [MAIN, ISP]);
        assert!(forgotten_of(&store).is_empty(), "never in both tables");
        assert!(declined.lock().unwrap().is_empty());
        assert_eq!(listed(&store), [MAIN, ISP]);
        // no probe result needed: linked by rule (a), nothing more to remember
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let inputs = home_scan_inputs(&store, &[wifi], None, |_| Some(isp), two_network_table(), 4_000);
        assert_eq!(inputs.secondary.as_ref().map(|s| s.add_home_router), Some(None));
        let snap = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap().snapshot;
        assert_eq!(snap.networks.len(), 2);
        assert_eq!(snap.networks[1].gateway_mac.as_deref(), Some(ISP));
    }

    #[test]
    fn no_to_the_second_network_keeps_the_router_forgotten_and_its_network_silent_for_the_run() {
        let isp: MacAddr = ISP.parse().unwrap();
        let store = store_forgetting(ISP);
        let declined = Mutex::new(Vec::new());
        let before = rows(&store);
        record_second_answer(&store, &declined, isp, false, 3_600).unwrap();
        record_second_answer(&store, &declined, isp, false, 3_700).unwrap();
        assert_eq!(rows(&store), before, "nothing written");
        assert_eq!(*declined.lock().unwrap(), [isp], "remembered once, for this run");
        // neither asked about nor linked again, with the proof or without a hop, its rows unread
        let routers = routers_of(&store);
        let forgotten = forgotten_of(&store);
        let declined = declined.lock().unwrap().clone();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        for hop in [Some("192.168.1.1".parse().unwrap()), None] {
            let ctx = LinkContext {
                place: Place::Home,
                graced: false,
                main_router: Some(MAIN.parse().unwrap()),
                home_routers: &routers,
                upstream_hop: hop,
                declined: &declined,
                forgotten: &forgotten,
            };
            let plan = plan_secondary(&ctx, &home_inputs(4_000).adapter, &[wifi.clone()], None, |_| Some(isp), |_| {
                panic!("a declined network's rows are not read")
            });
            assert_eq!(plan, crate::link::SecondPlan::default(), "{hop:?}");
        }
    }

    #[test]
    fn a_forgotten_main_router_is_unknown_and_only_at_home_brings_it_back() {
        let store = store_forgetting(OLD);
        forget(&store, MAIN);
        assert_eq!(decide_place(Some(MAIN), &routers_of(&store), None), Place::Unknown, "the question appears");
        // Outside: kept in memory only, the router stays forgotten
        let choice = Mutex::new(None);
        let before = rows(&store);
        record_network_answer(&store, &choice, Answer::Outside, Some(MAIN.to_string()), MAIN.to_string(), 3_600).unwrap();
        assert_eq!(rows(&store), before, "nothing written");
        assert_eq!(choice.lock().unwrap().as_deref(), Some(MAIN));
        assert_eq!(forgotten_of(&store), [MAIN, OLD], "both forgotten at 3 500: MAC order");
        assert_eq!(decide_place(Some(MAIN), &routers_of(&store), Some(MAIN)), Place::Outside);
        // At home: remembered again and gone from the forgotten list; the Outside choice is cleared
        record_network_answer(&store, &choice, Answer::Home, Some(MAIN.to_string()), MAIN.to_string(), 3_700).unwrap();
        assert_eq!(routers_of(&store), [MAIN]);
        assert_eq!(forgotten_of(&store), [OLD], "only the router he said yes to");
        assert_eq!(*choice.lock().unwrap(), None);
        assert_eq!(decide_place(Some(MAIN), &routers_of(&store), None), Place::Home);
        // At home without a gateway MAC writes nothing
        let before = rows(&store);
        assert!(record_network_answer(&store, &choice, Answer::Home, None, "no-mac:192.168.50.0/24".into(), 3_800).is_err());
        assert_eq!(rows(&store), before);
    }

    // ---- fix round 1: the Ping/Wake record after a Forget ----

    use crate::link::ScannedSecondary;

    /// The record of a home scan of MAIN with the ISP router's network as its second network.
    fn record_with_isp(gateway_mac: Option<&str>) -> ScannedHome {
        ScannedHome {
            primary_key: MAIN.to_string(),
            secondary: Some(ScannedSecondary {
                if_index: 18,
                local_ip: "192.168.1.30".parse().unwrap(),
                prefix_len: 24,
                gateway_ip: Some("192.168.1.1".parse().unwrap()),
                gateway_mac: gateway_mac.map(|m| m.parse().unwrap()),
            }),
        }
    }

    #[test]
    fn a_scan_in_flight_does_not_put_a_network_forgotten_meanwhile_back_into_the_ping_wake_record() {
        // the composition run_scan makes: finish_scan, then the record it returns is set
        let isp: MacAddr = ISP.parse().unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let store = home_store();
        store.lock().unwrap().add_home_router_by_owner(ISP, 950).unwrap();
        let inputs = home_scan_inputs(&store, &[wifi], None, |_| Some(isp), two_network_table(), 4_000);
        assert!(inputs.secondary.is_some(), "planned with the ISP router's network (rule (a))");
        // the record of an earlier scan, which the Forget clears
        let networks = Mutex::new(Some(record_with_isp(Some(ISP))));
        forget_router(&store, &Mutex::new(HomeGrace::default()), &networks, ISP, 3_500).unwrap();
        assert_eq!(*networks.lock().unwrap(), Some(ScannedHome { primary_key: MAIN.into(), secondary: None }));
        let outcome = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap();
        assert_eq!(outcome.home, Some(ScannedHome { primary_key: MAIN.into(), secondary: None }), "the record of what was written");
        record_home_networks(&store, &networks, outcome.home).unwrap();
        assert_eq!(*networks.lock().unwrap(), Some(ScannedHome { primary_key: MAIN.into(), secondary: None }));
    }

    #[test]
    fn a_home_scan_returns_the_record_of_the_networks_it_wrote() {
        let isp: MacAddr = ISP.parse().unwrap();
        let wifi = wifi_adapter("192.168.1.30", "192.168.1.1");
        let store = home_store();
        let inputs = home_scan_inputs(&store, &[wifi], Some("192.168.1.1"), |_| Some(isp), two_network_table(), 4_000);
        let outcome = finish_scan(ScanKind::Home, inputs, &cafe_oui(), &store, 3, MAIN).unwrap();
        assert_eq!(outcome.home, Some(record_with_isp(Some(ISP))));
        let networks = Mutex::new(None);
        record_home_networks(&store, &networks, outcome.home).unwrap();
        assert_eq!(*networks.lock().unwrap(), Some(record_with_isp(Some(ISP))), "nothing forgotten: kept as it is");
        // an Outside scan has no home record
        let outcome = finish_scan(ScanKind::Outside, cafe_inputs(3_000), &cafe_oui(), &store, 3, NET_A).unwrap();
        assert_eq!(outcome.home, None);
    }

    #[test]
    fn a_forget_after_the_write_is_not_undone_by_setting_the_record() {
        // second network forgotten between finish_scan and the record being set: it is left out
        let store = store_forgetting(ISP);
        let networks = Mutex::new(None);
        record_home_networks(&store, &networks, Some(record_with_isp(Some(ISP)))).unwrap();
        assert_eq!(*networks.lock().unwrap(), Some(ScannedHome { primary_key: MAIN.into(), secondary: None }));
        // an unreadable gateway MAC while a router is forgotten is left out too (it cannot be told
        // apart from the forgotten one)
        record_home_networks(&store, &networks, Some(record_with_isp(None))).unwrap();
        assert_eq!(networks.lock().unwrap().as_ref().and_then(|h| h.secondary.clone()), None);
        // another router forgotten: a readable second network stays
        let store = store_forgetting(OLD);
        record_home_networks(&store, &networks, Some(record_with_isp(Some(ISP)))).unwrap();
        assert_eq!(*networks.lock().unwrap(), Some(record_with_isp(Some(ISP))));
        // the main router forgotten: no record at all (as Forget leaves it)
        let store = store_forgetting(OLD);
        forget(&store, MAIN);
        record_home_networks(&store, &networks, Some(record_with_isp(Some(ISP)))).unwrap();
        assert_eq!(*networks.lock().unwrap(), None);
    }
}
