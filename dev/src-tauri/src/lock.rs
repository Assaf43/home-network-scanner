//! The app lock: an optional confirmation through Windows' own user check (Windows Hello:
//! fingerprint, face or PIN) before the app shows anything. Off by default.
//!
//! The state machine (`read_lock_state`, `unlock_with`, `switch_lock`) and the guard decision
//! (`command_allowed`) are plain code tested with a fake `Verifier`; the Windows calls live in the
//! thin wrappers `lock_availability` and `confirm_user` (module `os`). The real prompt is reached
//! only through the `unlock` and `set_lock_enabled` commands.

use std::sync::Mutex;

use serde::Serialize;

use crate::network::LOCKED;
use crate::store::Store;

/// The prompt texts Windows shows above its confirmation.
pub const UNLOCK_PROMPT: &str = "Confirm it is you to open Home Network Scanner.";
pub const LOCK_ON_PROMPT: &str = "Confirm it is you to switch the lock on.";
pub const LOCK_OFF_PROMPT: &str = "Confirm it is you to switch the lock off.";

/// The lock's own commands: allowed while locked.
pub const LOCK_COMMANDS: [&str; 2] = ["lock_state", "unlock"];

/// Every other command: refused with `"LOCKED"` while locked. A test compares
/// `LOCK_COMMANDS` + `GUARDED_COMMANDS` with the names registered in `lib.rs`.
pub const GUARDED_COMMANDS: [&str; 14] = [
    "scan_network",
    "network_place",
    "answer_network",
    "answer_second_network",
    "rename_device",
    "set_device_known",
    "set_device_type",
    "ping_device",
    "wake_device",
    "run_speed_test_cmd",
    "last_speed_test",
    "set_lock_enabled",
    "home_networks",
    "forget_home_router",
];

/// Whether Windows can confirm the user on this PC right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Availability {
    Available,
    Unavailable,
}

/// The result of one confirmation request, or `NotNeeded` when no request was made because
/// nothing had to change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Confirmation {
    Verified,
    Cancelled,
    Unavailable,
    NotNeeded,
}

/// What `lock_state` reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockState {
    /// The stored setting.
    pub enabled: bool,
    /// Whether the core refuses every command but the lock's own right now.
    pub locked: bool,
    /// Whether Windows can confirm the user on this PC right now.
    pub available: bool,
}

/// What `unlock` and `set_lock_enabled` return: the state after the call and the confirmation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockOutcome {
    pub state: LockState,
    pub confirmation: Confirmation,
}

/// The lock of this run (memory only). `locked` starts as the stored setting, so with the lock
/// on no command passes before the first check; `resolved` turns true at the first availability
/// check of the run, which opens the app when Windows cannot confirm on this PC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LockMemory {
    pub locked: bool,
    pub resolved: bool,
}

impl LockMemory {
    /// The memory at app start: locked exactly when the setting is on.
    pub fn at_start(enabled: bool) -> LockMemory {
        LockMemory { locked: enabled, resolved: false }
    }
}

/// The seam between the state machine and Windows: the availability check (never a prompt) and
/// the confirmation request (the prompt).
pub trait Verifier {
    fn availability(&self) -> Availability;
    fn confirm(&self, message: &str) -> Confirmation;
}

/// The guard decision: the lock's own commands always pass; every other known command passes
/// only while unlocked; an unknown name never passes.
pub fn command_allowed(command: &str, locked: bool) -> bool {
    LOCK_COMMANDS.contains(&command) || (!locked && GUARDED_COMMANDS.contains(&command))
}

fn poisoned(what: &str) -> String {
    format!("STATE: {what} poisoned")
}

/// The stored setting, read under the store lock alone.
fn setting_now(store: &Mutex<Store>) -> Result<bool, String> {
    store.lock().map_err(|_| poisoned("store lock"))?.lock_enabled().map_err(|e| e.to_string())
}

