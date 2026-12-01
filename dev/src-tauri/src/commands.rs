use tauri::{AppHandle, Manager, State, WebviewWindow};

use std::net::Ipv4Addr;

use std::sync::Mutex;

use crate::grace::MissCount;
use crate::hints::{read_second_plan, read_second_question};
use crate::link::{action_networks, check_second_answer, ActionNet};
use crate::lock::{guard, read_lock_state, switch_lock, unlock_with, LockOutcome, LockState, WindowsVerifier};
use crate::model::{MacAddr, PingResult, Place, PlaceReport, Snapshot, SpeedResult};
use crate::network::{
    action_decision, check_action_now, check_answer, current_network, read_gateway_mac, parse_answer, read_facts, read_question, scan_decision, Action,
    Answer, CurrentNetwork, NETWORK_CHANGED, NOT_ALLOWED, NO_NETWORK,
};
use crate::ping::{home_ping_target, look_ping_target, ping_once};
use crate::routers::{forget_router, home_network_rows, routers_here, HomeNetwork};
use crate::scan::{prune_look, run_scan, unix_now, AppState, BusyGuard};
use crate::speed::run_speed_test;
use crate::store::{Store, DEVICE_TYPES};
use crate::wol::{send_wake, subnet_broadcast, wake_target};

const MAX_NAME_CHARS: usize = 32;

/// Trims the name and checks it is 1 to 32 characters (not bytes: names are Hebrew).
pub fn validate_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    let chars = trimmed.chars().count();
    if chars == 0 || chars > MAX_NAME_CHARS {
        return Err("INVALID_NAME".to_string());
    }
    Ok(trimmed)
}

/// `None` clears the type; anything else must be one of `DEVICE_TYPES`.
pub fn validate_device_type(device_type: Option<&str>) -> Result<Option<&str>, String> {
    match device_type {
        None => Ok(None),
        Some(t) if DEVICE_TYPES.contains(&t) => Ok(Some(t)),
        Some(_) => Err("INVALID_TYPE".to_string()),
    }
}

/// The lock guard (`lock::guard`): the first statement of every command except `lock_state` and
/// `unlock`. `"LOCKED"` while the app is locked, before any OS read, store read or busy flag.
fn check_lock(state: &AppState, command: &str) -> Result<(), String> {
    guard(&state.lock, command)
}

fn lock_store(state: &AppState) -> Result<std::sync::MutexGuard<'_, crate::store::Store>, String> {
    state.store.lock().map_err(|_| "SQL: store lock poisoned".to_string())
}

/// Where the PC is right now (re-evaluated by every command: the laptop may have moved).
/// `count` is `MissCount::Advance` only for `network_place` (the UI's timer tick).
/// Drops the Outside look once it no longer describes this network. The look lock is taken
/// after `current_network` returns and is never held with another lock.
async fn place_now(state: &AppState, count: MissCount) -> Result<CurrentNetwork, String> {
    let net = current_network(state, count).await?;
    let mut look = state.outside_look.lock().map_err(|_| "STATE: look lock poisoned".to_string())?;
    prune_look(&mut look, net.place, &net.key);
    Ok(net)
}

/// `"NOT_ALLOWED"` unless `action` is allowed where `net` is; `"ROUTER_SILENT"` for Wake while
/// home is kept only by grace (`check_action_now`).
fn allow(net: &CurrentNetwork, action: Action) -> Result<(), String> {
    check_action_now(net.place, net.graced, action).map_err(str::to_string)
}

/// The home networks Ping and Wake may use now (`action_networks`): the primary network, plus the
/// second network of this run's last home scan while its adapter and its router are unchanged
/// (the router's MAC is read passively). Also the upstream router's MAC recorded by that scan,
/// for Wake. The networks lock is taken alone.
fn home_networks_now(state: &AppState, net: &CurrentNetwork) -> Result<(Vec<ActionNet>, Option<MacAddr>), String> {
    let scanned = state.home_networks.lock().map_err(|_| "STATE: networks lock poisoned".to_string())?.clone();
    let nets = action_networks(&net.adapter, &net.key, &net.others, scanned.as_ref(), read_gateway_mac);
    let upstream_router = scanned
        .filter(|h| h.primary_key.eq_ignore_ascii_case(&net.key))
        .and_then(|h| h.secondary)
        .and_then(|s| s.gateway_mac);
    Ok((nets, upstream_router))
}

