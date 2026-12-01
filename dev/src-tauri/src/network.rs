//! Which network the PC is on (home, outside, unknown) and what the app can tell about it.
//! Every decision is a pure function; the OS calls are thin wrappers in `os` below.

use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::time::Duration;

use crate::adapter::{list_adapters, ActiveAdapter};
use crate::grace::{apply_grace, surviving_outside_choice, MissCount, Reading};
use crate::hints::{looks_like_home_reason, unknown_network_line};
use crate::link::router_forgotten;
use crate::model::{
    ConnectionKind, InternetLine, MacAddr, Neighbor, NetworkFacts, NetworkQuestion, Place, WifiSecurity, WindowsCategory,
};
use crate::neighbors::{filter_neighbors, gateway_mac_in, read_neighbor_table};
use crate::oui::OuiDb;
use crate::scan::{unix_now, AppState};
use crate::sweep::poke_one;

/// The error string of every command refused because the network is not home.
pub const NETWORK_UNKNOWN: &str = "NETWORK_UNKNOWN";
/// The error string when the PC has no network (the same text as `ScanError::NoNetwork`).
pub const NO_NETWORK: &str = "NO_NETWORK";
/// The error string of an action that is refused.
pub const NOT_ALLOWED: &str = "NOT_ALLOWED";
/// The error string of an answer given for a network the PC is no longer on.
pub const NETWORK_CHANGED: &str = "NETWORK_CHANGED";
/// The error string of a scan refused while home is kept only by grace (the router is silent).
pub const ROUTER_SILENT: &str = "ROUTER_SILENT";
/// The error string of every command refused while the app is locked (`lock::guard`).
pub const LOCKED: &str = "LOCKED";

/// Home when the gateway MAC is in the home list; Outside when the owner chose Outside for
/// exactly this gateway MAC during this run; otherwise Unknown. A missing MAC is never Home.
pub fn decide_place(gateway_mac: Option<&str>, home_routers: &[String], outside_choice: Option<&str>) -> Place {
    let Some(mac) = gateway_mac else {
        return Place::Unknown;
    };
    if home_routers.iter().any(|r| r.eq_ignore_ascii_case(mac)) {
        Place::Home
    } else if outside_choice.is_some_and(|c| c.eq_ignore_ascii_case(mac)) {
        Place::Outside
    } else {
        Place::Unknown
    }
}

/// The network address of `local_ip` and the prefix, a prefix above 32 treated as 32.
pub fn subnet_of(local_ip: Ipv4Addr, prefix_len: u8) -> (Ipv4Addr, u8) {
    let prefix = prefix_len.min(32);
    let mask: u32 = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix) };
    (Ipv4Addr::from(u32::from(local_ip) & mask), prefix)
}

/// The key of a network whose gateway did not give its MAC: `no-mac:<network address>/<prefix>`.
/// A prefix above 32 is treated as 32.
pub fn fallback_key(local_ip: Ipv4Addr, prefix_len: u8) -> String {
    let (net, prefix) = subnet_of(local_ip, prefix_len);
    format!("{FALLBACK_PREFIX}{net}/{prefix}")
}

/// The start of every `fallback_key`.
const FALLBACK_PREFIX: &str = "no-mac:";

/// True for a key made by `fallback_key` (a network whose gateway gave no MAC); false for a MAC.
pub fn is_fallback_key(key: &str) -> bool {
    key.starts_with(FALLBACK_PREFIX)
}

/// The key the in-memory Outside choice is stored under: the gateway MAC when known,
/// otherwise the fallback key.
pub fn network_key(gateway_mac: Option<&str>, local_ip: Ipv4Addr, prefix_len: u8) -> String {
    match gateway_mac {
        Some(mac) => mac.to_string(),
        None => fallback_key(local_ip, prefix_len),
    }
}

/// The place actually used: on a network without a gateway MAC, an Outside choice stored
/// under this network's `fallback` key counts; otherwise `decide_place` decides.
pub fn effective_place(
    gateway_mac: Option<&str>,
    home_routers: &[String],
    outside_choice: Option<&str>,
    fallback: &str,
) -> Place {
    if gateway_mac.is_none() && outside_choice == Some(fallback) {
        Place::Outside
    } else {
        decide_place(gateway_mac, home_routers, outside_choice)
    }
}

/// At least two remembered devices, and at least half of them are here.
pub fn looks_like_home(known_here: u32, known_total: u32) -> bool {
    known_total >= 2 && u64::from(known_here) * 2 >= u64::from(known_total)
}

/// Which scan `scan_network` runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanKind {
    /// Sweep, read the neighbor table and record everything in the store.
    Home,
    /// Sweep and read the neighbor table, keep the result in memory only.
    Outside,
}

/// The one scan decision: home records, outside only looks, unknown refuses with
/// `"NETWORK_UNKNOWN"` (no sweep and no write before the owner answers). A home kept only by
/// grace (`graced`: the router's MAC was not read) refuses with `"ROUTER_SILENT"`: nothing is
/// swept or written until the router answers again.
pub fn scan_decision(place: Place, graced: bool) -> Result<ScanKind, &'static str> {
    match place {
        Place::Home if graced => Err(ROUTER_SILENT),
        Place::Home => Ok(ScanKind::Home),
        Place::Outside => Ok(ScanKind::Outside),
        Place::Unknown => Err(NETWORK_UNKNOWN),
    }
}

/// Everything the owner can ask the app to do to a device or the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Rename,
    SetKnown,
    SetType,
    Wake,
    Ping,
    SpeedTest,
}

/// Every action, for exhaustive tests.
#[cfg(test)]
pub const ALL_ACTIONS: [Action; 6] =
    [Action::Rename, Action::SetKnown, Action::SetType, Action::Wake, Action::Ping, Action::SpeedTest];

/// At home everything is allowed; outside only Ping and the speed test (nothing is stored,
/// nothing is woken); on an unknown network nothing (the app sends nothing before the answer).
pub fn action_allowed(place: Place, action: Action) -> bool {
    match place {
        Place::Home => true,
        Place::Outside => match action {
            Action::Ping | Action::SpeedTest => true,
            Action::Rename | Action::SetKnown | Action::SetType | Action::Wake => false,
        },
        Place::Unknown => false,
    }
}

/// `action_allowed` as a command result: `"NOT_ALLOWED"` when refused.
pub fn check_action(place: Place, action: Action) -> Result<(), &'static str> {
    if action_allowed(place, action) {
        Ok(())
    } else {
        Err(NOT_ALLOWED)
    }
}

/// `check_action` for the place of this evaluation. While home is kept only by grace
/// (`graced`: the router's MAC was not read) Wake-on-LAN is refused with `"ROUTER_SILENT"`: no
/// magic packet is sent on a network that is only presumed home. Everything else as `check_action`.
pub fn check_action_now(place: Place, graced: bool, action: Action) -> Result<(), &'static str> {
    if graced && place == Place::Home && action == Action::Wake {
        Err(ROUTER_SILENT)
    } else {
        check_action(place, action)
    }
}

/// The decision when the place may be unreadable: `place` is `None` when there is no network.
/// With a place, `check_action` decides. Without one, the store-only edits (rename, trust,
/// type) work on the remembered home devices as before, unless the last scan of this run was
/// an Outside look (`outside_look_held`), then `"NOT_ALLOWED"`. Wake, Ping and the speed test
/// need the network: `"NO_NETWORK"`.
pub fn action_decision(action: Action, place: Option<Place>, outside_look_held: bool) -> Result<(), &'static str> {
    match place {
        Some(place) => check_action(place, action),
        None => match action {
            Action::Rename | Action::SetKnown | Action::SetType if outside_look_held => Err(NOT_ALLOWED),
            Action::Rename | Action::SetKnown | Action::SetType => Ok(()),
            Action::Wake | Action::Ping | Action::SpeedTest => Err(NO_NETWORK),
        },
    }
}