/// Applies one availability check to the memory and returns the state. The first check of the
/// run opens the app when Windows cannot confirm (so the lock never shuts the owner out); a later
/// check never changes `locked`.
fn apply_check(memory: &mut LockMemory, enabled: bool, available: bool) -> LockState {
    if !memory.resolved {
        memory.resolved = true;
        if !available {
            memory.locked = false;
        }
    }
    LockState { enabled, locked: memory.locked, available }
}

/// Reads the setting, checks availability (no lock held while Windows answers) and applies the
/// check to the memory.
fn checked_state(store: &Mutex<Store>, memory: &Mutex<LockMemory>, v: &impl Verifier) -> Result<LockState, String> {
    let enabled = setting_now(store)?;
    let available = v.availability() == Availability::Available;
    let mut m = memory.lock().map_err(|_| poisoned("lock memory"))?;
    Ok(apply_check(&mut m, enabled, available))
}

/// What `set_lock_enabled` has to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchPlan {
    /// The setting already has the wanted value: nothing happens.
    Nothing,
    /// Refused without a prompt (switching on while Windows cannot confirm).
    Refuse(Confirmation),
    /// Ask with this prompt; switch only on `Verified`.
    Confirm(&'static str),
    /// Switch without a prompt (switching off while Windows cannot confirm: the app already
    /// opens unlocked in that state, and the setting could otherwise never be cleared).
    SwitchWithout,
}

/// The decision of `set_lock_enabled`.
pub fn plan_switch(current: bool, wanted: bool, available: bool) -> SwitchPlan {
    match (current == wanted, wanted, available) {
        (true, _, _) => SwitchPlan::Nothing,
        (false, true, false) => SwitchPlan::Refuse(Confirmation::Unavailable),
        (false, true, true) => SwitchPlan::Confirm(LOCK_ON_PROMPT),
        (false, false, false) => SwitchPlan::SwitchWithout,
        (false, false, true) => SwitchPlan::Confirm(LOCK_OFF_PROMPT),
    }
}

/// The one guard every command except `lock_state` and `unlock` calls first: `"LOCKED"` while
/// locked, before anything else happens. A poisoned lock refuses too.
pub fn guard(memory: &Mutex<LockMemory>, command: &str) -> Result<(), String> {
    let locked = memory.lock().map_err(|_| "STATE: lock memory poisoned".to_string())?.locked;
    if command_allowed(command, locked) {
        Ok(())
    } else {
        Err(LOCKED.to_string())
    }
}

/// `lock_state`: the setting, the lock of this run and the availability. The first availability
/// check of the run resolves the start: Windows cannot confirm → unlocked for this run.
pub fn read_lock_state(store: &Mutex<Store>, memory: &Mutex<LockMemory>, v: &impl Verifier) -> Result<LockState, String> {
    checked_state(store, memory, v)
}

/// `unlock`: not locked (also when this first check of the run opened the app) → `NotNeeded`,
/// no prompt. Locked while Windows cannot confirm → `Unavailable`, no prompt, still locked.
/// Locked → one confirmation; only `Verified` unlocks (for this run). No lock is held while the
/// prompt is open.
pub fn unlock_with(store: &Mutex<Store>, memory: &Mutex<LockMemory>, v: &impl Verifier) -> Result<LockOutcome, String> {
    let state = checked_state(store, memory, v)?;
    if !state.locked {
        return Ok(LockOutcome { state, confirmation: Confirmation::NotNeeded });
    }
    if !state.available {
        return Ok(LockOutcome { state, confirmation: Confirmation::Unavailable });
    }
    let confirmation = v.confirm(UNLOCK_PROMPT);
    let mut m = memory.lock().map_err(|_| poisoned("lock memory"))?;
    if confirmation == Confirmation::Verified {
        m.locked = false;
    }
    Ok(LockOutcome { state: LockState { locked: m.locked, ..state }, confirmation })
}