/// The decision for a store-only edit (rename, trust, type): like `place_now`, but with no
/// network the edit of a remembered home device still works, unless this run's last scan was
/// an Outside look (`action_decision`). Any other error of `current_network` is returned.
async fn allow_edit(state: &AppState, action: Action) -> Result<(), String> {
    let place = match place_now(state, MissCount::Keep).await {
        Ok(net) => Some(net.place),
        Err(e) if e == NO_NETWORK => None,
        Err(e) => return Err(e),
    };
    let look_held = state.outside_look.lock().map_err(|_| "STATE: look lock poisoned".to_string())?.is_some();
    action_decision(action, place, look_held).map_err(str::to_string)
}

/// Scans the network. At home the scan is recorded; outside (the owner chose it) the same
/// sweep runs but the result lives in memory only (the Outside look) and nothing is written;
/// on an unknown network it returns `"NETWORK_UNKNOWN"` without sweeping or writing; while home
/// is kept only by grace (the router is silent) it returns `"ROUTER_SILENT"`, also without
/// sweeping or writing.
#[tauri::command]
pub async fn scan_network(state: State<'_, AppState>) -> Result<Snapshot, String> {
    check_lock(&state, "scan_network")?;
    let _guard = BusyGuard::try_acquire(&state.scan_in_progress)
        .ok_or_else(|| "SCAN_IN_PROGRESS".to_string())?;
    let net = place_now(&state, MissCount::Keep).await?;
    let kind = scan_decision(net.place, net.graced).map_err(str::to_string)?;
    let facts = read_facts(&net, &state.oui).await;
    let outcome = run_scan(kind, net, facts, &state).await?;
    // Home: `None` (prune already dropped any look). Outside: the new look replaces the old one.
    *state.outside_look.lock().map_err(|_| "STATE: look lock poisoned".to_string())? = outcome.look;
    Ok(outcome.snapshot)
}

/// Where the PC is. On an unknown network the report carries the question (with the internet
/// line from the one public-IP lookup allowed before the answer). At a home proven by the
/// router's MAC it may carry the second-network question (`hints::read_second_question`: the
/// rule of the scan, from the hop the last home scan found; never probes). `routerSilent` is true
/// while home is kept only by grace. Never sweeps; sends at most one datagram to the gateway to
/// learn its MAC. This is the check that advances the grace miss count: while the home router is
/// silent it answers `home` for up to `MISSES_BEFORE_UNKNOWN` calls in a row.
#[tauri::command]
pub async fn network_place(state: State<'_, AppState>) -> Result<PlaceReport, String> {
    check_lock(&state, "network_place")?;
    let net = place_now(&state, MissCount::Advance).await?;
    let (question, second_network) = match net.place {
        Place::Unknown => (Some(read_question(&state, &net).await?), None),
        Place::Home => (None, read_second_question(&state, &net).await?),
        Place::Outside => (None, None),
    };
    let router_silent = router_silent(net.place, net.graced);
    Ok(PlaceReport { place: net.place, question, second_network, router_silent })
}

/// `PlaceReport::router_silent`: true exactly when the place is home kept only by the grace
/// period (the router's MAC was not read in this evaluation).
pub fn router_silent(place: Place, graced: bool) -> bool {
    place == Place::Home && graced
}

/// The owner's answer to the second-network question. `gateway_mac` must be the gateway MAC of
/// the question pending right now (re-read: home proven by a MAC read, a second adapter whose
/// gateway has this MAC, not a home router, not declined, and either the remembered upstream hop
/// without proof or a router the owner forgot); otherwise `"NETWORK_CHANGED"` and nothing is
/// written. Then `record_second_answer`.
#[tauri::command]
pub async fn answer_second_network(state: State<'_, AppState>, gateway_mac: String, include: bool) -> Result<(), String> {
    check_lock(&state, "answer_second_network")?;
    let net = current_network(&state, MissCount::Keep).await?;
    let plan = read_second_plan(&state, &net).await?;
    let mac = check_second_answer(plan.ask.as_ref(), &gateway_mac).map_err(str::to_string)?;
    record_second_answer(&state.store, &state.declined_second, mac, include, unix_now())
}