/// A scan may finish only on the network it started on: same key (compared like a MAC) and
/// same place. Otherwise `"NETWORK_CHANGED"` and nothing is written. On the same network, a
/// home that is kept only by grace at the end (`now_graced`: the router's MAC was not read)
/// is `"ROUTER_SILENT"`: a write needs a home proven by a MAC read.
pub fn check_same_network(
    start_key: &str,
    start_place: Place,
    now_key: &str,
    now_place: Place,
    now_graced: bool,
) -> Result<(), &'static str> {
    if start_place != now_place || !start_key.eq_ignore_ascii_case(now_key) {
        Err(NETWORK_CHANGED)
    } else if now_graced {
        Err(ROUTER_SILENT)
    } else {
        Ok(())
    }
}

/// The question's counts `(known_here, known_total)`. `recent_macs` are the remembered devices
/// seen within `OFFLINE_WINDOW_SECS` (`Store::recent_device_macs`); this PC's own MACs
/// (`pc_macs`) are in neither number; `known_here` are those in the neighbor table. Stored MACs
/// that do not parse are skipped.
pub fn count_known(recent_macs: &[String], neighbors: &[Neighbor], pc_macs: &[MacAddr]) -> (u32, u32) {
    let here: HashSet<MacAddr> = neighbors.iter().map(|n| n.mac).collect();
    let known: Vec<MacAddr> = recent_macs
        .iter()
        .filter_map(|m| m.parse::<MacAddr>().ok())
        .filter(|m| !pc_macs.contains(m))
        .collect();
    let known_here = known.iter().filter(|m| here.contains(m)).count();
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    (count(known_here), count(known.len()))
}

/// `DOT11_AUTH_ALGO_80211_OPEN`.
const AUTH_OPEN: i32 = 1;
/// `DOT11_CIPHER_ALGO_NONE`.
const CIPHER_NONE: i32 = 0;

/// Open when there is no authentication (open system) and no cipher; anything else is secured.
pub fn wifi_security(auth_algorithm: i32, cipher_algorithm: i32) -> WifiSecurity {
    if auth_algorithm == AUTH_OPEN && cipher_algorithm == CIPHER_NONE {
        WifiSecurity::Open
    } else {
        WifiSecurity::Secured
    }
}

/// Maps `NLM_NETWORK_CATEGORY`: 0 public, 1 private, 2 domain authenticated.
pub fn windows_category(category: i32) -> Option<WindowsCategory> {
    match category {
        0 => Some(WindowsCategory::Public),
        1 => Some(WindowsCategory::Private),
        2 => Some(WindowsCategory::Domain),
        _ => None,
    }
}

/// The Wi-Fi band of a channel centre frequency in kHz.
pub fn band_from_frequency_khz(khz: u32) -> Option<&'static str> {
    match khz {
        2_400_000..=2_500_000 => Some("2.4 GHz"),
        4_900_000..=5_924_999 => Some("5 GHz"),
        5_925_000..=7_125_000 => Some("6 GHz"),
        _ => None,
    }
}

/// The SSID bytes (`len` of them, clamped to the buffer) as text; `None` when empty.
pub fn ssid_text(bytes: &[u8], len: u32) -> Option<String> {
    let len = usize::try_from(len).unwrap_or(usize::MAX).min(bytes.len());
    let text = String::from_utf8_lossy(&bytes[..len]).into_owned();
    (!text.is_empty()).then_some(text)
}

/// The WLAN signal quality, capped at 100.
pub fn signal_percent(quality: u32) -> u8 {
    u8::try_from(quality.min(100)).unwrap_or(100)
}

/// `AppCapabilityAccessStatus::Allowed` for the `wiFiControl` capability.
const ACCESS_ALLOWED: i32 = 4;

/// Whether the Location-gated WLAN calls (current connection, BSS list) may run for this
/// `wiFiControl` access status. Only `Allowed`: any other status, or a failed check (`None`),
/// could make Windows show its one-time Location prompt, which the app must never cause.
pub fn gated_wlan_calls_allowed(status: Option<i32>) -> bool {
    status == Some(ACCESS_ALLOWED)
}

/// The owner's answer to the question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Home,
    Outside,
}

/// `"home"` or `"outside"`; anything else is refused.
pub fn parse_answer(place: &str) -> Result<Answer, &'static str> {
    match place {
        "home" => Ok(Answer::Home),
        "outside" => Ok(Answer::Outside),
        _ => Err(NOT_ALLOWED),
    }
}

/// The answer applies only to the network the question showed: the gateway MAC it showed
/// must be the current one (`NETWORK_CHANGED` otherwise). Home needs a known gateway MAC.
pub fn check_answer(answer: Answer, shown_gateway_mac: Option<&str>, current_gateway_mac: Option<&str>) -> Result<(), &'static str> {
    let same = match (shown_gateway_mac, current_gateway_mac) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
        (None, None) => true,
        _ => false,
    };
    if !same {
        return Err(NETWORK_CHANGED);
    }
    if answer == Answer::Home && current_gateway_mac.is_none() {
        return Err(NOT_ALLOWED);
    }
    Ok(())
}

/// What the OS tells about the connection besides the adapter itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OsFacts {
    pub ssid: Option<String>,
    /// The name Windows gives the network (for Wi-Fi usually the profile name, which is the SSID).
    pub nlm_name: Option<String>,
    pub security: Option<WifiSecurity>,
    pub signal: Option<u8>,
    pub band: Option<String>,
    pub category: Option<WindowsCategory>,
}

/// Assembles the facts. Wi-Fi facts (name, security, signal, band) are kept only on a Wi-Fi
/// connection; the name is the SSID, or Windows' network name when the SSID is hidden from
/// the app (Windows 11 with Location access off). The vendor never comes from a randomized MAC.
pub fn build_facts(
    connection: ConnectionKind,
    gateway_ip: Option<Ipv4Addr>,
    gateway_mac: Option<MacAddr>,
    oui: &OuiDb,
    os: OsFacts,
) -> NetworkFacts {
    let wifi = connection == ConnectionKind::Wifi;
    NetworkFacts {
        name: if wifi { os.ssid.or(os.nlm_name) } else { None },
        connection,
        gateway_ip: gateway_ip.map(|ip| ip.to_string()),
        gateway_mac: gateway_mac.map(|m| m.to_string()),
        gateway_vendor: gateway_mac.and_then(|m| oui.vendor(&m)).map(str::to_string),
        wifi_security: if wifi { os.security } else { None },
        wifi_signal: if wifi { os.signal } else { None },
        wifi_band: if wifi { os.band } else { None },
        windows_category: os.category,
    }
}

/// The question for an unknown network. `recent_macs` are the remembered devices seen in the
/// last 30 days, `neighbors` the current neighbor table of the active adapter, `pc_macs` this
/// PC's own MACs (counted in neither number, see `count_known`), `line` this network's public IP
/// compared with home's (`hints::internet_line`). It looks like home when the line is the same or
/// the device-count rule holds (`hints::looks_like_home_reason`). `router_forgotten` is carried as
/// given (`link::router_forgotten`); it changes nothing else in the question.
pub fn build_question(
    facts: NetworkFacts,
    recent_macs: &[String],
    neighbors: &[Neighbor],
    pc_macs: &[MacAddr],
    line: InternetLine,
    router_forgotten: bool,
) -> NetworkQuestion {
    let (known_here, known_total) = count_known(recent_macs, neighbors, pc_macs);
    let reason = looks_like_home_reason(line, known_here, known_total);
    NetworkQuestion {
        can_remember: facts.gateway_mac.is_some(),
        facts,
        known_here,
        known_total,
        looks_like_home: reason.is_some(),
        looks_like_home_reason: reason,
        internet_line: line,
        router_forgotten,
    }
}

// ---- reading the network (OS calls, no decisions) ----

/// How long to wait for the gateway's MAC after the single datagram, and how often to look.
const GATEWAY_WAIT_STEPS: u32 = 10;
const GATEWAY_WAIT_STEP: Duration = Duration::from_millis(100);