/// `set_lock_enabled` (`plan_switch`): switching on needs `Verified` (and Windows able to
/// confirm); switching off needs `Verified` unless Windows cannot confirm right now. The setting
/// is written only when it changes. The app stays unlocked for the rest of this run either way
/// (the command passed the guard, so it is unlocked already); a lock switched on applies from
/// the next start. No lock is held while the prompt is open.
pub fn switch_lock(
    store: &Mutex<Store>,
    memory: &Mutex<LockMemory>,
    v: &impl Verifier,
    wanted: bool,
) -> Result<LockOutcome, String> {
    let state = checked_state(store, memory, v)?;
    let (switch, confirmation) = match plan_switch(state.enabled, wanted, state.available) {
        SwitchPlan::Nothing => (false, Confirmation::NotNeeded),
        SwitchPlan::Refuse(c) => (false, c),
        SwitchPlan::SwitchWithout => (true, Confirmation::NotNeeded),
        SwitchPlan::Confirm(prompt) => {
            let c = v.confirm(prompt);
            (c == Confirmation::Verified, c)
        }
    };
    if switch {
        store
            .lock()
            .map_err(|_| poisoned("store lock"))?
            .set_lock_enabled(wanted)
            .map_err(|e| e.to_string())?;
    }
    let enabled = setting_now(store)?;
    let locked = memory.lock().map_err(|_| poisoned("lock memory"))?.locked;
    Ok(LockOutcome { state: LockState { enabled, locked, available: state.available }, confirmation })
}

// ---- Windows ----

use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifierAvailability};

/// The availability check's answer: only `Available` is available; every other value (also one
/// a later Windows may add) and any error is unavailable.
pub fn availability_from(r: windows::core::Result<UserConsentVerifierAvailability>) -> Availability {
    match r {
        Ok(UserConsentVerifierAvailability::Available) => Availability::Available,
        _ => Availability::Unavailable,
    }
}

/// The request's answer: `Verified`; the owner stopped or could not finish (`Canceled`,
/// `RetriesExhausted`, `DeviceBusy`) → `Cancelled`; Windows cannot confirm on this PC (no device,
/// not set up, disabled by policy), any unknown value and any error → `Unavailable`.
pub fn confirmation_from(r: windows::core::Result<UserConsentVerificationResult>) -> Confirmation {
    use UserConsentVerificationResult as R;
    match r {
        Ok(R::Verified) => Confirmation::Verified,
        Ok(R::Canceled) | Ok(R::RetriesExhausted) | Ok(R::DeviceBusy) => Confirmation::Cancelled,
        _ => Confirmation::Unavailable,
    }
}

/// Whether Windows can confirm the user on this PC now. Shows nothing. Blocking: call it from a
/// blocking thread.
pub fn lock_availability() -> Availability {
    availability_from(os::check_availability())
}

/// Asks Windows to confirm the user, with `message`, for the window `hwnd` (the app's main
/// window as a raw handle; `None` when it could not be read → `Unavailable`, no prompt). Shows
/// the Windows prompt and blocks until the owner answers: call it from a blocking thread, never
/// while holding an `AppState` lock.
pub fn confirm_user(hwnd: Option<isize>, message: &str) -> Confirmation {
    match hwnd {
        Some(hwnd) => confirmation_from(os::request_for_window(hwnd, message)),
        None => Confirmation::Unavailable,
    }
}

/// The real `Verifier`: Windows, for the app window `hwnd`.
pub struct WindowsVerifier {
    pub hwnd: Option<isize>,
}

impl Verifier for WindowsVerifier {
    fn availability(&self) -> Availability {
        lock_availability()
    }
    fn confirm(&self, message: &str) -> Confirmation {
        confirm_user(self.hwnd, message)
    }
}

mod os {
    use windows::core::{factory, Interface, Result, HSTRING};
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;