/// Records the checked answer to the second-network question. `include: true` is the owner's yes:
/// the router becomes a home router and leaves the forgotten list (`add_home_router_by_owner`; the
/// next home scan links that network by rule (a)). `false` is kept in memory for this run only
/// (`declined`): that network is not asked about, looked up or linked again; a forgotten router
/// stays forgotten. Each lock is taken alone.
pub fn record_second_answer(
    store: &Mutex<Store>,
    declined: &Mutex<Vec<MacAddr>>,
    mac: MacAddr,
    include: bool,
    now: i64,
) -> Result<(), String> {
    if include {
        store
            .lock()
            .map_err(|_| "SQL: store lock poisoned".to_string())?
            .add_home_router_by_owner(&mac.to_string(), now)
            .map_err(|e| e.to_string())?;
    } else {
        let mut declined = declined.lock().map_err(|_| "STATE: declined lock poisoned".to_string())?;
        if !declined.contains(&mac) {
            declined.push(mac);
        }
    }
    Ok(())
}

/// The owner's answer for the current network. `gateway_mac` is the one the question showed;
/// if the PC is now behind another gateway the answer is refused with `"NETWORK_CHANGED"`.
/// `"home"` remembers the gateway MAC (refused with `"NOT_ALLOWED"` when it is unknown);
/// `"outside"` keeps the choice in memory for this run only.
#[tauri::command]
pub async fn answer_network(
    state: State<'_, AppState>,
    place: String,
    gateway_mac: Option<String>,
) -> Result<(), String> {
    check_lock(&state, "answer_network")?;
    let answer = parse_answer(&place).map_err(str::to_string)?;
    let net = current_network(&state, MissCount::Keep).await?;
    // While home is kept by grace no question is open: an answer can only be a stale one.
    if net.graced {
        return Err(NETWORK_CHANGED.to_string());
    }
    let current = net.gateway_mac.map(|m| m.to_string());
    check_answer(answer, gateway_mac.as_deref(), current.as_deref()).map_err(str::to_string)?;
    record_network_answer(&state.store, &state.outside_choice, answer, current, net.key, unix_now())
}

/// Records the checked answer for the current network (`current`: its gateway MAC, `key`: its
/// network key). "At home" is the owner's yes: the gateway MAC becomes a home router and leaves
/// the forgotten list (`add_home_router_by_owner`) and the Outside choice is cleared. "Outside" is
/// kept in memory for this run only (`choice`); nothing is written, a forgotten router stays
/// forgotten. Each guard lives in its own statement: no two locks are ever held together.
pub fn record_network_answer(
    store: &Mutex<Store>,
    choice: &Mutex<Option<String>>,
    answer: Answer,
    current: Option<String>,
    key: String,
    now: i64,
) -> Result<(), String> {
    let new_choice = match answer {
        Answer::Home => {
            // `check_answer` already refused home without a gateway MAC; this is only a guard.
            let mac = current.ok_or_else(|| "STATE: home answer without a gateway MAC".to_string())?;
            store
                .lock()
                .map_err(|_| "SQL: store lock poisoned".to_string())?
                .add_home_router_by_owner(&mac, now)
                .map_err(|e| e.to_string())?;
            None
        }
        Answer::Outside => Some(key),
    };
    *choice.lock().map_err(|_| "STATE: choice lock poisoned".to_string())? = new_choice;
    Ok(())
}

/// Renames a remembered device. Home only (`"NOT_ALLOWED"` elsewhere).
#[tauri::command]
pub async fn rename_device(
    state: State<'_, AppState>,
    mac: String,
    name: String,
) -> Result<(), String> {
    check_lock(&state, "rename_device")?;
    allow_edit(&state, Action::Rename).await?;
    let name = validate_name(&name)?;
    lock_store(&state)?.rename_device(&mac, name).map_err(|e| e.to_string())
}

/// Marks a remembered device as known or not. Home only (`"NOT_ALLOWED"` elsewhere).
#[tauri::command]
pub async fn set_device_known(
    state: State<'_, AppState>,
    mac: String,
    known: bool,
) -> Result<(), String> {
    check_lock(&state, "set_device_known")?;
    allow_edit(&state, Action::SetKnown).await?;
    lock_store(&state)?.set_known(&mac, known).map_err(|e| e.to_string())
}