/// The MAC of `gateway` as the neighbor table rows of interface `if_index` hold it now. Passive:
/// sends nothing. `None` when it is not there or the table cannot be read.
pub fn read_gateway_mac(if_index: u32, gateway: Ipv4Addr) -> Option<MacAddr> {
    read_neighbor_table().ok().and_then(|t| gateway_mac_in(&t, if_index, gateway))
}

/// The neighbor rows of `adapter`'s interface and subnet as the OS has them now (the usability
/// filter of `filter_neighbors`). Passive: sends nothing. Empty when the table cannot be read.
pub fn read_adapter_neighbors(adapter: &ActiveAdapter) -> Vec<Neighbor> {
    read_neighbor_table()
        .map(|raw| filter_neighbors(raw, adapter.if_index, adapter.local_ip, adapter.prefix_len))
        .unwrap_or_default()
}

/// The gateway's MAC from the OS neighbor table. If it is not there, sends one 1-byte UDP
/// datagram to the gateway (and nothing else), then looks again for up to one second.
/// `None` when there is no gateway or it does not answer.
pub async fn resolve_gateway_mac(adapter: &ActiveAdapter) -> Option<MacAddr> {
    let gateway = adapter.gateway?;
    let look = || read_gateway_mac(adapter.if_index, gateway);
    if let Some(mac) = look() {
        return Some(mac);
    }
    poke_one(Ipv4Addr::UNSPECIFIED, gateway);
    for _ in 0..GATEWAY_WAIT_STEPS {
        tokio::time::sleep(GATEWAY_WAIT_STEP).await;
        if let Some(mac) = look() {
            return Some(mac);
        }
    }
    None
}

/// The gateway MAC of a second adapter, read like `resolve_gateway_mac` but blocking (it runs on
/// a blocking thread inside the plan of a home scan): from that adapter's rows of the neighbor
/// table; if missing, one 1-byte datagram to that gateway from that adapter's address, then a
/// look again for up to one second. `None` when there is no gateway or it does not answer.
pub fn resolve_gateway_mac_blocking(adapter: &ActiveAdapter) -> Option<MacAddr> {
    let gateway = adapter.gateway?;
    let look = || read_gateway_mac(adapter.if_index, gateway);
    if let Some(mac) = look() {
        return Some(mac);
    }
    poke_one(adapter.local_ip, gateway);
    for _ in 0..GATEWAY_WAIT_STEPS {
        std::thread::sleep(GATEWAY_WAIT_STEP);
        if let Some(mac) = look() {
            return Some(mac);
        }
    }
    None
}

/// The network the PC is on right now and the place decided for it.
#[derive(Debug, Clone)]
pub struct CurrentNetwork {
    /// The primary adapter (lowest metric); the place is decided from it alone.
    pub adapter: ActiveAdapter,
    /// The other adapters with a default gateway, best metric first (`AdapterSet::others`).
    pub others: Vec<ActiveAdapter>,
    /// Every adapter MAC of this PC, read with the adapters.
    pub pc_macs: Vec<MacAddr>,
    pub gateway_mac: Option<MacAddr>,
    /// The key an Outside choice for this network is stored under; during grace the remembered
    /// home key.
    pub key: String,
    pub place: Place,
    /// True when the place is `Home` only by grace: the router's MAC was not read in this
    /// evaluation. Nothing may be written to the store on its strength (no scan, no home router,
    /// no speed result); the store-only edits of existing rows work as at home.
    pub graced: bool,
}

fn lock_err(what: &str) -> String {
    format!("STATE: {what} lock poisoned")
}

/// Finds the active adapter, resolves the gateway MAC and decides the place, with the grace
/// rule (`apply_grace`; `count` says whether this evaluation is a check). Sends at most the one
/// gateway datagram; never sweeps. No adapter → `"NO_NETWORK"` (the grace state is untouched).
/// No lock is held across an `.await`: the store, the choice and the grace state are read after
/// the last one, each in its own statement. A home proven by a MAC read clears an Outside choice
/// given without a MAC (`surviving_outside_choice`).
pub async fn current_network(state: &AppState, count: MissCount) -> Result<CurrentNetwork, String> {
    let set = list_adapters().map_err(|e| e.to_string())?;
    let (adapter, others, pc_macs) = (set.primary, set.others, set.pc_macs);
    let gateway_mac = resolve_gateway_mac(&adapter).await;
    let mac_text = gateway_mac.map(|m| m.to_string());
    let key = network_key(mac_text.as_deref(), adapter.local_ip, adapter.prefix_len);
    let fallback = fallback_key(adapter.local_ip, adapter.prefix_len);
    let routers = state
        .store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .home_routers()
        .map_err(|e| e.to_string())?;
    let choice = state.outside_choice.lock().map_err(|_| lock_err("choice"))?.clone();
    let place = effective_place(mac_text.as_deref(), &routers, choice.as_deref(), &fallback);
    let reading = Reading {
        place,
        gateway_mac_read: gateway_mac.is_some(),
        key: &key,
        gateway_ip: adapter.gateway,
        local_ip: adapter.local_ip,
        prefix_len: adapter.prefix_len,
    };
    let home_key = apply_grace(&mut *state.home_grace.lock().map_err(|_| lock_err("grace"))?, reading, count);
    // A home proven by its router's MAC cancels an Outside answer given without a MAC. The
    // choice lock is taken again, alone; the rule is applied to whatever the choice is now.
    {
        let mut slot = state.outside_choice.lock().map_err(|_| lock_err("choice"))?;
        *slot = surviving_outside_choice(slot.as_deref(), place, gateway_mac.is_some());
    }
    Ok(match home_key {
        Some(home_key) => {
            CurrentNetwork { adapter, others, pc_macs, gateway_mac, key: home_key, place: Place::Home, graced: true }
        }
        None => CurrentNetwork { adapter, others, pc_macs, gateway_mac, key, place, graced: false },
    })
}

/// Reads the facts of the current network. The OS calls run on a blocking thread (the Network
/// List Manager needs COM there); a fact that cannot be read is `None`, never an error.
pub async fn read_facts(net: &CurrentNetwork, oui: &OuiDb) -> NetworkFacts {
    read_adapter_facts(&net.adapter, net.gateway_mac, oui).await
}

/// `read_facts` for any adapter of this PC and its gateway's MAC (the second-network question).
pub async fn read_adapter_facts(adapter: &ActiveAdapter, gateway_mac: Option<MacAddr>, oui: &OuiDb) -> NetworkFacts {
    let if_index = adapter.if_index;
    let is_wifi = adapter.info.connection == ConnectionKind::Wifi;
    let os = tauri::async_runtime::spawn_blocking(move || os::read_os_facts(if_index, is_wifi))
        .await
        .unwrap_or_default();
    build_facts(adapter.info.connection, adapter.gateway, gateway_mac, oui, os)
}

/// The question for the current network, read without sending anything to it: the neighbor
/// table is read passively, the facts come from the OS. The counts use the devices seen in the
/// last 30 days and leave out every MAC of this PC (read with the adapters). The internet line
/// comes from the one public-IP lookup allowed before the answer (`hints::unknown_network_line`,
/// through the per-network cache; memory only). Whether the router is one the owner forgot comes
/// from `Store::forgotten_routers` (`link::router_forgotten`; false when its MAC was not read).
pub async fn read_question(state: &AppState, net: &CurrentNetwork) -> Result<NetworkQuestion, String> {
    let facts = read_facts(net, &state.oui).await;
    let line = unknown_network_line(state, &net.key).await?;
    let neighbors = read_adapter_neighbors(&net.adapter);
    let pc_macs = &net.pc_macs;
    let recent_macs = state
        .store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .recent_device_macs(unix_now())
        .map_err(|e| e.to_string())?;
    let forgotten = state
        .store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .forgotten_routers()
        .map_err(|e| e.to_string())?;
    let forgotten = router_forgotten(&forgotten, net.gateway_mac);
    Ok(build_question(facts, &recent_macs, &neighbors, pc_macs, line, forgotten))
}