    use crate::network::ComGuard;

    /// `UserConsentVerifier::CheckAvailabilityAsync`, waited for on this (blocking) thread.
    pub(super) fn check_availability() -> Result<UserConsentVerifierAvailability> {
        let _com = ComGuard::new();
        UserConsentVerifier::CheckAvailabilityAsync()?.get()
    }

    /// The window-bound request of a desktop app (`IUserConsentVerifierInterop`), waited for on
    /// this (blocking) thread. The operation is released before the COM guard.
    pub(super) fn request_for_window(hwnd: isize, message: &str) -> Result<UserConsentVerificationResult> {
        let _com = ComGuard::new();
        let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()?;
        let op = request(&interop, HWND(hwnd as *mut core::ffi::c_void), &HSTRING::from(message), UserConsentVerifier::RequestVerificationAsync)?;
        op.get()
    }

    /// Calls the interop request with the result type of `RequestVerificationAsync` (an
    /// `IAsyncOperation<UserConsentVerificationResult>`): `_same_type_as` is never called, it only
    /// names that type, which lives in a crate this one does not depend on directly.
    fn request<T: Interface>(
        interop: &IUserConsentVerifierInterop,
        hwnd: HWND,
        message: &HSTRING,
        _same_type_as: fn(&HSTRING) -> Result<T>,
    ) -> Result<T> {
        // SAFETY: `interop` is a live factory interface; `hwnd` is the app's own top-level window,
        // read from Tauri just before (a stale handle makes Windows return an error, not UB);
        // `message` outlives the call; `T` is the interface the API documents for its out
        // parameter, and the binding passes `T::IID` so Windows checks it.
        unsafe { interop.RequestVerificationForWindowAsync::<T>(hwnd, message) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A fake Windows: a fixed availability and a fixed answer to every prompt; it records the
    /// prompts it was asked to show.
    struct Fake {
        available: bool,
        answer: Confirmation,
        prompts: RefCell<Vec<String>>,
    }

    impl Fake {
        fn new(available: bool, answer: Confirmation) -> Fake {
            Fake { available, answer, prompts: RefCell::new(Vec::new()) }
        }
        fn prompts(&self) -> Vec<String> {
            self.prompts.borrow().clone()
        }
    }

    impl Verifier for Fake {
        fn availability(&self) -> Availability {
            if self.available {
                Availability::Available
            } else {
                Availability::Unavailable
            }
        }
        fn confirm(&self, message: &str) -> Confirmation {
            self.prompts.borrow_mut().push(message.to_string());
            self.answer
        }
    }

    /// A store with the lock setting as given and the memory as the app starts with it.
    fn start(enabled: bool) -> (Mutex<Store>, Mutex<LockMemory>) {
        let store = Store::open_in_memory().unwrap();
        if enabled {
            store.set_lock_enabled(true).unwrap();
        }
        let memory = LockMemory::at_start(store.lock_enabled().unwrap());
        (Mutex::new(store), Mutex::new(memory))
    }

    fn state(enabled: bool, locked: bool, available: bool) -> LockState {
        LockState { enabled, locked, available }
    }

    fn enabled(store: &Mutex<Store>) -> bool {
        store.lock().unwrap().lock_enabled().unwrap()
    }

    // ---- the guard ----

    #[test]
    fn while_unlocked_every_command_passes() {
        for name in LOCK_COMMANDS.iter().chain(GUARDED_COMMANDS.iter()) {
            assert!(command_allowed(name, false), "{name}");
        }
    }

    #[test]
    fn while_locked_only_the_lock_commands_pass() {
        for name in LOCK_COMMANDS {
            assert!(command_allowed(name, true), "{name}");
        }
        for name in GUARDED_COMMANDS {
            assert!(!command_allowed(name, true), "{name}");
        }
    }

    #[test]
    fn an_unknown_command_never_passes() {
        for locked in [false, true] {
            assert!(!command_allowed("delete_everything", locked));
            assert!(!command_allowed("", locked));
            assert!(!command_allowed("Lock_State", locked), "names are exact");
        }
    }

    #[test]
    fn the_guard_returns_locked_and_follows_the_memory() {
        let memory = Mutex::new(LockMemory::at_start(true));
        for name in GUARDED_COMMANDS {
            assert_eq!(guard(&memory, name), Err("LOCKED".to_string()), "{name}");
        }
        for name in LOCK_COMMANDS {
            assert_eq!(guard(&memory, name), Ok(()), "{name}");
        }
        memory.lock().unwrap().locked = false;
        for name in GUARDED_COMMANDS {
            assert_eq!(guard(&memory, name), Ok(()), "{name}");
        }
    }

    /// The command names inside `generate_handler![...]` of `lib.rs`.
    fn registered_commands() -> Vec<String> {
        let lib = include_str!("lib.rs");
        let start = lib.find("generate_handler![").expect("generate_handler! in lib.rs") + "generate_handler![".len();
        let end = start + lib[start..].find(']').expect("closing bracket");
        lib[start..end]
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.rsplit("::").next().unwrap().to_string())
            .collect()
    }

    #[test]
    fn the_guard_knows_exactly_the_registered_commands() {
        let mut registered = registered_commands();
        registered.sort();
        let mut known: Vec<String> = LOCK_COMMANDS.iter().chain(GUARDED_COMMANDS.iter()).map(|s| s.to_string()).collect();
        known.sort();
        assert_eq!(registered, known, "a command added to lib.rs must be listed in lock.rs");
        assert_eq!(registered.len(), 16);
    }

    #[test]
    fn every_guarded_command_calls_the_guard_first_with_its_own_name() {
        let src = include_str!("commands.rs");
        for name in GUARDED_COMMANDS {
            let head = format!("pub async fn {name}(");
            let at = src.find(&head).unwrap_or_else(|| panic!("{name} not found in commands.rs"));
            let body = &src[at..];
            let open = body.find('{').unwrap();
            let first = body[open + 1..].trim_start().lines().next().unwrap().trim();
            assert_eq!(first, format!("check_lock(&state, \"{name}\")?;"), "{name}: the guard must be the first statement");
        }
        for name in LOCK_COMMANDS {
            assert!(src.contains(&format!("pub async fn {name}(")), "{name} lives in commands.rs");
        }
    }

    // ---- the state machine ----

    #[test]
    fn lock_off_the_app_is_open_and_nothing_is_asked() {
        for available in [true, false] {
            let (store, memory) = start(false);
            let v = Fake::new(available, Confirmation::Verified);
            assert_eq!(read_lock_state(&store, &memory, &v).unwrap(), state(false, false, available));
            let out = unlock_with(&store, &memory, &v).unwrap();
            assert_eq!(out, LockOutcome { state: state(false, false, available), confirmation: Confirmation::NotNeeded });
            assert!(v.prompts().is_empty());
            assert_eq!(store.lock().unwrap().setting("lock_enabled").unwrap(), None, "never written on its own");
        }
    }

    #[test]
    fn lock_on_and_available_starts_locked_and_stays_locked_until_verified() {
        let (store, memory) = start(true);
        assert!(memory.lock().unwrap().locked, "locked from the start, before any check");
        let v = Fake::new(true, Confirmation::Verified);
        assert_eq!(read_lock_state(&store, &memory, &v).unwrap(), state(true, true, true));
        assert_eq!(read_lock_state(&store, &memory, &v).unwrap(), state(true, true, true));
        assert!(v.prompts().is_empty(), "lock_state never prompts");
    }

    #[test]
    fn lock_on_and_unavailable_opens_for_this_run_and_says_so() {
        let (store, memory) = start(true);
        let v = Fake::new(false, Confirmation::Unavailable);
        assert_eq!(read_lock_state(&store, &memory, &v).unwrap(), state(true, false, false));
        assert_eq!(guard(&memory, "scan_network"), Ok(()));
        assert!(enabled(&store), "the setting is left as it is");
        assert!(v.prompts().is_empty());
    }

    #[test]
    fn availability_coming_back_later_does_not_lock_the_open_app() {
        let (store, memory) = start(true);
        read_lock_state(&store, &memory, &Fake::new(false, Confirmation::Unavailable)).unwrap();
        assert_eq!(read_lock_state(&store, &memory, &Fake::new(true, Confirmation::Verified)).unwrap(), state(true, false, true));
    }

    #[test]
    fn availability_lost_after_the_first_check_does_not_open_a_locked_app() {
        let (store, memory) = start(true);
        read_lock_state(&store, &memory, &Fake::new(true, Confirmation::Verified)).unwrap();
        assert_eq!(read_lock_state(&store, &memory, &Fake::new(false, Confirmation::Unavailable)).unwrap(), state(true, true, false));
        assert_eq!(guard(&memory, "scan_network"), Err("LOCKED".to_string()));
    }

    #[test]
    fn a_verified_unlock_opens_the_app_for_this_run() {
        let (store, memory) = start(true);
        let v = Fake::new(true, Confirmation::Verified);
        read_lock_state(&store, &memory, &v).unwrap();
        let out = unlock_with(&store, &memory, &v).unwrap();
        assert_eq!(out, LockOutcome { state: state(true, false, true), confirmation: Confirmation::Verified });
        assert_eq!(v.prompts(), [UNLOCK_PROMPT]);
        assert_eq!(guard(&memory, "scan_network"), Ok(()));
        // unlocking again asks nothing
        assert_eq!(unlock_with(&store, &memory, &v).unwrap().confirmation, Confirmation::NotNeeded);
        assert_eq!(v.prompts().len(), 1);
        // the setting stays on: the next start is locked again
        assert!(LockMemory::at_start(enabled(&store)).locked);
    }

    #[test]
    fn a_cancelled_or_failed_unlock_stays_locked() {
        for answer in [Confirmation::Cancelled, Confirmation::Unavailable] {
            let (store, memory) = start(true);
            let v = Fake::new(true, answer);
            read_lock_state(&store, &memory, &v).unwrap();
            let out = unlock_with(&store, &memory, &v).unwrap();
            assert_eq!(out, LockOutcome { state: state(true, true, true), confirmation: answer }, "{answer:?}");
            assert_eq!(guard(&memory, "network_place"), Err("LOCKED".to_string()));
        }
    }

    #[test]
    fn unlock_without_confirmation_available_stays_locked_without_a_prompt() {
        let (store, memory) = start(true);
        read_lock_state(&store, &memory, &Fake::new(true, Confirmation::Verified)).unwrap();
        let v = Fake::new(false, Confirmation::Verified);
        let out = unlock_with(&store, &memory, &v).unwrap();
        assert_eq!(out, LockOutcome { state: state(true, true, false), confirmation: Confirmation::Unavailable });
        assert!(v.prompts().is_empty());
    }

    #[test]
    fn unlock_as_the_first_check_of_the_run_resolves_like_lock_state() {
        // Windows cannot confirm: the first check opens the app, no prompt
        let (store, memory) = start(true);
        let v = Fake::new(false, Confirmation::Verified);
        let out = unlock_with(&store, &memory, &v).unwrap();
        assert_eq!(out, LockOutcome { state: state(true, false, false), confirmation: Confirmation::NotNeeded });
        assert!(v.prompts().is_empty());
        // Windows can confirm: the prompt is shown
        let (store, memory) = start(true);
        let v = Fake::new(true, Confirmation::Verified);
        assert_eq!(unlock_with(&store, &memory, &v).unwrap().confirmation, Confirmation::Verified);
        assert_eq!(v.prompts(), [UNLOCK_PROMPT]);
    }

    #[test]
    fn switching_on_needs_a_verified_confirmation() {
        let (store, memory) = start(false);
        let v = Fake::new(true, Confirmation::Verified);
        let out = switch_lock(&store, &memory, &v, true).unwrap();
        assert_eq!(out, LockOutcome { state: state(true, false, true), confirmation: Confirmation::Verified });
        assert_eq!(v.prompts(), [LOCK_ON_PROMPT]);
        assert!(enabled(&store));
        assert_eq!(guard(&memory, "scan_network"), Ok(()), "unlocked for the rest of this run");
        assert!(LockMemory::at_start(enabled(&store)).locked, "locked on the next start");
    }

    #[test]
    fn switching_on_cancelled_or_unconfirmed_leaves_it_off() {
        for answer in [Confirmation::Cancelled, Confirmation::Unavailable] {
            let (store, memory) = start(false);
            let v = Fake::new(true, answer);
            let out = switch_lock(&store, &memory, &v, true).unwrap();
            assert_eq!(out, LockOutcome { state: state(false, false, true), confirmation: answer }, "{answer:?}");
            assert!(!enabled(&store));
            assert_eq!(store.lock().unwrap().setting("lock_enabled").unwrap(), None, "nothing written");
        }
    }

    #[test]
    fn switching_on_while_windows_cannot_confirm_asks_nothing_and_stays_off() {
        let (store, memory) = start(false);
        let v = Fake::new(false, Confirmation::Verified);
        let out = switch_lock(&store, &memory, &v, true).unwrap();
        assert_eq!(out, LockOutcome { state: state(false, false, false), confirmation: Confirmation::Unavailable });
        assert!(v.prompts().is_empty());
        assert!(!enabled(&store));
    }

    #[test]
    fn switching_to_the_current_value_changes_nothing_and_asks_nothing() {
        let (store, memory) = start(false);
        let v = Fake::new(true, Confirmation::Verified);
        let out = switch_lock(&store, &memory, &v, false).unwrap();
        assert_eq!(out, LockOutcome { state: state(false, false, true), confirmation: Confirmation::NotNeeded });
        assert_eq!(store.lock().unwrap().setting("lock_enabled").unwrap(), None);

        let (store, memory) = start(true);
        read_lock_state(&store, &memory, &v).unwrap();
        unlock_with(&store, &memory, &v).unwrap();
        let v = Fake::new(true, Confirmation::Verified);
        let out = switch_lock(&store, &memory, &v, true).unwrap();
        assert_eq!(out, LockOutcome { state: state(true, false, true), confirmation: Confirmation::NotNeeded });
        assert!(v.prompts().is_empty());
    }

    #[test]
    fn switching_off_needs_a_verified_confirmation() {
        let (store, memory) = start(true);
        let v = Fake::new(true, Confirmation::Verified);
        read_lock_state(&store, &memory, &v).unwrap();
        unlock_with(&store, &memory, &v).unwrap();

        for answer in [Confirmation::Cancelled, Confirmation::Unavailable] {
            let v = Fake::new(true, answer);
            let out = switch_lock(&store, &memory, &v, false).unwrap();
            assert_eq!(out, LockOutcome { state: state(true, false, true), confirmation: answer }, "{answer:?}");
            assert_eq!(v.prompts(), [LOCK_OFF_PROMPT]);
            assert!(enabled(&store), "{answer:?}: stays on");
        }

        let v = Fake::new(true, Confirmation::Verified);
        let out = switch_lock(&store, &memory, &v, false).unwrap();
        assert_eq!(out, LockOutcome { state: state(false, false, true), confirmation: Confirmation::Verified });
        assert_eq!(v.prompts(), [LOCK_OFF_PROMPT]);
        assert!(!enabled(&store));
        assert!(!LockMemory::at_start(enabled(&store)).locked, "the next start is open");
    }

    #[test]
    fn switching_off_while_windows_cannot_confirm_needs_no_confirmation() {
        let (store, memory) = start(true);
        let v = Fake::new(false, Confirmation::Verified);
        assert_eq!(read_lock_state(&store, &memory, &v).unwrap(), state(true, false, false));
        let out = switch_lock(&store, &memory, &v, false).unwrap();
        assert_eq!(out, LockOutcome { state: state(false, false, false), confirmation: Confirmation::NotNeeded });
        assert!(v.prompts().is_empty());
        assert!(!enabled(&store));
    }

    #[test]
    fn the_switch_plan_for_every_case() {
        use SwitchPlan::*;
        for available in [true, false] {
            assert_eq!(plan_switch(false, false, available), Nothing);
            assert_eq!(plan_switch(true, true, available), Nothing);
        }
        assert_eq!(plan_switch(false, true, true), Confirm(LOCK_ON_PROMPT));
        assert_eq!(plan_switch(false, true, false), Refuse(Confirmation::Unavailable));
        assert_eq!(plan_switch(true, false, true), Confirm(LOCK_OFF_PROMPT));
        assert_eq!(plan_switch(true, false, false), SwitchWithout);
    }

    // ---- the mappings of the Windows values ----

    use windows::Security::Credentials::UI::{UserConsentVerificationResult as R, UserConsentVerifierAvailability as A};

    #[test]
    fn only_available_counts_as_available() {
        assert_eq!(availability_from(Ok(A::Available)), Availability::Available);
        for a in [A::DeviceNotPresent, A::NotConfiguredForUser, A::DisabledByPolicy, A::DeviceBusy, A(99), A(-1)] {
            assert_eq!(availability_from(Ok(a)), Availability::Unavailable, "{a:?}");
        }
        assert_eq!(availability_from(Err(windows::core::Error::empty())), Availability::Unavailable);
    }

    #[test]
    fn the_request_results_map_to_verified_cancelled_or_unavailable() {
        assert_eq!(confirmation_from(Ok(R::Verified)), Confirmation::Verified);
        for r in [R::Canceled, R::RetriesExhausted, R::DeviceBusy] {
            assert_eq!(confirmation_from(Ok(r)), Confirmation::Cancelled, "{r:?}");
        }
        for r in [R::DeviceNotPresent, R::NotConfiguredForUser, R::DisabledByPolicy, R(99), R(-1)] {
            assert_eq!(confirmation_from(Ok(r)), Confirmation::Unavailable, "{r:?}");
        }
        assert_eq!(confirmation_from(Err(windows::core::Error::empty())), Confirmation::Unavailable);
    }

    /// Read-only live check: what Windows says about the confirmation on this PC. It calls only
    /// `CheckAvailabilityAsync`, which shows nothing; it never requests a confirmation.
    #[test]
    #[ignore]
    fn live_lock_availability_on_this_pc() {
        println!("lock_availability() = {:?}", lock_availability());
    }

    #[test]
    fn the_shapes_cross_the_boundary_in_camel_case() {
        let out = LockOutcome { state: state(true, false, true), confirmation: Confirmation::NotNeeded };
        assert_eq!(
            serde_json::to_value(out).unwrap(),
            serde_json::json!({ "state": { "enabled": true, "locked": false, "available": true }, "confirmation": "notNeeded" })
        );
        for (c, text) in [
            (Confirmation::Verified, "verified"),
            (Confirmation::Cancelled, "cancelled"),
            (Confirmation::Unavailable, "unavailable"),
        ] {
            assert_eq!(serde_json::to_value(c).unwrap(), serde_json::json!(text));
        }
        assert_eq!(serde_json::to_value(Availability::Available).unwrap(), serde_json::json!("available"));
        assert_eq!(serde_json::to_value(Availability::Unavailable).unwrap(), serde_json::json!("unavailable"));
    }
}