/// Sets or clears a remembered device's type. Home only (`"NOT_ALLOWED"` elsewhere).
#[tauri::command]
pub async fn set_device_type(
    state: State<'_, AppState>,
    mac: String,
    device_type: Option<String>,
) -> Result<(), String> {
    check_lock(&state, "set_device_type")?;
    allow_edit(&state, Action::SetType).await?;
    let device_type = validate_device_type(device_type.as_deref())?;
    lock_store(&state)?.set_device_type(&mac, device_type).map_err(|e| e.to_string())
}

/// Pings a device the app has seen. Only the MAC comes from the UI. At home the IP is read
/// from the last stored scan and must be a host of one of the scanned home networks (the primary
/// one, or the upstream one through the second adapter); outside it comes from the in-memory
/// Outside look of this network (never from the store) and must be a host of this PC's subnet.
/// Refused on an unknown network.
#[tauri::command]
pub async fn ping_device(state: State<'_, AppState>, mac: String) -> Result<PingResult, String> {
    check_lock(&state, "ping_device")?;
    let net = place_now(&state, MissCount::Keep).await?;
    allow(&net, Action::Ping)?;
    let mac: MacAddr = mac.parse().map_err(|_| "NOT_FOUND".to_string())?;
    let (local, prefix) = (net.adapter.local_ip, net.adapter.prefix_len);
    let ip = match net.place {
        Place::Home => {
            let ip = lock_store(&state)?
                .device_ip_in_last_scan(&mac.to_string())
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "NOT_FOUND".to_string())?;
            let ip: Ipv4Addr = ip.parse().map_err(|_| "NOT_FOUND".to_string())?;
            home_ping_target(ip, &home_networks_now(&state, &net)?.0).map_err(str::to_string)?
        }
        Place::Outside => {
            let look = state.outside_look.lock().map_err(|_| "STATE: look lock poisoned".to_string())?;
            look_ping_target(look.as_ref(), &net.key, &mac, local, prefix).map_err(str::to_string)?
        }
        // `allow` refused it above; kept so the match stays exhaustive and safe.
        Place::Unknown => return Err(NOT_ALLOWED.to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || ping_once(ip, 1000))
        .await
        .map_err(|e| format!("OS: {e}"))?
        .map_err(|e| e.to_string())
}

/// Sends a Wake-on-LAN packet for a device the app has seen, never for this PC (any adapter),
/// the main router or the upstream router. The network is the scanned home network that holds
/// the device's stored last IP (so it also works for an offline device); the packet goes to that
/// subnet's broadcast from this PC's address on it. A device with no last IP or one in no scanned
/// home network is refused.
/// Home only (`"NOT_ALLOWED"` elsewhere); `"ROUTER_SILENT"` while home is kept only by grace
/// (nothing is sent).
#[tauri::command]
pub async fn wake_device(state: State<'_, AppState>, mac: String) -> Result<(), String> {
    check_lock(&state, "wake_device")?;
    let net = place_now(&state, MissCount::Keep).await?;
    allow(&net, Action::Wake)?;
    let mac: MacAddr = mac.parse().map_err(|_| "NOT_FOUND".to_string())?;
    let (exists, last_ip) = {
        let store = lock_store(&state)?;
        let key = mac.to_string();
        (
            store.device_exists(&key).map_err(|e| e.to_string())?,
            store.device_last_ip(&key).map_err(|e| e.to_string())?,
        )
    };
    if !exists {
        return Err("NOT_FOUND".to_string());
    }
    let last_ip = last_ip.and_then(|ip| ip.parse::<Ipv4Addr>().ok());
    let (nets, upstream_router) = home_networks_now(&state, &net)?;
    let routers: Vec<MacAddr> = net.gateway_mac.into_iter().chain(upstream_router).collect();
    let target = *wake_target(&mac, &net.pc_macs, &routers, last_ip, &nets).map_err(str::to_string)?;
    send_wake(&mac, target.local_ip, subnet_broadcast(target.local_ip, target.prefix_len)).await;
    Ok(())
}