/// Balances COM initialisation of a blocking thread (also used by `lock`).
pub(crate) use os::ComGuard;

/// Thin wrappers around the WLAN API and the Network List Manager. Every failure is `None`.
mod os {
    use windows::core::{GUID, HSTRING};
    use windows::Security::Authorization::AppCapabilityAccess::AppCapability;
    use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
    use windows::Win32::NetworkManagement::IpHelper::{ConvertInterfaceIndexToLuid, ConvertInterfaceLuidToGuid};
    use windows::Win32::NetworkManagement::Ndis::NET_LUID_LH;
    use windows::Win32::NetworkManagement::WiFi::{
        WlanCloseHandle, WlanEnumInterfaces, WlanFreeMemory, WlanGetNetworkBssList, WlanOpenHandle,
        WlanQueryInterface, WLAN_BSS_LIST, WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO_LIST,
        wlan_interface_state_connected, wlan_intf_opcode_current_connection,
    };
    use windows::Win32::Networking::NetworkListManager::{INetworkConnection, INetworkListManager, NetworkListManager};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    use super::{
        band_from_frequency_khz, gated_wlan_calls_allowed, signal_percent, ssid_text, wifi_security,
        windows_category, OsFacts,
    };
    use crate::model::{WifiSecurity, WindowsCategory};

    /// Everything the OS tells about the connection of interface `if_index`. The WLAN API is
    /// used only when `is_wifi`. Blocking; runs on a blocking thread, which it initialises
    /// for COM / WinRT for the duration of the call.
    pub fn read_os_facts(if_index: u32, is_wifi: bool) -> OsFacts {
        let Some(guid) = adapter_guid(if_index) else {
            return OsFacts::default();
        };
        let _com = ComGuard::new();
        let wifi = if is_wifi { read_wlan(&guid).unwrap_or_default() } else { WlanFacts::default() };
        let (category, nlm_name) = read_nlm(&guid).unwrap_or_default();
        OsFacts {
            ssid: wifi.ssid,
            nlm_name,
            security: wifi.security,
            signal: wifi.signal,
            band: wifi.band,
            category,
        }
    }

    /// The interface GUID of `if_index` (what WLAN and the Network List Manager use).
    fn adapter_guid(if_index: u32) -> Option<GUID> {
        let mut luid = NET_LUID_LH::default();
        // SAFETY: `luid` is a valid out-pointer.
        if unsafe { ConvertInterfaceIndexToLuid(if_index, &mut luid) } != ERROR_SUCCESS {
            return None;
        }
        let mut guid = GUID::zeroed();
        // SAFETY: `luid` was filled above; `guid` is a valid out-pointer.
        if unsafe { ConvertInterfaceLuidToGuid(&luid, &mut guid) } != ERROR_SUCCESS {
            return None;
        }
        Some(guid)
    }

    #[derive(Debug, Default)]
    pub(super) struct WlanFacts {
        pub(super) ssid: Option<String>,
        pub(super) security: Option<WifiSecurity>,
        pub(super) signal: Option<u8>,
        pub(super) band: Option<String>,
    }

    /// Closes a WLAN client handle on every path.
    struct WlanHandle(HANDLE);
    impl Drop for WlanHandle {
        fn drop(&mut self) {
            // SAFETY: the handle came from a successful WlanOpenHandle and is closed once.
            unsafe { WlanCloseHandle(self.0, None) };
        }
    }

