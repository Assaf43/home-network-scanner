pub mod adapter;
pub mod changes;
pub mod commands;
pub mod diff;
pub mod error;
pub mod grace;
pub mod hints;
pub mod link;
pub mod lock;
pub mod model;
pub mod neighbors;
pub mod network;
pub mod oui;
pub mod ping;
pub mod probe;
pub mod public_ip;
pub mod routers;
pub mod scan;
pub mod speed;
pub mod store;
pub mod sweep;
pub mod wol;

use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use tauri::path::BaseDirectory;
use tauri::Manager;

use crate::lock::LockMemory;
use crate::oui::OuiDb;
use crate::scan::{load_oui_file, AppState};
use crate::store::Store;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db_path = dir.join("network-orbit.db");
            let store = Store::open(&db_path)
                .map_err(|e| format!("cannot open database {}: {e}", db_path.display()))?;
            let session = store.begin_session()?;
            // With the lock on, the core is locked from the first moment (decided from the
            // setting alone); the first `lock_state` resolves whether Windows can confirm.
            let lock = LockMemory::at_start(store.lock_enabled()?);

            let oui = match app
                .path()
                .resolve("resources/oui.csv", BaseDirectory::Resource)
                .map_err(|e| e.to_string())
                .and_then(|p| load_oui_file(&p))
            {
                Ok(db) => db,
                Err(e) => {
                    eprintln!("OUI table not loaded, vendors will be empty: {e}");
                    OuiDb::from_csv("")
                }
            };

            app.manage(AppState {
                store: Mutex::new(store),
                oui,
                session,
                public_ip_cache: Mutex::new(Default::default()),
                scan_in_progress: AtomicBool::new(false),
                speed_in_progress: AtomicBool::new(false),
                outside_choice: Mutex::new(None),
                outside_look: Mutex::new(None),
                home_grace: Mutex::new(Default::default()),
                upstream_probe: Mutex::new(None),
                home_networks: Mutex::new(None),
                downstream_secondary: Mutex::new(None),
                declined_second: Mutex::new(Vec::new()),
                second_ip_lookups: Mutex::new(Default::default()),
                lock: Mutex::new(lock),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::scan_network,
            commands::network_place,
            commands::answer_network,
            commands::answer_second_network,
            commands::rename_device,
            commands::set_device_known,
            commands::set_device_type,
            commands::ping_device,
            commands::wake_device,
            commands::run_speed_test_cmd,
            commands::last_speed_test,
            commands::lock_state,
            commands::unlock,
            commands::set_lock_enabled,
            commands::home_networks,
            commands::forget_home_router
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