/// The place a speed result is judged by: a home kept only by grace (`graced`) is not proven
/// by a MAC read, so it counts as `Unknown` and the result is not saved.
pub fn proven_place(place: Place, graced: bool) -> Place {
    if graced {
        Place::Unknown
    } else {
        place
    }
}

/// A speed result measured the home network only when the PC was home when the test started
/// (`start`: network key and place) and is home on the same network when it ended (`end`;
/// `None` when the place could not be read).
pub fn speed_result_savable(start: (&str, Place), end: Option<(&str, Place)>) -> bool {
    let (start_key, start_place) = start;
    start_place == Place::Home
        && end.is_some_and(|(end_key, end_place)| end_place == Place::Home && end_key.eq_ignore_ascii_case(start_key))
}

/// Saves a finished speed result when `speed_result_savable`. Returns whether it was saved.
/// A store failure is logged, never an error: the measurement is still returned.
pub fn save_speed_if_home(
    start: (&str, Place),
    end: Option<(&str, Place)>,
    result: &SpeedResult,
    store: &Mutex<Store>,
) -> bool {
    if !speed_result_savable(start, end) {
        return false;
    }
    match store.lock() {
        Ok(store) => match store.save_speed(result) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("speed result not saved: {e}");
                false
            }
        },
        Err(_) => {
            eprintln!("speed result not saved: store lock poisoned");
            false
        }
    }
}

/// Runs one speed test (about 20 s). Only one at a time. Allowed at home and outside, refused
/// with `"NOT_ALLOWED"` on an unknown network. The result is always returned; it is saved only
/// when the place re-evaluated after the test is home.
#[tauri::command]
pub async fn run_speed_test_cmd(state: State<'_, AppState>) -> Result<SpeedResult, String> {
    check_lock(&state, "run_speed_test_cmd")?;
    let _guard = BusyGuard::try_acquire(&state.speed_in_progress)
        .ok_or_else(|| "SPEED_TEST_IN_PROGRESS".to_string())?;
    let start = place_now(&state, MissCount::Keep).await?;
    allow(&start, Action::SpeedTest)?;
    let result = run_speed_test().await?;
    let end = place_now(&state, MissCount::Keep).await.ok();
    save_speed_if_home(
        (&start.key, proven_place(start.place, start.graced)),
        end.as_ref().map(|n| (n.key.as_str(), proven_place(n.place, n.graced))),
        &result,
        &state.store,
    );
    Ok(result)
}

/// The last speed result measured at home (outside results are never saved).
#[tauri::command]
pub async fn last_speed_test(state: State<'_, AppState>) -> Result<Option<SpeedResult>, String> {
    check_lock(&state, "last_speed_test")?;
    lock_store(&state)?.last_speed().map_err(|e| e.to_string())
}

/// Runs one step of the lock (`f`, with the real Windows `Verifier`) on a blocking thread: the
/// availability check and the prompt block until Windows answers, so they never run on Tauri's
/// main thread or an async worker, and `f` takes each `AppState` lock only briefly (never while
/// Windows answers). `hwnd` is the app window's raw handle, for the prompt.
async fn on_lock_thread<R: Send + 'static>(
    app: AppHandle,
    hwnd: Option<isize>,
    f: impl FnOnce(&AppState, &WindowsVerifier) -> Result<R, String> + Send + 'static,
) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.try_state::<AppState>().ok_or_else(|| "STATE: app state missing".to_string())?;
        f(&state, &WindowsVerifier { hwnd })
    })
    .await
    .map_err(|e| format!("OS: {e}"))?
}

/// The raw handle of the window that called, for the Windows prompt; `None` when Tauri cannot
/// give it (the prompt is then not shown: `"unavailable"`). Tauri's `HWND` may come from another
/// version of the `windows` crate than ours, so it crosses as the raw pointer value.
fn window_handle(window: &WebviewWindow) -> Option<isize> {
    window.hwnd().ok().map(|h| h.0 as isize)
}

/// The app lock: `{ enabled, locked, available }`. Allowed while locked. Never prompts. The first
/// call of the run opens the app when the lock is on but Windows cannot confirm on this PC
/// (`enabled: true, locked: false, available: false`, so the UI can tell the owner).
#[tauri::command]
pub async fn lock_state(app: AppHandle) -> Result<LockState, String> {
    on_lock_thread(app, None, |state, v| read_lock_state(&state.store, &state.lock, v)).await
}