    /// Frees memory the WLAN API allocated, on every path.
    struct WlanMemory(*const core::ffi::c_void);
    impl Drop for WlanMemory {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: the pointer came from a WLAN API call and is freed once.
                unsafe { WlanFreeMemory(self.0) };
            }
        }
    }

    /// The app's `wiFiControl` access status (`AppCapabilityAccessStatus` as i32), checked
    /// passively: `CheckAccess` never prompts. `None` when the check itself fails.
    /// The caller holds a `ComGuard` (WinRT activation needs an initialised apartment).
    pub(super) fn wifi_access_status() -> Option<i32> {
        let capability = AppCapability::Create(&HSTRING::from("wiFiControl")).ok()?;
        capability.CheckAccess().ok().map(|s| s.0)
    }

    /// The current Wi-Fi connection of the interface `guid`, if it is a connected WLAN
    /// interface and the app's Wi-Fi access is `Allowed`; otherwise `None` without calling
    /// the Location-gated APIs. The caller holds a `ComGuard`.
    pub(super) fn read_wlan(guid: &GUID) -> Option<WlanFacts> {
        let mut version = 0u32;
        let mut handle = HANDLE::default();
        // SAFETY: valid out-pointers; version 2 is the Vista+ API.
        if unsafe { WlanOpenHandle(2, None, &mut version, &mut handle) } != ERROR_SUCCESS.0 {
            return None;
        }
        let handle = WlanHandle(handle);

        let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        // SAFETY: valid handle and out-pointer; the list is freed by `_list`.
        if unsafe { WlanEnumInterfaces(handle.0, None, &mut list) } != ERROR_SUCCESS.0 || list.is_null() {
            return None;
        }
        let _list = WlanMemory(list as *const _);
        // SAFETY: on success the list holds `dwNumberOfItems` entries until `_list` drops.
        let items = unsafe {
            std::slice::from_raw_parts((*list).InterfaceInfo.as_ptr(), (*list).dwNumberOfItems as usize)
        };
        let iface = items.iter().find(|i| i.InterfaceGuid == *guid)?;
        if iface.isState != wlan_interface_state_connected {
            return None;
        }
        // The calls below are behind Location consent on Windows 11 24H2+; when consent is
        // missing they may trigger the one-time Location prompt. Run them only when allowed.
        if !gated_wlan_calls_allowed(wifi_access_status()) {
            return None;
        }

        let mut size = 0u32;
        let mut data: *mut core::ffi::c_void = std::ptr::null_mut();
        // SAFETY: valid handle, GUID and out-pointers; the data is freed by `_data`.
        let rc = unsafe {
            WlanQueryInterface(handle.0, guid, wlan_intf_opcode_current_connection, None, &mut size, &mut data, None)
        };
        let _data = WlanMemory(data as *const _);
        if rc != ERROR_SUCCESS.0 || data.is_null() || (size as usize) < std::mem::size_of::<WLAN_CONNECTION_ATTRIBUTES>() {
            return None;
        }
        // SAFETY: the buffer is at least one WLAN_CONNECTION_ATTRIBUTES long (checked above).
        let conn = unsafe { *(data as *const WLAN_CONNECTION_ATTRIBUTES) };
        let assoc = conn.wlanAssociationAttributes;
        let sec = conn.wlanSecurityAttributes;
        Some(WlanFacts {
            ssid: ssid_text(&assoc.dot11Ssid.ucSSID, assoc.dot11Ssid.uSSIDLength),
            security: Some(wifi_security(sec.dot11AuthAlgorithm.0, sec.dot11CipherAlgorithm.0)),
            signal: Some(signal_percent(assoc.wlanSignalQuality)),
            band: connected_band(&handle, guid, &conn),
        })
    }

    /// The band of the access point the interface is associated with, from the cached BSS list
    /// (no scan is requested).
    fn connected_band(handle: &WlanHandle, guid: &GUID, conn: &WLAN_CONNECTION_ATTRIBUTES) -> Option<String> {
        let assoc = &conn.wlanAssociationAttributes;
        let mut list: *mut WLAN_BSS_LIST = std::ptr::null_mut();
        // SAFETY: valid handle, GUID, SSID pointer and out-pointer; freed by `_list`.
        let rc = unsafe {
            WlanGetNetworkBssList(
                handle.0,
                guid,
                Some(&assoc.dot11Ssid),
                assoc.dot11BssType,
                conn.wlanSecurityAttributes.bSecurityEnabled.as_bool(),
                None,
                &mut list,
            )
        };
        if rc != ERROR_SUCCESS.0 || list.is_null() {
            return None;
        }
        let _list = WlanMemory(list as *const _);
        // SAFETY: on success the list holds `dwNumberOfItems` entries until `_list` drops.
        let entries = unsafe {
            std::slice::from_raw_parts((*list).wlanBssEntries.as_ptr(), (*list).dwNumberOfItems as usize)
        };
        entries
            .iter()
            .find(|e| e.dot11Bssid == assoc.dot11Bssid)
            .and_then(|e| band_from_frequency_khz(e.ulChCenterFrequency))
            .map(str::to_string)
    }

    /// The GUIDs of the connected WLAN interfaces (enumeration is not Location-gated).
    /// For the live test only.
    #[cfg(test)]
    pub(super) fn connected_wlan_guids() -> Vec<GUID> {
        let mut version = 0u32;
        let mut handle = HANDLE::default();
        // SAFETY: valid out-pointers.
        if unsafe { WlanOpenHandle(2, None, &mut version, &mut handle) } != ERROR_SUCCESS.0 {
            return vec![];
        }
        let handle = WlanHandle(handle);
        let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        // SAFETY: valid handle and out-pointer; freed by `_list`.
        if unsafe { WlanEnumInterfaces(handle.0, None, &mut list) } != ERROR_SUCCESS.0 || list.is_null() {
            return vec![];
        }
        let _list = WlanMemory(list as *const _);
        // SAFETY: the list holds `dwNumberOfItems` entries until `_list` drops.
        let items = unsafe {
            std::slice::from_raw_parts((*list).InterfaceInfo.as_ptr(), (*list).dwNumberOfItems as usize)
        };
        items
            .iter()
            .filter(|i| i.isState == wlan_interface_state_connected)
            .map(|i| i.InterfaceGuid)
            .collect()
    }

    /// Balances a successful `CoInitializeEx` with `CoUninitialize` when dropped. Declare it
    /// before any COM / WinRT object so those are released first.
    pub(crate) struct ComGuard {
        uninit: bool,
    }
    impl ComGuard {
        pub(crate) fn new() -> ComGuard {
            // SAFETY: plain COM initialisation of the current (blocking) thread.
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            // S_OK and S_FALSE both need a matching CoUninitialize; RPC_E_CHANGED_MODE does not
            // (COM is already initialised on this thread in another mode and still usable).
            ComGuard { uninit: hr.is_ok() }
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.uninit {
                // SAFETY: balances the successful CoInitializeEx of `new`.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// The Windows category and name of the network the interface `guid` is connected to.
    /// The caller holds a `ComGuard`; every COM object here is released before this returns.
    fn read_nlm(guid: &GUID) -> Option<(Option<WindowsCategory>, Option<String>)> {
        // SAFETY: COM is initialised on this thread by the caller; plain in-process creation.
        let nlm: INetworkListManager = unsafe { CoCreateInstance(&NetworkListManager, None, CLSCTX_ALL) }.ok()?;
        // SAFETY: valid interface pointer.
        let connections = unsafe { nlm.GetNetworkConnections() }.ok()?;
        loop {
            let mut slot: [Option<INetworkConnection>; 1] = [None];
            let mut fetched = 0u32;
            // SAFETY: one-element output slot and a valid count pointer.
            unsafe { connections.Next(&mut slot, Some(&mut fetched)) }.ok()?;
            if fetched == 0 {
                return None;
            }
            let Some(conn) = slot[0].take() else { return None };
            // SAFETY: valid interface pointer.
            if unsafe { conn.GetAdapterId() }.ok() != Some(*guid) {
                continue;
            }
            // SAFETY: valid interface pointer.
            let network = unsafe { conn.GetNetwork() }.ok()?;
            // SAFETY: valid interface pointer.
            let category = unsafe { network.GetCategory() }.ok().and_then(|c| windows_category(c.0));
            // SAFETY: valid interface pointer.
            let name = unsafe { network.GetName() }
                .ok()
                .map(|b| b.to_string())
                .filter(|s| !s.is_empty());
            return Some((category, name));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::LooksLikeHomeReason;

    const GW: &str = "AA:AA:AA:00:00:01";
    const OTHER_GW: &str = "BB:BB:BB:00:00:02";

    fn routers(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn mac(s: &str) -> MacAddr {
        s.parse().unwrap()
    }

    fn n(ip: &str, m: &str) -> Neighbor {
        Neighbor { ip: ip.parse().unwrap(), mac: mac(m) }
    }

    // ---- decide_place ----

    #[test]
    fn gateway_in_the_home_list_is_home() {
        assert_eq!(decide_place(Some(GW), &routers(&[OTHER_GW, GW]), None), Place::Home);
    }

    #[test]
    fn home_wins_over_an_outside_choice_for_the_same_gateway() {
        assert_eq!(decide_place(Some(GW), &routers(&[GW]), Some(GW)), Place::Home);
    }

    #[test]
    fn outside_choice_for_this_gateway_is_outside() {
        assert_eq!(decide_place(Some(GW), &routers(&[OTHER_GW]), Some(GW)), Place::Outside);
    }

    #[test]
    fn outside_choice_applies_only_to_its_own_gateway() {
        assert_eq!(decide_place(Some(GW), &routers(&[]), Some(OTHER_GW)), Place::Unknown);
    }

    #[test]
    fn unanswered_gateway_is_unknown() {
        assert_eq!(decide_place(Some(GW), &routers(&[OTHER_GW]), None), Place::Unknown);
        assert_eq!(decide_place(Some(GW), &[], None), Place::Unknown);
    }

    #[test]
    fn missing_gateway_mac_is_never_home() {
        assert_eq!(decide_place(None, &routers(&[GW]), None), Place::Unknown);
        assert_eq!(decide_place(None, &routers(&[GW]), Some(GW)), Place::Unknown);
    }

    #[test]
    fn same_gateway_ip_but_another_mac_is_not_home() {
        // Home is recognised by MAC only: a cafe router at the same 192.168.1.1 is a stranger.
        assert_eq!(decide_place(Some(OTHER_GW), &routers(&[GW]), None), Place::Unknown);
    }

    #[test]
    fn mac_comparison_ignores_case() {
        assert_eq!(decide_place(Some("aa:aa:aa:00:00:01"), &routers(&[GW]), None), Place::Home);
        assert_eq!(decide_place(Some(GW), &[], Some("aa:aa:aa:00:00:01")), Place::Outside);
    }

    #[test]
    fn existing_database_without_home_routers_is_asked() {
        // Every database from the previous build: devices but an empty home list.
        assert_eq!(decide_place(Some(GW), &[], None), Place::Unknown);
    }

    // ---- fallback key and the place actually used ----

    #[test]
    fn fallback_key_names_the_network_address_and_prefix() {
        assert_eq!(fallback_key("10.0.0.37".parse().unwrap(), 24), "no-mac:10.0.0.0/24");
        assert_eq!(fallback_key("192.168.50.200".parse().unwrap(), 25), "no-mac:192.168.50.128/25");
        assert_eq!(fallback_key("172.16.5.4".parse().unwrap(), 0), "no-mac:0.0.0.0/0");
        assert_eq!(fallback_key("172.16.5.4".parse().unwrap(), 32), "no-mac:172.16.5.4/32");
        // a nonsense prefix is clamped, never a panic
        assert_eq!(fallback_key("172.16.5.4".parse().unwrap(), 40), "no-mac:172.16.5.4/32");
    }

    #[test]
    fn fallback_keys_are_told_from_macs() {
        assert!(is_fallback_key(&fallback_key("10.0.0.37".parse().unwrap(), 24)));
        assert!(!is_fallback_key(GW));
        assert!(!is_fallback_key(""));
    }

    #[test]
    fn network_key_is_the_gateway_mac_or_the_fallback() {
        let ip: Ipv4Addr = "10.0.0.37".parse().unwrap();
        assert_eq!(network_key(Some(GW), ip, 24), GW);
        assert_eq!(network_key(None, ip, 24), "no-mac:10.0.0.0/24");
    }

    #[test]
    fn outside_choice_by_fallback_key_works_without_a_gateway_mac() {
        let key = "no-mac:10.0.0.0/24";
        assert_eq!(effective_place(None, &routers(&[GW]), Some(key), key), Place::Outside);
    }

    #[test]
    fn fallback_choice_of_another_subnet_does_not_apply() {
        assert_eq!(
            effective_place(None, &[], Some("no-mac:10.0.1.0/24"), "no-mac:10.0.0.0/24"),
            Place::Unknown
        );
    }

    #[test]
    fn fallback_choice_does_not_apply_once_the_gateway_mac_is_known() {
        let key = "no-mac:10.0.0.0/24";
        assert_eq!(effective_place(Some(GW), &[], Some(key), key), Place::Unknown);
    }

    #[test]
    fn effective_place_otherwise_follows_decide_place() {
        let key = "no-mac:10.0.0.0/24";
        assert_eq!(effective_place(Some(GW), &routers(&[GW]), None, key), Place::Home);
        assert_eq!(effective_place(Some(GW), &[], Some(GW), key), Place::Outside);
        assert_eq!(effective_place(None, &routers(&[GW]), None, key), Place::Unknown);
    }

    // ---- looks_like_home ----

    #[test]
    fn looks_like_home_needs_at_least_two_known_devices() {
        assert!(!looks_like_home(0, 0));
        assert!(!looks_like_home(1, 1));
        assert!(looks_like_home(1, 2));
        assert!(looks_like_home(2, 2));
    }

    #[test]
    fn looks_like_home_needs_half_of_them_here() {
        assert!(!looks_like_home(0, 2));
        assert!(!looks_like_home(1, 3));
        assert!(looks_like_home(2, 3));
        assert!(!looks_like_home(4, 9));
        assert!(looks_like_home(5, 10));
        assert!(!looks_like_home(4, 10));
    }

    #[test]
    fn looks_like_home_does_not_overflow() {
        assert!(looks_like_home(u32::MAX, u32::MAX));
        assert!(!looks_like_home(u32::MAX / 2, u32::MAX));
    }

    // ---- scan_decision and action_allowed ----

    #[test]
    fn home_records_outside_only_looks_unknown_refuses() {
        assert_eq!(scan_decision(Place::Home, false), Ok(ScanKind::Home));
        assert_eq!(scan_decision(Place::Outside, false), Ok(ScanKind::Outside));
        assert_eq!(scan_decision(Place::Unknown, false), Err("NETWORK_UNKNOWN"));
    }

    #[test]
    fn no_scan_while_the_home_router_is_silent() {
        assert_eq!(scan_decision(Place::Home, true), Err("ROUTER_SILENT"));
        assert_eq!(ROUTER_SILENT, "ROUTER_SILENT");
        // grace only ever makes Home; the other places decide as without it
        assert_eq!(scan_decision(Place::Outside, true), Ok(ScanKind::Outside));
        assert_eq!(scan_decision(Place::Unknown, true), Err("NETWORK_UNKNOWN"));
    }

    #[test]
    fn everything_is_allowed_at_home() {
        for a in ALL_ACTIONS {
            assert!(action_allowed(Place::Home, a), "{a:?}");
            assert_eq!(check_action(Place::Home, a), Ok(()));
        }
    }

    #[test]
    fn outside_allows_only_ping_and_the_speed_test() {
        for a in ALL_ACTIONS {
            let expected = matches!(a, Action::Ping | Action::SpeedTest);
            assert_eq!(action_allowed(Place::Outside, a), expected, "{a:?}");
        }
        for a in [Action::Rename, Action::SetKnown, Action::SetType, Action::Wake] {
            assert_eq!(check_action(Place::Outside, a), Err("NOT_ALLOWED"), "{a:?}");
        }
    }

    #[test]
    fn no_network_text_matches_the_adapter_error() {
        assert_eq!(NO_NETWORK, crate::error::ScanError::NoNetwork.to_string());
    }

    #[test]
    fn action_decision_for_every_action_and_state() {
        const EDITS: [Action; 3] = [Action::Rename, Action::SetKnown, Action::SetType];
        for a in ALL_ACTIONS {
            let edit = EDITS.contains(&a);
            for held in [false, true] {
                // with a place, the look changes nothing: check_action decides
                assert_eq!(action_decision(a, Some(Place::Home), held), Ok(()), "{a:?} home {held}");
                let outside = if matches!(a, Action::Ping | Action::SpeedTest) { Ok(()) } else { Err("NOT_ALLOWED") };
                assert_eq!(action_decision(a, Some(Place::Outside), held), outside, "{a:?} outside {held}");
                assert_eq!(action_decision(a, Some(Place::Unknown), held), Err("NOT_ALLOWED"), "{a:?} unknown {held}");
            }
            // no network, no Outside look: home edits work as before; the rest needs the network
            let expected = if edit { Ok(()) } else { Err("NO_NETWORK") };
            assert_eq!(action_decision(a, None, false), expected, "{a:?} no network");
            // no network after an Outside look this run: edits refused
            let expected = if edit { Err("NOT_ALLOWED") } else { Err("NO_NETWORK") };
            assert_eq!(action_decision(a, None, true), expected, "{a:?} no network, look held");
        }
    }

    #[test]
    fn a_scan_finishes_only_on_the_network_it_started_on() {
        assert_eq!(check_same_network(GW, Place::Home, GW, Place::Home, false), Ok(()));
        assert_eq!(check_same_network(GW, Place::Outside, &GW.to_lowercase(), Place::Outside, false), Ok(()));
        assert_eq!(check_same_network(GW, Place::Home, OTHER_GW, Place::Home, false), Err("NETWORK_CHANGED"));
        assert_eq!(check_same_network(GW, Place::Home, "no-mac:10.0.0.0/24", Place::Home, false), Err("NETWORK_CHANGED"));
        assert_eq!(check_same_network(GW, Place::Outside, GW, Place::Home, false), Err("NETWORK_CHANGED"));
        assert_eq!(check_same_network(GW, Place::Home, GW, Place::Unknown, false), Err("NETWORK_CHANGED"));
    }

    #[test]
    fn a_home_scan_does_not_finish_while_the_router_is_silent() {
        // same network by the remembered key, but home is not proven by a MAC read at the end
        assert_eq!(check_same_network(GW, Place::Home, GW, Place::Home, true), Err("ROUTER_SILENT"));
        // a network change is still reported as such
        assert_eq!(check_same_network(GW, Place::Outside, GW, Place::Home, true), Err("NETWORK_CHANGED"));
        assert_eq!(check_same_network(OTHER_GW, Place::Home, GW, Place::Home, true), Err("NETWORK_CHANGED"));
    }

    #[test]
    fn nothing_is_allowed_on_an_unknown_network() {
        for a in ALL_ACTIONS {
            assert!(!action_allowed(Place::Unknown, a), "{a:?}");
            assert_eq!(check_action(Place::Unknown, a), Err("NOT_ALLOWED"), "{a:?}");
        }
    }

    #[test]
    fn wake_is_refused_while_home_is_kept_only_by_grace() {
        for a in ALL_ACTIONS {
            let expected = if a == Action::Wake { Err("ROUTER_SILENT") } else { Ok(()) };
            assert_eq!(check_action_now(Place::Home, true, a), expected, "{a:?} graced");
            assert_eq!(check_action_now(Place::Home, false, a), Ok(()), "{a:?} proven home");
            // without grace the place decides as before
            assert_eq!(check_action_now(Place::Outside, false, a), check_action(Place::Outside, a), "{a:?} outside");
            assert_eq!(check_action_now(Place::Unknown, false, a), Err("NOT_ALLOWED"), "{a:?} unknown");
        }
    }

    // ---- known_here ----

    #[test]
    fn known_counts_store_devices_in_the_table_and_never_this_pc() {
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02", "AA:00:00:00:00:03", "AA:00:00:00:00:04"]);
        let neighbors = vec![n("192.168.50.13", "AA:00:00:00:00:01"), n("192.168.50.9", "CC:00:00:00:00:09")];
        // this PC has two adapters; one of them is remembered (the active one, from home scans)
        let pc = vec![mac("AA:00:00:00:00:03"), mac("DD:00:00:00:00:03")];
        assert_eq!(count_known(&store, &neighbors, &pc), (1, 3));
    }

    #[test]
    fn this_pc_in_the_neighbor_table_is_not_counted_either() {
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02"]);
        let neighbors = vec![n("192.168.50.13", "AA:00:00:00:00:01"), n("192.168.50.23", "AA:00:00:00:00:02")];
        let pc = vec![mac("AA:00:00:00:00:02")];
        assert_eq!(count_known(&store, &neighbors, &pc), (1, 1));
    }

    #[test]
    fn known_counts_compare_macs_and_skip_unparsable_rows() {
        let store = routers(&["AA:00:00:00:00:01", "not-a-mac", "aa:00:00:00:00:05"]);
        let neighbors = vec![n("192.168.50.13", "AA:00:00:00:00:01")];
        let pc = vec![mac("AA:00:00:00:00:05")];
        assert_eq!(count_known(&store, &neighbors, &pc), (1, 1));
        assert_eq!(count_known(&[], &neighbors, &pc), (0, 0));
    }

    // ---- mapping functions ----

    #[test]
    fn open_means_open_system_auth_and_no_cipher() {
        assert_eq!(wifi_security(1, 0), WifiSecurity::Open);
    }

    #[test]
    fn anything_else_is_secured() {
        for (auth, cipher) in [(1, 1), (1, 5), (1, 257), (2, 1), (4, 2), (7, 4), (9, 4), (10, 4), (11, 8), (6, 4), (0, 0)] {
            assert_eq!(wifi_security(auth, cipher), WifiSecurity::Secured, "auth {auth} cipher {cipher}");
        }
    }

    #[test]
    fn windows_categories_are_mapped() {
        assert_eq!(windows_category(0), Some(WindowsCategory::Public));
        assert_eq!(windows_category(1), Some(WindowsCategory::Private));
        assert_eq!(windows_category(2), Some(WindowsCategory::Domain));
        assert_eq!(windows_category(3), None);
        assert_eq!(windows_category(-1), None);
    }

    #[test]
    fn bands_come_from_the_centre_frequency() {
        assert_eq!(band_from_frequency_khz(2_412_000), Some("2.4 GHz"));
        assert_eq!(band_from_frequency_khz(2_484_000), Some("2.4 GHz"));
        assert_eq!(band_from_frequency_khz(5_180_000), Some("5 GHz"));
        assert_eq!(band_from_frequency_khz(5_885_000), Some("5 GHz"));
        assert_eq!(band_from_frequency_khz(5_955_000), Some("6 GHz"));
        assert_eq!(band_from_frequency_khz(7_115_000), Some("6 GHz"));
        assert_eq!(band_from_frequency_khz(0), None);
        assert_eq!(band_from_frequency_khz(60_480_000), None);
    }

    #[test]
    fn ssid_text_uses_the_given_length_and_handles_hebrew() {
        let mut buf = [0u8; 32];
        let name = "בית".as_bytes();
        buf[..name.len()].copy_from_slice(name);
        assert_eq!(ssid_text(&buf, name.len() as u32), Some("בית".to_string()));
        assert_eq!(ssid_text(&buf, 0), None);
        // a length past the buffer is clamped
        let full = [b'a'; 32];
        assert_eq!(ssid_text(&full, 99), Some("a".repeat(32)));
        // invalid UTF-8 is shown lossily, not dropped
        assert_eq!(ssid_text(&[0xFF, b'x'], 2), Some("\u{FFFD}x".to_string()));
    }

    #[test]
    fn gated_wlan_calls_run_only_when_access_is_allowed() {
        // AppCapabilityAccessStatus: 0 DeniedBySystem, 1 NotDeclaredByApp, 2 DeniedByUser,
        // 3 UserPromptRequired, 4 Allowed. Anything but Allowed could show a prompt or fail.
        assert!(gated_wlan_calls_allowed(Some(4)));
        for status in [Some(0), Some(1), Some(2), Some(3), Some(5), Some(-1), None] {
            assert!(!gated_wlan_calls_allowed(status), "{status:?}");
        }
    }

    #[test]
    fn signal_is_capped_at_100() {
        assert_eq!(signal_percent(0), 0);
        assert_eq!(signal_percent(73), 73);
        assert_eq!(signal_percent(100), 100);
        assert_eq!(signal_percent(250), 100);
    }

    // ---- answers ----

    #[test]
    fn only_home_and_outside_are_answers() {
        assert_eq!(parse_answer("home"), Ok(Answer::Home));
        assert_eq!(parse_answer("outside"), Ok(Answer::Outside));
        for bad in ["", "Home", "unknown", "away", "home "] {
            assert_eq!(parse_answer(bad), Err("NOT_ALLOWED"), "{bad:?}");
        }
    }

    #[test]
    fn answer_for_a_different_gateway_is_refused() {
        assert_eq!(check_answer(Answer::Home, Some(GW), Some(OTHER_GW)), Err("NETWORK_CHANGED"));
        assert_eq!(check_answer(Answer::Outside, Some(GW), Some(OTHER_GW)), Err("NETWORK_CHANGED"));
        assert_eq!(check_answer(Answer::Outside, None, Some(GW)), Err("NETWORK_CHANGED"));
        assert_eq!(check_answer(Answer::Outside, Some(GW), None), Err("NETWORK_CHANGED"));
    }

    #[test]
    fn home_needs_a_known_gateway_mac() {
        assert_eq!(check_answer(Answer::Home, None, None), Err("NOT_ALLOWED"));
        assert_eq!(check_answer(Answer::Home, Some(GW), Some(GW)), Ok(()));
        assert_eq!(check_answer(Answer::Home, Some("aa:aa:aa:00:00:01"), Some(GW)), Ok(()));
    }

    #[test]
    fn outside_works_with_or_without_a_gateway_mac() {
        assert_eq!(check_answer(Answer::Outside, None, None), Ok(()));
        assert_eq!(check_answer(Answer::Outside, Some(GW), Some(GW)), Ok(()));
    }

    // ---- facts and question ----

    fn oui() -> OuiDb {
        // A8:00:00 is a universal (not randomized) prefix; AE:AA:AA has the local bit set.
        OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,A80000,Acme Routers,X\nMA-L,AEAAAA,Fake Corp,X\n")
    }

    #[test]
    fn wifi_facts_carry_the_ssid_security_signal_band_category_and_vendor() {
        let os = OsFacts {
            ssid: Some("Cafe".into()),
            nlm_name: Some("Cafe 2".into()),
            security: Some(WifiSecurity::Open),
            signal: Some(64),
            band: Some("5 GHz".into()),
            category: Some(WindowsCategory::Public),
        };
        let f = build_facts(ConnectionKind::Wifi, Some("10.0.0.1".parse().unwrap()), Some(mac("A8:00:00:00:00:01")), &oui(), os);
        assert_eq!(f.name.as_deref(), Some("Cafe"));
        assert_eq!(f.connection, ConnectionKind::Wifi);
        assert_eq!(f.gateway_ip.as_deref(), Some("10.0.0.1"));
        assert_eq!(f.gateway_mac.as_deref(), Some("A8:00:00:00:00:01"));
        assert_eq!(f.gateway_vendor.as_deref(), Some("Acme Routers"));
        assert_eq!(f.wifi_security, Some(WifiSecurity::Open));
        assert_eq!(f.wifi_signal, Some(64));
        assert_eq!(f.wifi_band.as_deref(), Some("5 GHz"));
        assert_eq!(f.windows_category, Some(WindowsCategory::Public));
    }

    #[test]
    fn wifi_name_falls_back_to_the_windows_network_name() {
        // Windows 11 hides the SSID while Location access is off.
        let os = OsFacts { nlm_name: Some("Cafe".into()), ..OsFacts::default() };
        let f = build_facts(ConnectionKind::Wifi, None, None, &oui(), os);
        assert_eq!(f.name.as_deref(), Some("Cafe"));
    }

    #[test]
    fn cable_has_no_name_and_no_wifi_facts() {
        let os = OsFacts {
            ssid: Some("ghost".into()),
            nlm_name: Some("Network 3".into()),
            security: Some(WifiSecurity::Secured),
            signal: Some(50),
            band: Some("2.4 GHz".into()),
            category: Some(WindowsCategory::Private),
        };
        let f = build_facts(ConnectionKind::Wired, Some("10.0.0.1".parse().unwrap()), None, &oui(), os);
        assert_eq!(f.name, None);
        assert_eq!(f.wifi_security, None);
        assert_eq!(f.wifi_signal, None);
        assert_eq!(f.wifi_band, None);
        assert_eq!(f.windows_category, Some(WindowsCategory::Private));
        assert_eq!(f.gateway_mac, None);
        assert_eq!(f.gateway_vendor, None);
    }

    #[test]
    fn randomized_gateway_mac_has_no_vendor() {
        let f = build_facts(ConnectionKind::Wifi, None, Some(mac("AE:AA:AA:00:00:01")), &oui(), OsFacts::default());
        assert_eq!(f.gateway_mac.as_deref(), Some("AE:AA:AA:00:00:01"));
        assert_eq!(f.gateway_vendor, None);
    }

    #[test]
    fn question_counts_and_flags() {
        let facts = build_facts(ConnectionKind::Wifi, None, Some(mac(GW)), &oui(), OsFacts::default());
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02", "AA:00:00:00:00:03"]);
        let neighbors = vec![n("192.168.50.13", "AA:00:00:00:00:01")];
        let pc = vec![mac("AA:00:00:00:00:02")];
        let q = build_question(facts, &store, &neighbors, &pc, InternetLine::Unknown, false);
        // this PC (…:02) is in neither number
        assert_eq!(q.known_total, 2);
        assert_eq!(q.known_here, 1);
        assert!(q.looks_like_home);
        assert_eq!(q.looks_like_home_reason, Some(LooksLikeHomeReason::Devices));
        assert_eq!(q.internet_line, InternetLine::Unknown);
        assert!(q.can_remember);
    }

    #[test]
    fn the_same_internet_line_makes_a_network_look_like_home() {
        // a stranger's network by the devices, but the same public IP as home
        let facts = || build_facts(ConnectionKind::Wifi, None, Some(mac(OTHER_GW)), &oui(), OsFacts::default());
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02", "AA:00:00:00:00:03"]);
        let q = build_question(facts(), &store, &[], &[], InternetLine::Same, false);
        assert!(q.looks_like_home);
        assert_eq!(q.looks_like_home_reason, Some(LooksLikeHomeReason::Line));
        assert_eq!(q.internet_line, InternetLine::Same);
        // another line and too few devices: it does not
        let q = build_question(facts(), &store, &[], &[], InternetLine::Different, false);
        assert!(!q.looks_like_home);
        assert_eq!(q.looks_like_home_reason, None);
        assert_eq!(q.internet_line, InternetLine::Different);
        // both hold: the line is the reason given
        let here = vec![n("10.0.0.5", "AA:00:00:00:00:01"), n("10.0.0.6", "AA:00:00:00:00:02")];
        let q = build_question(facts(), &store, &here, &[], InternetLine::Same, false);
        assert_eq!(q.looks_like_home_reason, Some(LooksLikeHomeReason::Line));
    }

    #[test]
    fn this_pc_alone_does_not_make_a_network_look_like_home() {
        // Part 1 counted this PC as here: one remembered device plus the PC looked like home.
        let facts = build_facts(ConnectionKind::Wifi, None, Some(mac(OTHER_GW)), &oui(), OsFacts::default());
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02", "AA:00:00:00:00:03"]);
        let neighbors = vec![n("10.0.0.5", "AA:00:00:00:00:01")];
        let pc = vec![mac("AA:00:00:00:00:02")];
        let q = build_question(facts, &store, &neighbors, &pc, InternetLine::Unknown, false);
        assert_eq!((q.known_here, q.known_total), (1, 2));
        let q = build_question(
            build_facts(ConnectionKind::Wifi, None, Some(mac(OTHER_GW)), &oui(), OsFacts::default()),
            &store,
            &[],
            &pc,
            InternetLine::Unknown,
            false,
        );
        assert_eq!((q.known_here, q.known_total), (0, 2));
        assert!(!q.looks_like_home);
    }

    #[test]
    fn the_question_says_whether_its_router_is_forgotten() {
        let facts = || build_facts(ConnectionKind::Wifi, None, Some(mac(OTHER_GW)), &oui(), OsFacts::default());
        assert!(build_question(facts(), &[], &[], &[], InternetLine::Same, true).router_forgotten);
        assert!(!build_question(facts(), &[], &[], &[], InternetLine::Same, false).router_forgotten);
        // the flag changes nothing else in the question
        let store = routers(&["AA:00:00:00:00:01"]);
        let a = build_question(facts(), &store, &[], &[], InternetLine::Same, true);
        let b = build_question(facts(), &store, &[], &[], InternetLine::Same, false);
        assert_eq!(NetworkQuestion { router_forgotten: false, ..a }, b);
    }

    #[test]
    fn question_without_a_gateway_mac_cannot_remember() {
        let facts = build_facts(ConnectionKind::Wired, None, None, &oui(), OsFacts::default());
        let q = build_question(facts, &[], &[], &[], InternetLine::Unknown, false);
        assert!(!q.can_remember);
        assert_eq!(q.known_total, 0);
        assert_eq!(q.known_here, 0);
        assert!(!q.looks_like_home);
    }

    /// Read-only look at this PC: nothing is sent (the gateway MAC is read passively).
    /// Run with `cargo test --offline --lib -- --ignored --nocapture prints_this_pcs_network_facts`.
    #[test]
    #[ignore]
    fn prints_this_pcs_network_facts() {
        let adapter = crate::adapter::active_adapter().expect("adapter");
        let gateway_mac = adapter.gateway.and_then(|g| {
            read_neighbor_table().ok().and_then(|t| gateway_mac_in(&t, adapter.if_index, g))
        });
        let is_wifi = adapter.info.connection == ConnectionKind::Wifi;
        let os = os::read_os_facts(adapter.if_index, is_wifi);
        println!("os facts: {os:?}");
        {
            let _com = os::ComGuard::new();
            let status = os::wifi_access_status();
            println!("wiFiControl access status: {status:?} (4 = Allowed), gated calls allowed: {}", gated_wlan_calls_allowed(status));
            // read_wlan itself refuses the gated calls unless the status is Allowed.
            for guid in os::connected_wlan_guids() {
                let w = os::read_wlan(&guid);
                match w {
                    Some(w) => println!(
                        "connected Wi-Fi interface: ssid {}, security {:?}, signal {:?}, band {:?}",
                        if w.ssid.is_some() { "<ssid read>" } else { "none" },
                        w.security,
                        w.signal,
                        w.band
                    ),
                    None => println!("connected Wi-Fi interface: not read"),
                }
            }
        }
        let facts = build_facts(adapter.info.connection, adapter.gateway, gateway_mac, &OuiDb::from_csv(""), os);
        println!("facts: {}", serde_json::to_string_pretty(&facts).unwrap());
    }

    #[test]
    fn strangers_network_does_not_look_like_home() {
        let facts = build_facts(ConnectionKind::Wifi, None, Some(mac(OTHER_GW)), &oui(), OsFacts::default());
        let store = routers(&["AA:00:00:00:00:01", "AA:00:00:00:00:02", "AA:00:00:00:00:03"]);
        let neighbors = vec![n("10.0.0.5", "CC:00:00:00:00:05")];
        let pc = vec![mac("AA:00:00:00:00:02")];
        let q = build_question(facts, &store, &neighbors, &pc, InternetLine::Unknown, false);
        assert_eq!((q.known_here, q.known_total), (0, 2));
        assert!(!q.looks_like_home);
    }
}