/// Opens a locked app after Windows confirms the owner (`"verified"`). Not locked:
/// `"notNeeded"`, no prompt. A cancelled or failed confirmation leaves the app locked.
/// Allowed while locked.
#[tauri::command]
pub async fn unlock(app: AppHandle, window: WebviewWindow) -> Result<LockOutcome, String> {
    let hwnd = window_handle(&window);
    on_lock_thread(app, hwnd, |state, v| unlock_with(&state.store, &state.lock, v)).await
}

/// Switches the lock setting. On needs Windows to confirm the owner first (otherwise it stays
/// off and the reason is returned); off needs a confirmation too unless Windows cannot confirm
/// on this PC right now. The same value again: `"notNeeded"`, no prompt.
#[tauri::command]
pub async fn set_lock_enabled(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<LockOutcome, String> {
    check_lock(&state, "set_lock_enabled")?;
    let hwnd = window_handle(&window);
    on_lock_thread(app, hwnd, move |state, v| switch_lock(&state.store, &state.lock, v, enabled)).await
}

/// The remembered home routers with their maker and what they are right now (`routers_here`):
/// `main`, `isp` (the second network linked by this run's last home scan), or `other`. Reads the
/// current network like any command that does not count a grace miss (`MissCount::Keep`); with
/// no network every row is `other`.
#[tauri::command]
pub async fn home_networks(state: State<'_, AppState>) -> Result<Vec<HomeNetwork>, String> {
    check_lock(&state, "home_networks")?;
    let net = match current_network(&state, MissCount::Keep).await {
        Ok(net) => Some(net),
        Err(e) if e == NO_NETWORK => None,
        Err(e) => return Err(e),
    };
    let scanned = state.home_networks.lock().map_err(|_| "STATE: networks lock poisoned".to_string())?.clone();
    let (main, isp) = match &net {
        Some(n) => routers_here(Some(n.place), n.graced, n.gateway_mac, &n.key, scanned.as_ref()),
        None => (None, None),
    };
    let rows = lock_store(&state)?.home_router_rows().map_err(|e| e.to_string())?;
    Ok(home_network_rows(&rows, main, isp, &state.oui))
}

/// Forgets a home router (`routers::forget_router`): only its row of `home_routers` goes, and it
/// is recorded as forgotten (it comes back only by the owner's own yes); devices, names, scans
/// and history stay. If it was the home the PC is on, the next place check
/// is `Unknown` and the question appears. A MAC not stored is no error; a malformed one is
/// `"INVALID_MAC"`. Allowed in every place.
#[tauri::command]
pub async fn forget_home_router(state: State<'_, AppState>, mac: String) -> Result<(), String> {
    check_lock(&state, "forget_home_router")?;
    forget_router(&state.store, &state.home_grace, &state.home_networks, &mac, unix_now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_router_is_silent_only_while_home_is_kept_by_grace() {
        assert!(router_silent(Place::Home, true));
        assert!(!router_silent(Place::Home, false));
        // grace only ever keeps home; any other place is never "silent"
        assert!(!router_silent(Place::Outside, false));
        assert!(!router_silent(Place::Unknown, false));
        assert!(!router_silent(Place::Outside, true));
        assert!(!router_silent(Place::Unknown, true));
    }

    #[test]
    fn rejects_empty_and_whitespace_only() {
        assert_eq!(validate_name(""), Err("INVALID_NAME".to_string()));
        assert_eq!(validate_name("   \t "), Err("INVALID_NAME".to_string()));
    }

    #[test]
    fn counts_characters_not_bytes() {
        let ok = "א".repeat(32);
        assert_eq!(validate_name(&ok), Ok(ok.as_str()));
        let long = "א".repeat(33);
        assert_eq!(validate_name(&long), Err("INVALID_NAME".to_string()));
    }

    #[test]
    fn trims_surrounding_spaces() {
        assert_eq!(validate_name("  טלוויזיה  "), Ok("טלוויזיה"));
    }

    #[test]
    fn device_type_validator_accepts_none_and_listed_types() {
        assert_eq!(validate_device_type(None), Ok(None));
        for t in crate::store::DEVICE_TYPES {
            assert_eq!(validate_device_type(Some(t)), Ok(Some(t)));
        }
    }

    #[test]
    fn device_type_validator_rejects_anything_else() {
        for bad in ["", "TV", "tv ", "toaster", "desktop;"] {
            assert_eq!(validate_device_type(Some(bad)), Err("INVALID_TYPE".to_string()), "{bad:?}");
        }
    }

    fn speed(taken_at: i64) -> SpeedResult {
        SpeedResult { taken_at, down_mbps: 50.0, up_mbps: 10.0, ping_ms: 12.0 }
    }

    const HOME: &str = "A8:00:00:00:00:01";
    const CAFE: &str = "A8:00:00:00:00:02";

    #[test]
    fn a_speed_result_counts_only_home_to_home_on_one_network() {
        assert!(speed_result_savable((HOME, Place::Home), Some((HOME, Place::Home))));
        assert!(speed_result_savable((HOME, Place::Home), Some(("a8:00:00:00:00:01", Place::Home))));
        // started outside, ended at home: it measured the foreign network
        assert!(!speed_result_savable((CAFE, Place::Outside), Some((HOME, Place::Home))));
        // started at home, ended elsewhere or unreadable
        assert!(!speed_result_savable((HOME, Place::Home), Some((CAFE, Place::Outside))));
        assert!(!speed_result_savable((HOME, Place::Home), Some((HOME, Place::Unknown))));
        assert!(!speed_result_savable((HOME, Place::Home), None));
        // two home networks: moved from one to the other during the test
        assert!(!speed_result_savable((HOME, Place::Home), Some((CAFE, Place::Home))));
        assert!(!speed_result_savable((CAFE, Place::Outside), Some((CAFE, Place::Outside))));
        assert!(!speed_result_savable((HOME, Place::Unknown), Some((HOME, Place::Unknown))));
    }

    #[test]
    fn a_speed_result_is_saved_only_at_home() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        assert!(save_speed_if_home((HOME, Place::Home), Some((HOME, Place::Home)), &speed(1_000), &store));
        let home = store.lock().unwrap().last_speed().unwrap();
        assert_eq!(home, Some(speed(1_000)));

        for (start, end) in [
            ((CAFE, Place::Outside), Some((CAFE, Place::Outside))),
            ((CAFE, Place::Outside), Some((HOME, Place::Home))),
            ((HOME, Place::Home), Some((CAFE, Place::Outside))),
            ((HOME, Place::Home), None),
        ] {
            assert!(!save_speed_if_home(start, end, &speed(2_000), &store), "{start:?} {end:?}");
        }
        // `last_speed_test` keeps returning the last home result
        assert_eq!(store.lock().unwrap().last_speed().unwrap(), Some(speed(1_000)));
        assert_eq!(store.lock().unwrap().row_counts().iter().find(|(t, _)| *t == "speed_tests").unwrap().1, 1);
    }

    #[test]
    fn a_speed_result_is_not_saved_while_home_is_kept_by_grace() {
        assert_eq!(proven_place(Place::Home, false), Place::Home);
        assert_eq!(proven_place(Place::Home, true), Place::Unknown);
        assert_eq!(proven_place(Place::Outside, false), Place::Outside);
        let store = Mutex::new(Store::open_in_memory().unwrap());
        let home = |graced| (HOME, proven_place(Place::Home, graced));
        assert!(!save_speed_if_home(home(true), Some(home(false)), &speed(1_000), &store), "silent at the start");
        assert!(!save_speed_if_home(home(false), Some(home(true)), &speed(1_000), &store), "silent at the end");
        assert_eq!(store.lock().unwrap().last_speed().unwrap(), None);
        assert!(save_speed_if_home(home(false), Some(home(false)), &speed(1_000), &store));
    }

    #[test]
    fn an_outside_speed_result_on_an_empty_store_leaves_it_empty() {
        let store = Mutex::new(Store::open_in_memory().unwrap());
        assert!(!save_speed_if_home((CAFE, Place::Outside), Some((CAFE, Place::Outside)), &speed(2_000), &store));
        assert_eq!(store.lock().unwrap().last_speed().unwrap(), None);
    }
}
