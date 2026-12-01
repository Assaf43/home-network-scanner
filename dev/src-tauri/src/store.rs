use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use crate::changes::{format_subnets, parse_subnets, session_changes, Subnet};
use crate::error::StoreError;
use crate::model::{Changes, Device, LeftDevice, MacAddr, OfflineDevice, SpeedResult};
use crate::oui::is_randomized;
use crate::ping::in_subnet;

/// A device observed during one scan, before it is merged with what the store remembers.
pub struct SeenDevice {
    pub mac: String,
    pub ip: String,
    pub vendor: Option<String>,
    pub randomized_mac: bool,
    pub is_gateway: bool,
    pub is_this_pc: bool,
    /// The id of the network the device was seen on (0 = primary).
    pub network: u8,
    /// The main router's address on the upstream network, when it was seen there too.
    pub upstream_ip: Option<String>,
    /// True for the upstream network's router.
    pub is_upstream_router: bool,
}

pub struct ScanRecord {
    pub devices: Vec<Device>,
    pub changes: Changes,
    pub public_ip_changed: bool,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS devices (
    mac        TEXT PRIMARY KEY,
    name       TEXT,
    vendor     TEXT,
    known      INTEGER NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    device_type TEXT
);
CREATE TABLE IF NOT EXISTS scans (
    id         INTEGER PRIMARY KEY,
    taken_at   INTEGER NOT NULL,
    public_ip  TEXT,
    session_id INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS scan_devices (
    scan_id INTEGER NOT NULL,
    mac     TEXT NOT NULL,
    ip      TEXT NOT NULL,
    PRIMARY KEY (scan_id, mac)
);
CREATE TABLE IF NOT EXISTS speed_tests (
    taken_at  INTEGER NOT NULL,
    down_mbps REAL NOT NULL,
    up_mbps   REAL NOT NULL,
    ping_ms   REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS home_routers (
    gateway_mac TEXT PRIMARY KEY,
    added_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forgotten_routers (
    gateway_mac  TEXT PRIMARY KEY,
    forgotten_at INTEGER NOT NULL
);
";

/// The device types the user may pick, in the order the UI shows them.
pub const DEVICE_TYPES: [&str; 12] = [
    "desktop", "laptop", "phone", "tablet", "tv", "speaker", "printer", "console", "iot", "router", "extender", "other",
];

/// The settings key of the app lock (`"1"` = on; an absent row or any other value = off).
pub const LOCK_ENABLED_KEY: &str = "lock_enabled";

/// How many sessions of history are kept.
const MAX_SESSIONS: i64 = 30;

/// How far back a device that is not connected now is still listed (30 days).
pub const OFFLINE_WINDOW_SECS: i64 = 2_592_000;

/// Adds `column` (declared as `definition`) to `table` unless it already exists.
/// Returns true when the column was added by this call.
fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<bool, StoreError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |r| r.get::<_, String>(1))?;
    let mut found = false;
    for name in names {
        if name? == column {
            found = true;
        }
    }
    if !found {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"))?;
    }
    Ok(!found)
}

/// One home network scanned by the current scan: its id (`NetworkInfo::id`), this PC's address
/// and prefix on it, and its gateway (the main router on the primary network, the upstream
/// router on the upstream one).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeSubnet {
    pub id: u8,
    pub local_ip: Ipv4Addr,
    pub prefix_len: u8,
    pub gateway_ip: Option<String>,
}

/// The id of the first of `subnets` that contains `ip`.
pub fn network_of(ip: Ipv4Addr, subnets: &[HomeSubnet]) -> Option<u8> {
    subnets.iter().find(|n| in_subnet(ip, n.local_ip, n.prefix_len)).map(|n| n.id)
}

/// Which remembered devices are listed as offline. `candidates` are all stored devices;
/// a device is kept when it is not in the current scan, was seen within `OFFLINE_WINDOW_SECS`,
/// is not any adapter of this PC (`this_pc_macs`, uppercase) or the gateway of a scanned network
/// (the main router, the upstream router), its last IP is known and inside one of the currently
/// scanned home networks (`subnets`; its `network` is that network's id), and (if its MAC is
/// randomized) it has a non-empty user-given name. Order: newest `last_seen` first, then MAC.
pub fn select_offline(
    candidates: Vec<OfflineDevice>,
    current_macs: &HashSet<String>,
    now: i64,
    this_pc_macs: &[String],
    subnets: &[HomeSubnet],
) -> Vec<OfflineDevice> {
    let oldest = now.saturating_sub(OFFLINE_WINDOW_SECS);
    let is_gateway = |ip: &str| subnets.iter().any(|n| n.gateway_ip.as_deref() == Some(ip));
    let mut out: Vec<OfflineDevice> = candidates
        .into_iter()
        .filter(|d| !current_macs.contains(&d.mac))
        .filter(|d| d.last_seen >= oldest)
        .filter(|d| !this_pc_macs.contains(&d.mac))
        .filter_map(|mut d| {
            let ip = d.last_ip.as_deref()?.parse::<Ipv4Addr>().ok()?;
            d.network = network_of(ip, subnets)?;
            Some(d)
        })
        .filter(|d| !d.last_ip.as_deref().is_some_and(is_gateway))
        .filter(|d| {
            !d.randomized_mac || d.name.as_deref().is_some_and(|n| !n.trim().is_empty())
        })
        .collect();
    out.sort_by(|a, b| b.last_seen.cmp(&a.last_seen).then_with(|| a.mac.cmp(&b.mac)));
    out
}

pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Store, StoreError> {
        Store::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Store, StoreError> {
        Store::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Store, StoreError> {
        conn.execute_batch(SCHEMA)?;
        // Databases created before sessions existed have no session_id column.
        add_column_if_missing(&conn, "scans", "session_id", "INTEGER NOT NULL DEFAULT 0")?;
        // Databases created before device types existed have no device_type column.
        add_column_if_missing(&conn, "devices", "device_type", "TEXT")?;
        // Databases created before offline devices existed have no last_ip column. Fill it once
        // from the newest retained scan that contains each device.
        if add_column_if_missing(&conn, "devices", "last_ip", "TEXT")? {
            conn.execute_batch(
                "UPDATE devices SET last_ip = (
                     SELECT sd.ip FROM scan_devices sd JOIN scans s ON s.id = sd.scan_id
                     WHERE sd.mac = devices.mac
                     ORDER BY s.taken_at DESC, s.id DESC LIMIT 1)",
            )?;
        }
        // Databases created before "changes per network" have no subnets column; their scans
        // keep NULL there (`changes::session_changes` treats them by the addresses they recorded).
        add_column_if_missing(&conn, "scans", "subnets", "TEXT")?;
        // R-F6: a router is never both home and forgotten; forgotten wins. An older build that does
        // not know `forgotten_routers` may have re-added one; on a healthy database this deletes
        // nothing.
        conn.execute_batch(
            "DELETE FROM home_routers
             WHERE upper(gateway_mac) IN (SELECT upper(gateway_mac) FROM forgotten_routers)",
        )?;
        Ok(Store { conn })
    }

    /// Called once at app start. Returns the new session id: the highest one stored plus one
    /// (1 on an empty database; rows from before sessions existed count as session 0).
    pub fn begin_session(&self) -> Result<i64, StoreError> {
        Ok(self.conn.query_row(
            "SELECT COALESCE(MAX(session_id), 0) + 1 FROM scans",
            [],
            |r| r.get(0),
        )?)
    }

    /// Records one scan atomically and returns the devices present in it plus what changed
    /// since the baseline: the newest scan of an earlier session. `covered` are the subnets this
    /// scan swept (stored with it); a device counts as joined or left only on a network both
    /// scans covered (`changes::session_changes`). Retention runs in the same transaction: only
    /// the newest scan of each session is kept, and at most 30 sessions.
    pub fn record_scan(
        &self,
        now: i64,
        session: i64,
        public_ip: Option<&str>,
        seen: &[SeenDevice],
        covered: &[Subnet],
    ) -> Result<ScanRecord, StoreError> {
        let tx = self.conn.unchecked_transaction()?;

        let any_scan: bool = tx.query_row("SELECT EXISTS (SELECT 1 FROM scans)", [], |r| r.get(0))?;
        let first_scan = !any_scan;
        let previous: Option<(i64, i64, Option<String>)> = tx
            .query_row(
                "SELECT id, taken_at, subnets FROM scans WHERE session_id < ?1 ORDER BY id DESC LIMIT 1",
                params![session],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let last_public_ip: Option<String> = tx
            .query_row(
                "SELECT public_ip FROM scans WHERE session_id < ?1 AND public_ip IS NOT NULL
                 ORDER BY id DESC LIMIT 1",
                params![session],
                |r| r.get(0),
            )
            .optional()?;
        let public_ip_changed = match (public_ip, last_public_ip.as_deref()) {
            (Some(now_ip), Some(before)) => now_ip != before,
            _ => false,
        };

        let mut prev_rows: Vec<(String, String)> = Vec::new();
        if let Some((prev_id, _, _)) = previous {
            let mut stmt = tx.prepare("SELECT mac, ip FROM scan_devices WHERE scan_id = ?1")?;
            let rows = stmt.query_map(params![prev_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                prev_rows.push(row?);
            }
        }

        // Keep the first occurrence of each MAC; later duplicates are ignored.
        let mut unique: Vec<&SeenDevice> = Vec::new();
        let mut taken: HashSet<&str> = HashSet::new();
        for d in seen {
            if taken.insert(d.mac.as_str()) {
                unique.push(d);
            }
        }

        tx.execute(
            "INSERT INTO scans (taken_at, public_ip, session_id, subnets) VALUES (?1, ?2, ?3, ?4)",
            params![now, public_ip, session, format_subnets(covered)],
        )?;
        let scan_id = tx.last_insert_rowid();

        for d in &unique {
            tx.execute(
                "INSERT INTO scan_devices (scan_id, mac, ip) VALUES (?1, ?2, ?3)",
                params![scan_id, d.mac, d.ip],
            )?;
            tx.execute(
                "INSERT INTO devices (mac, name, vendor, known, first_seen, last_seen, last_ip)
                 VALUES (?1, NULL, ?2, ?3, ?4, ?4, ?5)
                 ON CONFLICT(mac) DO UPDATE SET
                     last_seen = excluded.last_seen,
                     last_ip = excluded.last_ip,
                     vendor = COALESCE(excluded.vendor, devices.vendor)",
                params![d.mac, d.vendor, first_scan, now, d.ip],
            )?;
        }

        let mut devices = Vec::with_capacity(unique.len());
        for d in &unique {
            let (name, vendor, known, first_seen, last_seen, device_type) = tx.query_row(
                "SELECT name, vendor, known, first_seen, last_seen, device_type FROM devices WHERE mac = ?1",
                params![d.mac],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, bool>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, Option<String>>(5)?,
                    ))
                },
            )?;
            devices.push(Device {
                mac: d.mac.clone(),
                ip: d.ip.clone(),
                vendor,
                name,
                known,
                randomized_mac: d.randomized_mac,
                is_gateway: d.is_gateway,
                is_this_pc: d.is_this_pc,
                device_type,
                first_seen,
                last_seen,
                network: d.network,
                upstream_ip: d.upstream_ip.clone(),
                is_upstream_router: d.is_upstream_router,
            });
        }
        devices.sort_by(|a, b| compare_ips(&a.ip, &b.ip));

        let (joined, left) = match &previous {
            None => (Vec::new(), Vec::new()),
            Some((_, _, prev_subnets)) => {
                let prev_subnets = prev_subnets.as_deref().map(parse_subnets);
                let curr: Vec<(String, String)> = unique.iter().map(|d| (d.mac.clone(), d.ip.clone())).collect();
                session_changes(&prev_rows, prev_subnets.as_deref(), &curr, covered)
            }
        };

        let mut left_devices = Vec::with_capacity(left.len());
        for mac in &left {
            let (name, vendor, last_seen) = tx.query_row(
                "SELECT name, vendor, last_seen FROM devices WHERE mac = ?1",
                params![mac],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            )?;
            left_devices.push(LeftDevice {
                mac: mac.clone(),
                name,
                vendor,
                last_seen,
            });
        }

        // Retention: one scan per session, at most MAX_SESSIONS sessions, no orphaned scan_devices.
        tx.execute(
            "DELETE FROM scans WHERE session_id = ?1 AND id < ?2",
            params![session, scan_id],
        )?;
        tx.execute(
            "DELETE FROM scans WHERE session_id NOT IN
                 (SELECT DISTINCT session_id FROM scans ORDER BY session_id DESC LIMIT ?1)",
            params![MAX_SESSIONS],
        )?;
        tx.execute(
            "DELETE FROM scan_devices WHERE scan_id NOT IN (SELECT id FROM scans)",
            [],
        )?;

        tx.commit()?;
        Ok(ScanRecord {
            devices,
            changes: Changes {
                joined,
                left,
                left_devices,
                previous_taken_at: previous.map(|(_, taken_at, _)| taken_at),
            },
            public_ip_changed,
        })
    }

    pub fn rename_device(&self, mac: &str, name: &str) -> Result<(), StoreError> {
        let n = self
            .conn
            .execute("UPDATE devices SET name = ?1 WHERE mac = ?2", params![name, mac])?;
        if n == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    pub fn set_known(&self, mac: &str, known: bool) -> Result<(), StoreError> {
        let n = self
            .conn
            .execute("UPDATE devices SET known = ?1 WHERE mac = ?2", params![known, mac])?;
        if n == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Sets or clears (`None`) the user-chosen device type. The caller validates the value.
    pub fn set_device_type(&self, mac: &str, device_type: Option<&str>) -> Result<(), StoreError> {
        let n = self.conn.execute(
            "UPDATE devices SET device_type = ?1 WHERE mac = ?2",
            params![device_type, mac],
        )?;
        if n == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// True when the device has ever been recorded.
    pub fn device_exists(&self, mac: &str) -> Result<bool, StoreError> {
        Ok(self
            .conn
            .query_row("SELECT EXISTS (SELECT 1 FROM devices WHERE mac = ?1)", params![mac], |r| r.get(0))?)
    }

    /// The IP the device had in the newest stored scan that contains it, if any.
    pub fn device_ip_in_last_scan(&self, mac: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT ip FROM scan_devices WHERE mac = ?1 ORDER BY scan_id DESC LIMIT 1",
                params![mac],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The IP the device had when it was last seen, if known.
    pub fn device_last_ip(&self, mac: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .query_row("SELECT last_ip FROM devices WHERE mac = ?1", params![mac], |r| r.get(0))
            .optional()?
            .flatten())
    }

    /// Remembered devices that are not in `current_macs` (the current scan) and pass
    /// `select_offline`. The PC's MACs and the scanned home networks come from the adapters.
    pub fn offline_devices(
        &self,
        now: i64,
        current_macs: &HashSet<String>,
        this_pc_macs: &[String],
        subnets: &[HomeSubnet],
    ) -> Result<Vec<OfflineDevice>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT mac, last_ip, vendor, name, known, device_type, first_seen, last_seen FROM devices",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(OfflineDevice {
                mac: r.get(0)?,
                last_ip: r.get(1)?,
                vendor: r.get(2)?,
                name: r.get(3)?,
                known: r.get(4)?,
                randomized_mac: false,
                device_type: r.get(5)?,
                first_seen: r.get(6)?,
                last_seen: r.get(7)?,
                network: 0,
            })
        })?;
        let mut candidates = Vec::new();
        for row in rows {
            let mut d = row?;
            // A stored MAC that does not parse is treated as not randomized.
            d.randomized_mac = d.mac.parse::<MacAddr>().map(|m| is_randomized(&m)).unwrap_or(false);
            if d.randomized_mac {
                d.vendor = None;
            }
            candidates.push(d);
        }
        Ok(select_offline(candidates, current_macs, now, this_pc_macs, subnets))
    }

    /// `record_scan` of a scan that covered 192.168.50.0/24 alone (the subnet of the older tests).
    #[cfg(test)]
    pub(crate) fn record_lan(
        &self,
        now: i64,
        session: i64,
        public_ip: Option<&str>,
        seen: &[SeenDevice],
    ) -> Result<ScanRecord, StoreError> {
        self.record_scan(now, session, public_ip, seen, &[Subnet::of(Ipv4Addr::new(192, 168, 50, 0), 24)])
    }

    /// The public IP of the newest stored scan that has one (only home scans are stored), or
    /// `None` when no scan has one.
    pub fn home_public_ip(&self) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT public_ip FROM scans WHERE public_ip IS NOT NULL ORDER BY taken_at DESC, id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The gateway MACs of the networks the owner called home, oldest first.
    pub fn home_routers(&self) -> Result<Vec<String>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT gateway_mac FROM home_routers ORDER BY added_at, gateway_mac")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// The owner's yes ("At home", or "Yes" to the second-network question): remembers
    /// `gateway_mac` (uppercase) as a home router and removes it from the forgotten routers
    /// (compared ignoring case), in one transaction. Adding it again changes nothing.
    pub fn add_home_router_by_owner(&self, gateway_mac: &str, now: i64) -> Result<(), StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO home_routers (gateway_mac, added_at) VALUES (?1, ?2)",
            params![gateway_mac, now],
        )?;
        tx.execute("DELETE FROM forgotten_routers WHERE upper(gateway_mac) = upper(?1)", params![gateway_mac])?;
        tx.commit()?;
        Ok(())
    }

    /// The automatic way (a second network linked by proof): remembers `gateway_mac` (uppercase)
    /// as a home router unless the owner forgot it (compared ignoring case). Returns false when it
    /// was refused for that reason (nothing is written); true when it is a home router now (added,
    /// or already one).
    pub fn add_home_router_by_proof(&self, gateway_mac: &str, now: i64) -> Result<bool, StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        let forgotten: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM forgotten_routers WHERE upper(gateway_mac) = upper(?1))",
            params![gateway_mac],
            |r| r.get(0),
        )?;
        if forgotten {
            return Ok(false);
        }
        tx.execute(
            "INSERT OR IGNORE INTO home_routers (gateway_mac, added_at) VALUES (?1, ?2)",
            params![gateway_mac, now],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// The routers the owner forgot (uppercase), oldest first. Such a router comes back as a home
    /// router only by his own yes (`add_home_router_by_owner`).
    pub fn forgotten_routers(&self) -> Result<Vec<String>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT gateway_mac FROM forgotten_routers ORDER BY forgotten_at, gateway_mac")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Every home router row: its gateway MAC and when it was added, oldest first.
    pub fn home_router_rows(&self) -> Result<Vec<(String, i64)>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT gateway_mac, added_at FROM home_routers ORDER BY added_at, gateway_mac")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Deletes the home router `gateway_mac` (compared ignoring case) and records it, uppercase,
    /// as forgotten at `now`, in one transaction; nothing else changes. Returns whether a home row
    /// was deleted; a router that is not stored is no error and records nothing.
    pub fn forget_home_router(&self, gateway_mac: &str, now: i64) -> Result<bool, StoreError> {
        let tx = self.conn.unchecked_transaction()?;
        let n = tx.execute("DELETE FROM home_routers WHERE upper(gateway_mac) = upper(?1)", params![gateway_mac])?;
        if n > 0 {
            tx.execute(
                "INSERT OR REPLACE INTO forgotten_routers (gateway_mac, forgotten_at) VALUES (?1, ?2)",
                params![gateway_mac.to_uppercase(), now],
            )?;
        }
        tx.commit()?;
        Ok(n > 0)
    }

    /// The value stored under `key`, `None` when there is no row.
    pub fn setting(&self, key: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .conn
            .query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| r.get(0))
            .optional()?)
    }

    /// Stores `value` under `key`, replacing any earlier value.
    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Whether the app lock is on: only the stored value `"1"`; an absent row means off.
    pub fn lock_enabled(&self) -> Result<bool, StoreError> {
        Ok(self.setting(LOCK_ENABLED_KEY)?.as_deref() == Some("1"))
    }

    /// Switches the app lock setting (`"1"` on, `"0"` off).
    pub fn set_lock_enabled(&self, enabled: bool) -> Result<(), StoreError> {
        self.set_setting(LOCK_ENABLED_KEY, if enabled { "1" } else { "0" })
    }

    /// True when the store remembers at least one device.
    pub fn has_devices(&self) -> Result<bool, StoreError> {
        Ok(self.conn.query_row("SELECT EXISTS (SELECT 1 FROM devices)", [], |r| r.get(0))?)
    }

    /// The MACs of the remembered devices seen within `OFFLINE_WINDOW_SECS` of `now`, sorted.
    /// The boundary is the offline list's: a device last seen exactly 30 days ago is included.
    pub fn recent_device_macs(&self, now: i64) -> Result<Vec<String>, StoreError> {
        let oldest = now.saturating_sub(OFFLINE_WINDOW_SECS);
        let mut stmt = self.conn.prepare("SELECT mac FROM devices WHERE last_seen >= ?1 ORDER BY mac")?;
        let rows = stmt.query_map(params![oldest], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Every table of the database (from `sqlite_master`, so a table added later is included).
    #[cfg(test)]
    pub(crate) fn table_names(&self) -> Vec<String> {
        table_names_conn(&self.conn)
    }

    /// The number of rows in every table, for tests that prove a path writes nothing.
    #[cfg(test)]
    pub(crate) fn row_counts(&self) -> Vec<(String, i64)> {
        self.table_names()
            .into_iter()
            .map(|t| {
                let n: i64 = self
                    .conn
                    .query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                    .unwrap();
                (t, n)
            })
            .collect()
    }

    /// Every row of every table as text, for tests that prove a path changes nothing
    /// (row counts alone would miss an UPDATE).
    #[cfg(test)]
    pub(crate) fn dump(&self) -> Vec<String> {
        dump_conn(&self.conn)
    }

    pub fn save_speed(&self, r: &SpeedResult) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO speed_tests (taken_at, down_mbps, up_mbps, ping_ms) VALUES (?1, ?2, ?3, ?4)",
            params![r.taken_at, r.down_mbps, r.up_mbps, r.ping_ms],
        )?;
        Ok(())
    }

    pub fn last_speed(&self) -> Result<Option<SpeedResult>, StoreError> {
        Ok(self
            .conn
            .query_row(
                "SELECT taken_at, down_mbps, up_mbps, ping_ms FROM speed_tests
                 ORDER BY taken_at DESC LIMIT 1",
                [],
                |r| {
                    Ok(SpeedResult {
                        taken_at: r.get(0)?,
                        down_mbps: r.get(1)?,
                        up_mbps: r.get(2)?,
                        ping_ms: r.get(3)?,
                    })
                },
            )
            .optional()?)
    }
}

/// Every table of the database behind `conn` (from `sqlite_master`), sorted by name.
#[cfg(test)]
pub(crate) fn table_names_conn(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap();
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
    rows.map(|r| r.unwrap()).collect()
}

/// Every row of every table behind `conn` as text (`Store::dump`; also usable on a database
/// before `Store::open` migrates it).
#[cfg(test)]
pub(crate) fn dump_conn(conn: &Connection) -> Vec<String> {
    let mut out = Vec::new();
    for t in table_names_conn(conn) {
        let mut stmt = conn.prepare(&format!("SELECT * FROM {t} ORDER BY rowid")).unwrap();
        let cols = stmt.column_count();
        let rows = stmt
            .query_map([], |r| {
                let vals: Vec<String> = (0..cols)
                    .map(|i| format!("{:?}", r.get::<_, rusqlite::types::Value>(i).unwrap()))
                    .collect();
                Ok(format!("{t}: {}", vals.join(", ")))
            })
            .unwrap();
        for row in rows {
            out.push(row.unwrap());
        }
    }
    out
}

/// Orders IPv4 strings numerically; strings that do not parse go after the parsed ones.
pub(crate) fn compare_ips(a: &str, b: &str) -> std::cmp::Ordering {
    match (a.parse::<Ipv4Addr>(), b.parse::<Ipv4Addr>()) {
        (Ok(x), Ok(y)) => x.cmp(&y),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(mac: &str, ip: &str) -> SeenDevice {
        SeenDevice {
            mac: mac.into(),
            ip: ip.into(),
            vendor: None,
            randomized_mac: false,
            is_gateway: false,
            is_this_pc: false,
            network: 0,
            upstream_ip: None,
            is_upstream_router: false,
        }
    }

    #[test]
    fn first_scan_is_a_baseline_everything_known_nothing_joined() {
        let s = Store::open_in_memory().unwrap();
        let r = s.record_lan(100, 1, Some("203.0.113.8"), &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert!(r.devices[0].known);
        assert!(r.changes.joined.is_empty());
        assert_eq!(r.changes.previous_taken_at, None);
        assert!(!r.public_ip_changed);
        assert!(r.changes.left_devices.is_empty());
    }

    #[test]
    fn device_first_seen_on_a_later_scan_is_unknown_and_joined() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13"), seen("BB:BB:BB:00:00:02", "192.168.50.47")]).unwrap();
        let new = r.devices.iter().find(|d| d.mac == "BB:BB:BB:00:00:02").unwrap();
        assert!(!new.known);
        assert_eq!(new.first_seen, 200);
        assert_eq!(r.changes.joined, vec!["BB:BB:BB:00:00:02".to_string()]);
        assert_eq!(r.changes.previous_taken_at, Some(100));
    }

    #[test]
    fn device_missing_from_scan_is_reported_left_but_kept_in_devices_table() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13"), seen("BB:BB:BB:00:00:02", "192.168.50.23")]).unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(r.changes.left, vec!["BB:BB:BB:00:00:02".to_string()]);
        assert_eq!(r.devices.len(), 1);
    }

    #[test]
    fn name_and_known_survive_later_scans() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        s.rename_device("AA:AA:AA:00:00:01", "טלוויזיה סלון").unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.9")]).unwrap();
        assert_eq!(r.devices[0].name.as_deref(), Some("טלוויזיה סלון"));
        assert_eq!(r.devices[0].ip, "192.168.50.9");
    }

    #[test]
    fn public_ip_change_is_detected_only_between_two_known_values() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, Some("203.0.113.8"), &[]).unwrap();
        assert!(!s.record_lan(200, 2, None, &[]).unwrap().public_ip_changed); // service down
        assert!(s.record_lan(300, 3, Some("203.0.113.9"), &[]).unwrap().public_ip_changed); // vs last known value
    }

    #[test]
    fn same_public_ip_is_not_a_change() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, Some("203.0.113.4"), &[]).unwrap();
        assert!(!s.record_lan(200, 2, Some("203.0.113.4"), &[]).unwrap().public_ip_changed);
    }

    #[test]
    fn rename_unknown_mac_is_not_found() {
        let s = Store::open_in_memory().unwrap();
        assert!(matches!(s.rename_device("00:00:00:00:00:00", "x"), Err(StoreError::NotFound)));
    }

    #[test]
    fn set_known_unknown_mac_is_not_found() {
        let s = Store::open_in_memory().unwrap();
        assert!(matches!(s.set_known("00:00:00:00:00:00", true), Err(StoreError::NotFound)));
    }

    #[test]
    fn set_known_false_survives_later_scans() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        s.set_known("AA:AA:AA:00:00:01", false).unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert!(!r.devices[0].known);
    }

    #[test]
    fn left_devices_carry_name_vendor_and_last_seen() {
        let s = Store::open_in_memory().unwrap();
        let mut d = seen("BB:BB:BB:00:00:02", "192.168.50.23");
        d.vendor = Some("Acme".into());
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13"), d]).unwrap();
        s.rename_device("BB:BB:BB:00:00:02", "Printer").unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(
            r.changes.left_devices,
            vec![LeftDevice {
                mac: "BB:BB:BB:00:00:02".into(),
                name: Some("Printer".into()),
                vendor: Some("Acme".into()),
                last_seen: 100,
            }]
        );
        let r = s.record_lan(300, 3, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert!(r.changes.left.is_empty() && r.changes.left_devices.is_empty());
    }

    #[test]
    fn devices_are_sorted_by_ip_numerically() {
        let s = Store::open_in_memory().unwrap();
        let r = s.record_lan(100, 1, None, &[
            seen("AA:AA:AA:00:00:01", "192.168.50.31"),
            seen("AA:AA:AA:00:00:02", "192.168.50.9"),
            seen("AA:AA:AA:00:00:03", "192.168.50.100"),
        ]).unwrap();
        let ips: Vec<&str> = r.devices.iter().map(|d| d.ip.as_str()).collect();
        assert_eq!(ips, vec!["192.168.50.9", "192.168.50.31", "192.168.50.100"]);
    }

    #[test]
    fn duplicate_mac_in_one_scan_keeps_the_first() {
        let s = Store::open_in_memory().unwrap();
        let r = s.record_lan(100, 1, None, &[
            seen("AA:AA:AA:00:00:01", "192.168.50.13"),
            seen("AA:AA:AA:00:00:01", "192.168.50.23"),
        ]).unwrap();
        assert_eq!(r.devices.len(), 1);
        assert_eq!(r.devices[0].ip, "192.168.50.13");
    }

    #[test]
    fn vendor_is_updated_but_never_erased() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        let mut d = seen("AA:AA:AA:00:00:01", "192.168.50.13");
        d.vendor = Some("Acme".into());
        let r = s.record_lan(200, 2, None, &[d]).unwrap();
        assert_eq!(r.devices[0].vendor.as_deref(), Some("Acme"));
        let r = s.record_lan(300, 3, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(r.devices[0].vendor.as_deref(), Some("Acme"));
        assert_eq!(r.devices[0].first_seen, 100);
        assert_eq!(r.devices[0].last_seen, 300);
    }

    #[test]
    fn speed_results_round_trip_latest_wins() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.last_speed().unwrap(), None);
        let a = SpeedResult { taken_at: 10, down_mbps: 1.5, up_mbps: 0.5, ping_ms: 20.0 };
        let b = SpeedResult { taken_at: 20, down_mbps: 90.25, up_mbps: 40.0, ping_ms: 8.5 };
        s.save_speed(&b).unwrap();
        s.save_speed(&a).unwrap();
        assert_eq!(s.last_speed().unwrap(), Some(b));
    }

    #[test]
    fn file_backed_store_keeps_names_across_reopen() {
        let path = std::env::temp_dir().join(format!("network_orbit_store_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let s = Store::open(&path).unwrap();
            s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
            s.rename_device("AA:AA:AA:00:00:01", "Kitchen").unwrap();
        }
        let s = Store::open(&path).unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        let name = r.devices[0].name.clone();
        drop(s);
        let _ = std::fs::remove_file(&path);
        assert_eq!(name.as_deref(), Some("Kitchen"));
    }

    const A: &str = "AA:AA:AA:00:00:0A";
    const B: &str = "BB:BB:BB:00:00:0B";
    const C: &str = "CC:CC:CC:00:00:0C";

    fn count(s: &Store, sql: &str) -> i64 {
        s.conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn first_session_second_scan_has_no_baseline_but_new_device_is_unknown() {
        let s = Store::open_in_memory().unwrap();
        let r1 = s.record_lan(100, 1, None, &[seen(A, "192.168.50.13")]).unwrap();
        assert!(r1.devices[0].known);
        let r2 = s.record_lan(160, 1, None, &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")]).unwrap();
        assert!(r2.changes.joined.is_empty() && r2.changes.left.is_empty());
        assert_eq!(r2.changes.previous_taken_at, None);
        let b = r2.devices.iter().find(|d| d.mac == B).unwrap();
        assert!(!b.known);
    }

    #[test]
    fn scans_in_a_session_compare_with_the_previous_sessions_baseline() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen(A, "192.168.50.13")]).unwrap();
        let r1 = s.record_lan(200, 2, None, &[seen(A, "192.168.50.13")]).unwrap();
        assert!(r1.changes.joined.is_empty());
        assert_eq!(r1.changes.previous_taken_at, Some(100));
        let r2 = s.record_lan(260, 2, None, &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")]).unwrap();
        assert_eq!(r2.changes.joined, vec![B.to_string()]);
        assert_eq!(r2.changes.previous_taken_at, Some(100));
        let r3 = s.record_lan(320, 2, None, &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")]).unwrap();
        assert_eq!(r3.changes.joined, vec![B.to_string()]);
        assert_eq!(r3.changes.previous_taken_at, Some(100));
    }

    #[test]
    fn new_session_reports_joined_and_left_against_last_session() {
        let s = Store::open_in_memory().unwrap();
        let mut a = seen(A, "192.168.50.13");
        a.vendor = Some("Acme".into());
        s.record_lan(100, 1, None, &[a, seen(B, "192.168.50.23")]).unwrap();
        s.rename_device(A, "Printer").unwrap();
        let r = s.record_lan(200, 2, None, &[seen(B, "192.168.50.23"), seen(C, "192.168.50.4")]).unwrap();
        assert_eq!(r.changes.joined, vec![C.to_string()]);
        assert_eq!(r.changes.left, vec![A.to_string()]);
        assert_eq!(
            r.changes.left_devices,
            vec![LeftDevice { mac: A.into(), name: Some("Printer".into()), vendor: Some("Acme".into()), last_seen: 100 }]
        );
    }

    #[test]
    fn public_ip_changed_is_measured_against_the_previous_session() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, Some("203.0.113.4"), &[]).unwrap();
        assert!(!s.record_lan(200, 2, Some("203.0.113.4"), &[]).unwrap().public_ip_changed);
        assert!(s.record_lan(260, 2, Some("198.51.100.8"), &[]).unwrap().public_ip_changed);
        assert!(s.record_lan(320, 2, Some("198.51.100.8"), &[]).unwrap().public_ip_changed);
        assert!(!s.record_lan(380, 2, None, &[]).unwrap().public_ip_changed);
    }

    #[test]
    fn retention_keeps_only_the_newest_scan_of_each_session() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen(A, "192.168.50.13")]).unwrap();
        for i in 0..5 {
            s.record_lan(200 + i * 60, 2, None, &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")]).unwrap();
        }
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scans WHERE session_id = 2"), 1);
        assert_eq!(count(&s, "SELECT taken_at FROM scans WHERE session_id = 2"), 440);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scans WHERE session_id = 1"), 1);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scan_devices WHERE scan_id NOT IN (SELECT id FROM scans)"), 0);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scan_devices"), 3);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM devices"), 2);
    }

    #[test]
    fn retention_keeps_at_most_30_sessions_and_never_prunes_devices() {
        let s = Store::open_in_memory().unwrap();
        for session in 1..=35 {
            let mac = format!("AA:AA:AA:00:01:{session:02X}");
            s.record_lan(session * 100, session, None, &[seen(&mac, "192.168.50.13")]).unwrap();
        }
        assert_eq!(count(&s, "SELECT COUNT(DISTINCT session_id) FROM scans"), 30);
        assert_eq!(count(&s, "SELECT MIN(session_id) FROM scans"), 6);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scan_devices WHERE scan_id NOT IN (SELECT id FROM scans)"), 0);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scan_devices"), 30);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM devices"), 35);
    }

    #[test]
    fn begin_session_counts_up_from_one() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.begin_session().unwrap(), 1);
        s.record_lan(100, 1, None, &[]).unwrap();
        assert_eq!(s.begin_session().unwrap(), 2);
    }

    #[test]
    fn old_schema_database_is_migrated_in_place() {
        let path = std::env::temp_dir().join(format!("network_orbit_migrate_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'Kitchen', NULL, 1, 10, 20);
                 INSERT INTO scans VALUES (1, 10, '203.0.113.4');
                 INSERT INTO scans VALUES (2, 20, '203.0.113.4');
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');
                 INSERT INTO scan_devices VALUES (2, 'AA:AA:AA:00:00:0A', '192.168.50.13');",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scans WHERE session_id = 0"), 2);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM devices WHERE name = 'Kitchen' AND known = 1"), 1);
        let session = s.begin_session().unwrap();
        assert_eq!(session, 1);
        let r = s.record_lan(100, session, Some("203.0.113.4"), &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")]).unwrap();
        assert_eq!(r.changes.previous_taken_at, Some(20));
        assert_eq!(r.changes.joined, vec![B.to_string()]);
        assert!(!r.public_ip_changed);
        // reopening a migrated database must not try to add the column again
        drop(s);
        assert!(Store::open(&path).is_ok());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn device_type_defaults_to_none_then_sets_and_clears() {
        let s = Store::open_in_memory().unwrap();
        let r = s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(r.devices[0].device_type, None);
        s.set_device_type("AA:AA:AA:00:00:01", Some("tv")).unwrap();
        let r = s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(r.devices[0].device_type.as_deref(), Some("tv"));
        s.set_device_type("AA:AA:AA:00:00:01", None).unwrap();
        let r = s.record_lan(300, 3, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert_eq!(r.devices[0].device_type, None);
    }

    #[test]
    fn set_device_type_unknown_mac_is_not_found() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.set_device_type("AA:AA:AA:00:00:99", Some("tv")), Err(StoreError::NotFound));
        assert_eq!(s.set_device_type("AA:AA:AA:00:00:99", None), Err(StoreError::NotFound));
    }

    #[test]
    fn device_ip_in_last_scan_uses_the_newest_scan_containing_the_device() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.device_ip_in_last_scan("AA:AA:AA:00:00:01").unwrap(), None);
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13"), seen("BB:BB:BB:00:00:02", "192.168.50.23")]).unwrap();
        s.record_lan(200, 2, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.9")]).unwrap();
        assert_eq!(s.device_ip_in_last_scan("AA:AA:AA:00:00:01").unwrap().as_deref(), Some("192.168.50.9"));
        // BB is only in the older scan, which the newest scan of session 2 does not replace
        assert_eq!(s.device_ip_in_last_scan("BB:BB:BB:00:00:02").unwrap().as_deref(), Some("192.168.50.23"));
        assert_eq!(s.device_ip_in_last_scan("CC:CC:CC:00:00:03").unwrap(), None);
    }

    #[test]
    fn device_type_column_is_added_to_an_old_database() {
        let path = std::env::temp_dir().join(format!("network_orbit_devtype_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'Kitchen', NULL, 1, 10, 20);",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        s.set_device_type("AA:AA:AA:00:00:0A", Some("speaker")).unwrap();
        let r = s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:0A", "192.168.50.13")]).unwrap();
        assert_eq!(r.devices[0].device_type.as_deref(), Some("speaker"));
        assert_eq!(r.devices[0].name.as_deref(), Some("Kitchen"));
        drop(s);
        assert!(Store::open(&path).is_ok());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn device_exists_reflects_recorded_devices() {
        let s = Store::open_in_memory().unwrap();
        assert!(!s.device_exists("AA:AA:AA:00:00:01").unwrap());
        s.record_lan(100, 1, None, &[seen("AA:AA:AA:00:00:01", "192.168.50.13")]).unwrap();
        assert!(s.device_exists("AA:AA:AA:00:00:01").unwrap());
        assert!(!s.device_exists("AA:AA:AA:00:00:02").unwrap());
    }

    const PC: &str = "AA:AA:AA:00:00:20";

    fn cand(mac: &str, last_ip: Option<&str>, last_seen: i64) -> OfflineDevice {
        OfflineDevice {
            mac: mac.into(),
            last_ip: last_ip.map(str::to_string),
            vendor: None,
            name: None,
            known: true,
            randomized_mac: false,
            device_type: None,
            first_seen: 1,
            last_seen,
            network: 0,
        }
    }

    fn pcs() -> Vec<String> {
        vec![PC.to_string()]
    }
    const LOCAL: Ipv4Addr = Ipv4Addr::new(192, 168, 50, 20);

    /// The single home network of Part 1: 192.168.50.0/24 behind `gateway`.
    fn home(gateway: Option<&str>) -> Vec<HomeSubnet> {
        vec![HomeSubnet { id: 0, local_ip: LOCAL, prefix_len: 24, gateway_ip: gateway.map(str::to_string) }]
    }

    fn select(c: Vec<OfflineDevice>, current: &[&str], now: i64) -> Vec<String> {
        let current: HashSet<String> = current.iter().map(|m| m.to_string()).collect();
        select_offline(c, &current, now, &pcs(), &home(Some("192.168.50.1")))
            .into_iter()
            .map(|d| d.mac)
            .collect()
    }

    #[test]
    fn offline_window_is_thirty_days() {
        assert_eq!(OFFLINE_WINDOW_SECS, 30 * 24 * 3600);
    }

    #[test]
    fn selection_window_boundary_is_inclusive_at_exactly_thirty_days() {
        let now = 10_000_000;
        let inside = cand(A, Some("192.168.50.50"), now - OFFLINE_WINDOW_SECS);
        let outside = cand(B, Some("192.168.50.50"), now - OFFLINE_WINDOW_SECS - 1);
        assert_eq!(select(vec![inside, outside], &[], now), vec![A.to_string()]);
    }

    #[test]
    fn selection_excludes_this_pc_the_gateway_and_current_devices() {
        let now = 1_000;
        let c = vec![
            cand(PC, Some("192.168.50.20"), 900),
            cand(A, Some("192.168.50.1"), 900),
            cand(B, Some("192.168.50.7"), 900),
            cand(C, Some("192.168.50.8"), 900),
        ];
        assert_eq!(select(c, &[C], now), vec![B.to_string()]);
    }

    #[test]
    fn selection_keeps_a_device_when_the_gateway_is_unknown() {
        let now = 1_000;
        let current = HashSet::new();
        let gw = cand(B, Some("192.168.50.1"), 900);
        let got = select_offline(vec![gw.clone()], &current, now, &pcs(), &home(None));
        assert_eq!(got.len(), 1);
        let got = select_offline(vec![gw], &current, now, &pcs(), &home(Some("192.168.50.1")));
        assert!(got.is_empty());
    }

    #[test]
    fn selection_excludes_every_adapter_of_this_pc_not_only_the_active_one() {
        let now = 1_000;
        let other_adapter = "AA:AA:AA:00:00:21";
        let c = vec![
            cand(PC, Some("192.168.50.20"), 900),
            cand(other_adapter, Some("192.168.50.21"), 900),
            cand(B, Some("192.168.50.7"), 900),
        ];
        let current = HashSet::new();
        let macs = vec![PC.to_string(), other_adapter.to_string()];
        let got = select_offline(c, &current, now, &macs, &home(None));
        assert_eq!(got.iter().map(|d| d.mac.as_str()).collect::<Vec<_>>(), vec![B]);
    }

    #[test]
    fn selection_lists_only_devices_whose_last_ip_is_in_the_current_subnet() {
        let now = 1_000;
        let c = vec![
            cand(A, Some("192.168.50.9"), 900),
            cand(B, Some("192.168.51.9"), 900),
            cand(C, None, 900),
            cand("A0:00:00:00:00:0D", Some("not an ip"), 900),
        ];
        assert_eq!(select(c, &[], now), vec![A.to_string()]);
    }

    #[test]
    fn selection_with_two_home_networks_accepts_both_and_excludes_both_routers() {
        let now = 1_000;
        let subnets = vec![
            HomeSubnet { id: 0, local_ip: LOCAL, prefix_len: 24, gateway_ip: Some("192.168.50.1".into()) },
            HomeSubnet { id: 1, local_ip: Ipv4Addr::new(192, 168, 1, 30), prefix_len: 24, gateway_ip: Some("192.168.1.1".into()) },
        ];
        let wifi = "A8:00:00:00:01:30"; // this PC's second adapter
        let c = vec![
            cand(A, Some("192.168.50.9"), 900),
            cand(B, Some("192.168.1.9"), 900),
            cand(C, Some("10.0.0.9"), 900),                    // in neither network
            cand("A8:00:00:00:00:01", Some("192.168.50.1"), 900), // the main router
            cand("A8:00:00:00:01:01", Some("192.168.1.1"), 900),  // the upstream router
            cand(PC, Some("192.168.50.20"), 900),
            cand(wifi, Some("192.168.1.30"), 900),
        ];
        let pc_macs = vec![PC.to_string(), wifi.to_string()];
        let got = select_offline(c, &HashSet::new(), now, &pc_macs, &subnets);
        let got: Vec<(&str, u8)> = got.iter().map(|d| (d.mac.as_str(), d.network)).collect();
        assert_eq!(got, vec![(A, 0), (B, 1)]);
        assert_eq!(network_of(Ipv4Addr::new(192, 168, 1, 200), &subnets), Some(1));
        assert_eq!(network_of(Ipv4Addr::new(192, 168, 50, 200), &subnets), Some(0));
        assert_eq!(network_of(Ipv4Addr::new(192, 168, 2, 1), &subnets), None);
    }

    #[test]
    fn selection_lists_a_randomized_device_only_when_it_has_a_real_name() {
        let now = 1_000;
        let mut unnamed = cand("DA:00:00:00:00:01", Some("192.168.50.50"), 900);
        unnamed.randomized_mac = true;
        let mut blank = cand("DA:00:00:00:00:02", Some("192.168.50.50"), 900);
        blank.randomized_mac = true;
        blank.name = Some("   ".into());
        let mut named = cand("DA:00:00:00:00:03", Some("192.168.50.50"), 900);
        named.randomized_mac = true;
        named.name = Some("Dana phone".into());
        let plain_unnamed = cand(A, Some("192.168.50.50"), 900);
        let got = select(vec![unnamed, blank, named, plain_unnamed], &[], now);
        assert_eq!(got, vec!["AA:AA:AA:00:00:0A".to_string(), "DA:00:00:00:00:03".to_string()]);
    }

    #[test]
    fn selection_orders_by_last_seen_descending_then_mac() {
        let now = 1_000;
        let c = vec![cand(C, Some("192.168.50.50"), 500), cand(B, Some("192.168.50.50"), 800), cand(A, Some("192.168.50.50"), 800)];
        assert_eq!(select(c, &[], now), vec![A.to_string(), B.to_string(), C.to_string()]);
    }

    #[test]
    fn first_scan_of_a_fresh_database_has_no_offline_devices() {
        let s = Store::open_in_memory().unwrap();
        let r = s.record_lan(100, 1, None, &[seen(PC, "192.168.50.20"), seen(A, "192.168.50.13")]).unwrap();
        let current: HashSet<String> = r.devices.iter().map(|d| d.mac.clone()).collect();
        assert!(s.offline_devices(100, &current, &pcs(), &home(Some("192.168.50.1"))).unwrap().is_empty());
    }

    #[test]
    fn a_device_missing_from_the_scan_is_offline_with_its_last_ip() {
        let s = Store::open_in_memory().unwrap();
        let plain = "A0:00:00:00:00:0A"; // not locally administered
        let mut a = seen(plain, "192.168.50.13");
        a.vendor = Some("Acme".into());
        s.record_lan(100, 1, None, &[seen(PC, "192.168.50.20"), a, seen(B, "192.168.50.23")]).unwrap();
        s.rename_device(plain, "Attic").unwrap();
        s.set_device_type(plain, Some("tv")).unwrap();
        let r = s.record_lan(200, 2, None, &[seen(PC, "192.168.50.20"), seen(B, "192.168.50.23")]).unwrap();
        let current: HashSet<String> = r.devices.iter().map(|d| d.mac.clone()).collect();
        let off = s.offline_devices(200, &current, &pcs(), &home(Some("192.168.50.1"))).unwrap();
        assert_eq!(
            off,
            vec![OfflineDevice {
                mac: plain.into(),
                last_ip: Some("192.168.50.13".into()),
                vendor: Some("Acme".into()),
                name: Some("Attic".into()),
                known: true,
                randomized_mac: false,
                device_type: Some("tv".into()),
                first_seen: 100,
                last_seen: 100,
                network: 0,
            }]
        );
    }

    #[test]
    fn offline_randomized_device_never_carries_a_vendor_and_is_flagged() {
        let s = Store::open_in_memory().unwrap();
        let rnd = "DA:00:00:00:00:09";
        s.record_lan(100, 1, None, &[seen(PC, "192.168.50.20"), seen(rnd, "192.168.50.9")]).unwrap();
        s.rename_device(rnd, "Dana phone").unwrap();
        let off = s.offline_devices(200, &HashSet::new(), &pcs(), &home(None)).unwrap();
        let d = off.iter().find(|d| d.mac == rnd).unwrap();
        assert!(d.randomized_mac);
        assert_eq!(d.vendor, None);
    }

    #[test]
    fn record_scan_updates_last_ip_every_time() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen(A, "192.168.50.13")]).unwrap();
        assert_eq!(s.device_last_ip(A).unwrap().as_deref(), Some("192.168.50.13"));
        s.record_lan(200, 2, None, &[seen(A, "192.168.50.9")]).unwrap();
        assert_eq!(s.device_last_ip(A).unwrap().as_deref(), Some("192.168.50.9"));
        s.record_lan(300, 3, None, &[]).unwrap();
        assert_eq!(s.device_last_ip(A).unwrap().as_deref(), Some("192.168.50.9"));
        assert_eq!(s.device_last_ip(B).unwrap(), None);
    }

    #[test]
    fn last_ip_column_is_added_and_backfilled_from_the_newest_scan() {
        let path = std::env::temp_dir().join(format!("network_orbit_lastip_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, device_type TEXT);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'Kitchen', NULL, 1, 10, 30, NULL);
                 INSERT INTO devices VALUES ('BB:BB:BB:00:00:0B', NULL, NULL, 1, 10, 20, NULL);
                 INSERT INTO devices VALUES ('CC:CC:CC:00:00:0C', NULL, NULL, 1, 10, 5, NULL);
                 INSERT INTO scans VALUES (1, 20, NULL, 1);
                 INSERT INTO scans VALUES (2, 30, NULL, 2);
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');
                 INSERT INTO scan_devices VALUES (2, 'AA:AA:AA:00:00:0A', '192.168.50.9');
                 INSERT INTO scan_devices VALUES (1, 'BB:BB:BB:00:00:0B', '192.168.50.23');",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.device_last_ip(A).unwrap().as_deref(), Some("192.168.50.9"));
        assert_eq!(s.device_last_ip(B).unwrap().as_deref(), Some("192.168.50.23"));
        assert_eq!(s.device_last_ip(C).unwrap(), None); // in no retained scan
        // a later change must survive reopening: the backfill runs only when the column is added
        s.record_lan(100, 3, None, &[seen(A, "192.168.50.77")]).unwrap();
        drop(s);
        let s = Store::open(&path).unwrap();
        assert_eq!(s.device_last_ip(A).unwrap().as_deref(), Some("192.168.50.77"));
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn fresh_database_has_no_home_routers_and_no_devices() {
        let s = Store::open_in_memory().unwrap();
        assert!(s.home_routers().unwrap().is_empty());
        assert!(!s.has_devices().unwrap());
        assert!(s.recent_device_macs(1_000).unwrap().is_empty());
    }

    #[test]
    fn home_routers_are_stored_once_and_listed() {
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("AA:AA:AA:00:00:01", 100).unwrap();
        s.add_home_router_by_owner("BB:BB:BB:00:00:02", 200).unwrap();
        // adding the same router again changes nothing, the first date stays
        s.add_home_router_by_owner("AA:AA:AA:00:00:01", 300).unwrap();
        assert_eq!(s.home_routers().unwrap(), vec!["AA:AA:AA:00:00:01".to_string(), "BB:BB:BB:00:00:02".to_string()]);
        assert_eq!(count(&s, "SELECT added_at FROM home_routers WHERE gateway_mac = 'AA:AA:AA:00:00:01'"), 100);
    }

    #[test]
    fn has_devices_and_recent_device_macs_follow_recorded_devices() {
        let s = Store::open_in_memory().unwrap();
        s.record_lan(100, 1, None, &[seen(B, "192.168.50.23"), seen(A, "192.168.50.13")]).unwrap();
        assert!(s.has_devices().unwrap());
        assert_eq!(s.recent_device_macs(100).unwrap(), vec![A.to_string(), B.to_string()]);
    }

    #[test]
    fn recent_device_macs_keep_the_last_30_days_like_the_offline_list() {
        // universal (not randomized) MACs, so the offline list keeps them without a name
        const NEW: &str = "A8:00:00:00:00:01";
        const EDGE: &str = "A8:00:00:00:00:02";
        const OLD: &str = "A8:00:00:00:00:03";
        let s = Store::open_in_memory().unwrap();
        let now = 100 * OFFLINE_WINDOW_SECS;
        s.record_lan(now - OFFLINE_WINDOW_SECS - 1, 1, None, &[seen(OLD, "192.168.50.4")]).unwrap();
        s.record_lan(now - OFFLINE_WINDOW_SECS, 2, None, &[seen(EDGE, "192.168.50.23")]).unwrap();
        s.record_lan(now - 5, 3, None, &[seen(NEW, "192.168.50.13")]).unwrap();
        // exactly 30 days ago is inside, as for `select_offline`; one second older is not
        assert_eq!(s.recent_device_macs(now).unwrap(), vec![NEW.to_string(), EDGE.to_string()]);
        let offline = s
            .offline_devices(now, &HashSet::new(), &[], &home(None))
            .unwrap();
        let mut offline: Vec<&str> = offline.iter().map(|d| d.mac.as_str()).collect();
        offline.sort();
        assert_eq!(offline, [NEW, EDGE], "the same boundary as the offline list");
        // a clock far in the past never panics and keeps everything seen since
        assert_eq!(s.recent_device_macs(i64::MIN).unwrap().len(), 3);
    }

    #[test]
    fn old_database_gains_an_empty_home_routers_table_and_keeps_its_rows() {
        let path = std::env::temp_dir().join(format!("network_orbit_homerouters_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, device_type TEXT, last_ip TEXT);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'מטבח', NULL, 1, 10, 30, 'tv', '192.168.50.13');
                 INSERT INTO devices VALUES ('BB:BB:BB:00:00:0B', NULL, NULL, 0, 10, 20, NULL, '192.168.50.23');
                 INSERT INTO scans VALUES (1, 30, '203.0.113.8', 4);
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');
                 INSERT INTO speed_tests VALUES (25, 100.0, 20.0, 9.0);",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert!(s.home_routers().unwrap().is_empty());
        assert!(s.has_devices().unwrap());
        assert_eq!(count(&s, "SELECT COUNT(*) FROM devices"), 2);
        assert_eq!(
            count(&s, "SELECT COUNT(*) FROM devices WHERE mac = 'AA:AA:AA:00:00:0A' AND name = 'מטבח' AND known = 1 AND device_type = 'tv' AND last_ip = '192.168.50.13' AND first_seen = 10 AND last_seen = 30"),
            1
        );
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scans WHERE session_id = 4 AND public_ip = '203.0.113.8'"), 1);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scan_devices"), 1);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM speed_tests"), 1);
        s.add_home_router_by_owner("CC:CC:CC:00:00:01", 50).unwrap();
        drop(s);
        // opening twice is harmless and keeps the stored router
        let s = Store::open(&path).unwrap();
        assert_eq!(s.home_routers().unwrap(), vec!["CC:CC:CC:00:00:01".to_string()]);
        assert_eq!(count(&s, "SELECT COUNT(*) FROM devices"), 2);
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    // ---- changes per network (Task 9, item 4) ----

    fn lan() -> Subnet {
        Subnet::of(Ipv4Addr::new(192, 168, 50, 0), 24)
    }
    fn up() -> Subnet {
        Subnet::of(Ipv4Addr::new(192, 168, 1, 0), 24)
    }
    const ISP: &str = "A8:00:00:00:01:01";
    const UP_DEV: &str = "A8:00:00:00:01:09";

    #[test]
    fn a_scan_records_the_subnets_it_covered() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, None, &[seen(A, "192.168.50.13")], &[lan(), up()]).unwrap();
        let text: String = s.conn.query_row("SELECT subnets FROM scans", [], |r| r.get(0)).unwrap();
        assert_eq!(text, "192.168.50.0/24,192.168.1.0/24");
    }

    #[test]
    fn connecting_the_second_adapter_reports_no_joined_device_and_disconnecting_none_left() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, None, &[seen(A, "192.168.50.13")], &[lan()]).unwrap();
        // session 2: the second adapter is connected, its network is scanned too
        let both = [seen(A, "192.168.50.13"), seen(ISP, "192.168.1.1"), seen(UP_DEV, "192.168.1.9")];
        let r = s.record_scan(200, 2, None, &both, &[lan(), up()]).unwrap();
        assert!(r.changes.joined.is_empty(), "{:?}", r.changes.joined);
        assert!(r.changes.left.is_empty());
        assert_eq!(r.changes.previous_taken_at, Some(100));
        // the devices are still new devices (not known), only not "joined since last session"
        assert!(!r.devices.iter().find(|d| d.mac == ISP).unwrap().known);
        // session 3: disconnected again
        let r = s.record_scan(300, 3, None, &[seen(A, "192.168.50.13")], &[lan()]).unwrap();
        assert!(r.changes.left.is_empty(), "{:?}", r.changes.left);
        assert!(r.changes.left_devices.is_empty());
        assert!(r.changes.joined.is_empty());
    }

    #[test]
    fn with_both_networks_in_both_sessions_changes_count_on_each() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, None, &[seen(A, "192.168.50.13"), seen(UP_DEV, "192.168.1.9")], &[lan(), up()]).unwrap();
        let r = s.record_scan(200, 2, None, &[seen(A, "192.168.50.13"), seen(ISP, "192.168.1.1")], &[lan(), up()]).unwrap();
        assert_eq!(r.changes.joined, vec![ISP.to_string()]);
        assert_eq!(r.changes.left, vec![UP_DEV.to_string()]);
        assert_eq!(r.changes.left_devices.len(), 1);
    }

    #[test]
    fn an_old_scan_without_subnets_covers_the_subnets_of_its_addresses() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, None, &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")], &[lan()]).unwrap();
        // as a scan written before the column existed
        s.conn.execute_batch("UPDATE scans SET subnets = NULL").unwrap();
        let now = [seen(A, "192.168.50.13"), seen(C, "192.168.50.4"), seen(UP_DEV, "192.168.1.9")];
        let r = s.record_scan(200, 2, None, &now, &[lan(), up()]).unwrap();
        assert_eq!(r.changes.joined, vec![C.to_string()], "nothing of 192.168.1.0/24, which it never recorded");
        assert_eq!(r.changes.left, vec![B.to_string()]);
    }

    #[test]
    fn the_subnets_column_is_added_to_an_old_database_and_left_empty() {
        let path = std::env::temp_dir().join(format!("network_orbit_subnets_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, device_type TEXT, last_ip TEXT);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', NULL, NULL, 1, 10, 30, NULL, '192.168.50.13');
                 INSERT INTO scans VALUES (1, 30, '203.0.113.8', 4);
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(count(&s, "SELECT COUNT(*) FROM scans WHERE subnets IS NULL"), 1);
        let r = s.record_scan(100, 5, None, &[seen(A, "192.168.50.13"), seen(UP_DEV, "192.168.1.9")], &[lan(), up()]).unwrap();
        assert!(r.changes.joined.is_empty(), "{:?}", r.changes.joined);
        drop(s);
        assert!(Store::open(&path).is_ok(), "opening again does not add the column twice");
        let _ = std::fs::remove_file(&path);
    }

    // ---- the home public IP (Task 9, item 1) ----

    #[test]
    fn the_home_public_ip_is_the_newest_scan_that_has_one() {
        let s = Store::open_in_memory().unwrap();
        assert_eq!(s.home_public_ip().unwrap(), None);
        s.record_lan(100, 1, Some("203.0.113.8"), &[]).unwrap();
        s.record_lan(200, 2, Some("203.0.113.9"), &[]).unwrap();
        s.record_lan(300, 3, None, &[]).unwrap();
        assert_eq!(s.home_public_ip().unwrap().as_deref(), Some("203.0.113.9"));
    }

    // ---- settings, home router rows, forgetting a router (Task 10) ----

    #[test]
    fn the_lock_is_off_on_a_fresh_database_and_settings_round_trip() {
        let s = Store::open_in_memory().unwrap();
        assert!(!s.lock_enabled().unwrap(), "an absent row means off");
        assert_eq!(s.setting("lock_enabled").unwrap(), None, "reading never writes a default");
        s.set_lock_enabled(true).unwrap();
        assert!(s.lock_enabled().unwrap());
        s.set_lock_enabled(false).unwrap();
        assert!(!s.lock_enabled().unwrap());
        s.set_setting("other", "x").unwrap();
        s.set_setting("other", "y").unwrap();
        assert_eq!(s.setting("other").unwrap().as_deref(), Some("y"));
        assert_eq!(count(&s, "SELECT COUNT(*) FROM settings"), 2, "one row per key");
    }

    #[test]
    fn an_unexpected_lock_value_counts_as_off() {
        let s = Store::open_in_memory().unwrap();
        s.set_setting(LOCK_ENABLED_KEY, "yes").unwrap();
        assert!(!s.lock_enabled().unwrap());
        s.set_setting(LOCK_ENABLED_KEY, "1").unwrap();
        assert!(s.lock_enabled().unwrap());
    }

    #[test]
    fn home_router_rows_carry_their_dates_oldest_first() {
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("BB:BB:BB:00:00:02", 200).unwrap();
        s.add_home_router_by_owner("AA:AA:AA:00:00:01", 100).unwrap();
        assert_eq!(
            s.home_router_rows().unwrap(),
            vec![("AA:AA:AA:00:00:01".to_string(), 100), ("BB:BB:BB:00:00:02".to_string(), 200)]
        );
    }

    #[test]
    fn forgetting_a_router_deletes_only_its_row() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, Some("203.0.113.8"), &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")], &[lan()]).unwrap();
        s.record_scan(200, 2, None, &[seen(A, "192.168.50.13")], &[lan()]).unwrap();
        s.rename_device(A, "מטבח").unwrap();
        s.set_device_type(A, Some("tv")).unwrap();
        s.set_known(B, false).unwrap();
        s.save_speed(&SpeedResult { taken_at: 150, down_mbps: 80.0, up_mbps: 10.0, ping_ms: 8.0 }).unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:02", 60).unwrap();
        s.set_setting("other", "x").unwrap();
        // (the forgotten_routers record is Task 14's, tested on its own)
        let others = |s: &Store| -> Vec<String> {
            s.dump().into_iter().filter(|r| !r.starts_with("home_routers:") && !r.starts_with("forgotten_routers:")).collect()
        };
        let before = others(&s);
        assert!(before.iter().any(|r| r.starts_with("devices:")) && before.iter().any(|r| r.starts_with("scans:")));

        assert!(s.forget_home_router("A8:00:00:00:00:01", 500).unwrap(), "the row existed");
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:02".to_string()]);
        assert_eq!(others(&s), before, "devices, scans, names, history, speed and settings untouched");
        // idempotent: forgetting it again (or a router never stored) changes nothing
        assert!(!s.forget_home_router("A8:00:00:00:00:01", 500).unwrap());
        assert!(!s.forget_home_router("A8:00:00:00:00:09", 500).unwrap());
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:02".to_string()]);
        assert_eq!(others(&s), before);
    }

    // ---- forget must stick (Task 14) ----

    #[test]
    fn forgetting_records_the_router_as_forgotten_and_touches_nothing_else() {
        let s = Store::open_in_memory().unwrap();
        s.record_scan(100, 1, Some("203.0.113.8"), &[seen(A, "192.168.50.13"), seen(B, "192.168.50.23")], &[lan()]).unwrap();
        s.rename_device(A, "מטבח").unwrap();
        s.save_speed(&SpeedResult { taken_at: 150, down_mbps: 80.0, up_mbps: 10.0, ping_ms: 8.0 }).unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:02", 60).unwrap();
        s.set_setting("other", "x").unwrap();
        let others = |s: &Store| -> Vec<String> {
            s.dump().into_iter().filter(|r| !r.starts_with("home_routers:") && !r.starts_with("forgotten_routers:")).collect()
        };
        let before = others(&s);
        assert!(s.forgotten_routers().unwrap().is_empty());

        // given in lower case: stored uppercase, with the time
        assert!(s.forget_home_router("a8:00:00:00:00:01", 700).unwrap());
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:02".to_string()]);
        assert_eq!(s.forgotten_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()]);
        assert_eq!(count(&s, "SELECT forgotten_at FROM forgotten_routers WHERE gateway_mac = 'A8:00:00:00:00:01'"), 700);
        assert_eq!(others(&s), before, "only the two router tables changed");

        // idempotent: again (the date stays) or a router that is no home router: nothing recorded
        assert!(!s.forget_home_router("A8:00:00:00:00:01", 800).unwrap());
        assert!(!s.forget_home_router("A8:00:00:00:00:09", 800).unwrap());
        assert_eq!(s.forgotten_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()]);
        assert_eq!(count(&s, "SELECT forgotten_at FROM forgotten_routers WHERE gateway_mac = 'A8:00:00:00:00:01'"), 700);
        assert_eq!(others(&s), before);
    }

    #[test]
    fn forgetting_deletes_and_records_in_one_transaction() {
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
        // the record cannot be written: the delete is rolled back with it
        s.conn.execute_batch("DROP TABLE forgotten_routers").unwrap();
        assert!(s.forget_home_router("A8:00:00:00:00:01", 700).is_err());
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()], "the home row is still there");
    }

    #[test]
    fn the_owners_yes_remembers_the_router_and_unforgets_it_in_one_transaction() {
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:02", 60).unwrap();
        s.forget_home_router("A8:00:00:00:00:01", 700).unwrap();
        s.forget_home_router("A8:00:00:00:00:02", 710).unwrap();
        // the yes: home again (with the date of the yes), gone from the forgotten list, never in both
        s.add_home_router_by_owner("A8:00:00:00:00:01", 900).unwrap();
        assert_eq!(s.home_router_rows().unwrap(), vec![("A8:00:00:00:00:01".to_string(), 900)]);
        assert_eq!(s.forgotten_routers().unwrap(), vec!["A8:00:00:00:00:02".to_string()]);
        // the forgotten row is matched without case
        s.conn.execute_batch("UPDATE forgotten_routers SET gateway_mac = lower(gateway_mac)").unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:02", 950).unwrap();
        assert!(s.forgotten_routers().unwrap().is_empty());
        assert_eq!(s.home_routers().unwrap().len(), 2);

        // atomic: when the forgotten row cannot be deleted, the router is not added either
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:03", 50).unwrap();
        s.forget_home_router("A8:00:00:00:00:03", 60).unwrap();
        s.conn.execute_batch("DROP TABLE forgotten_routers").unwrap();
        assert!(s.add_home_router_by_owner("A8:00:00:00:00:03", 70).is_err());
        assert!(s.home_routers().unwrap().is_empty());
    }

    #[test]
    fn the_automatic_add_refuses_a_forgotten_router_and_says_so() {
        let s = Store::open_in_memory().unwrap();
        s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
        s.forget_home_router("A8:00:00:00:00:01", 60).unwrap();
        let before = s.dump();
        assert!(!s.add_home_router_by_proof("A8:00:00:00:00:01", 70).unwrap(), "refused");
        assert!(!s.add_home_router_by_proof("a8:00:00:00:00:01", 70).unwrap(), "refused in any case");
        assert_eq!(s.dump(), before, "nothing written");
        // a router that was never forgotten is added (once, the first date stays)
        assert!(s.add_home_router_by_proof("A8:00:00:00:00:02", 80).unwrap());
        assert!(s.add_home_router_by_proof("A8:00:00:00:00:02", 90).unwrap());
        assert_eq!(s.home_router_rows().unwrap(), vec![("A8:00:00:00:00:02".to_string(), 80)]);
        assert_eq!(s.forgotten_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()]);
    }

    #[test]
    fn opening_removes_a_home_row_whose_router_is_forgotten_and_nothing_else() {
        // R-F6: an older build may have re-added a forgotten router; forgotten wins
        let path = std::env::temp_dir().join(format!("network_orbit_overlap_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let before = {
            let s = Store::open(&path).unwrap();
            s.record_scan(100, 1, Some("203.0.113.8"), &[seen(A, "192.168.50.13")], &[lan()]).unwrap();
            s.rename_device(A, "מטבח").unwrap();
            s.save_speed(&SpeedResult { taken_at: 150, down_mbps: 80.0, up_mbps: 10.0, ping_ms: 8.0 }).unwrap();
            s.set_setting("other", "x").unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:02", 60).unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:03", 70).unwrap();
            s.forget_home_router("A8:00:00:00:00:02", 80).unwrap();
            s.forget_home_router("A8:00:00:00:00:03", 90).unwrap();
            // what the older build wrote: the same MAC in both tables, once in another case
            s.conn
                .execute_batch(
                    "INSERT INTO home_routers VALUES ('A8:00:00:00:00:02', 200);
                     INSERT INTO home_routers VALUES ('a8:00:00:00:00:03', 210);",
                )
                .unwrap();
            assert_eq!(s.home_routers().unwrap().len(), 3);
            s.dump().into_iter().filter(|r| !r.starts_with("home_routers:")).collect::<Vec<_>>()
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()], "forgotten wins");
        assert_eq!(s.forgotten_routers().unwrap(), vec!["A8:00:00:00:00:02".to_string(), "A8:00:00:00:00:03".to_string()]);
        let others: Vec<String> = s.dump().into_iter().filter(|r| !r.starts_with("home_routers:")).collect();
        assert_eq!(others, before, "every other table (the forgotten rows too) untouched");
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn opening_a_healthy_database_changes_nothing() {
        let path = std::env::temp_dir().join(format!("network_orbit_healthy_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let before = {
            let s = Store::open(&path).unwrap();
            s.record_scan(100, 1, None, &[seen(A, "192.168.50.13")], &[lan()]).unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:01", 50).unwrap();
            s.add_home_router_by_owner("A8:00:00:00:00:02", 60).unwrap();
            s.forget_home_router("A8:00:00:00:00:02", 80).unwrap();
            s.dump()
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(s.dump(), before);
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn an_existing_database_gains_an_empty_forgotten_routers_table_and_nothing_else_changes() {
        let path = std::env::temp_dir().join(format!("network_orbit_forgotten_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let before = {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, device_type TEXT, last_ip TEXT);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0, subnets TEXT);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 CREATE TABLE home_routers (gateway_mac TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'מטבח', NULL, 1, 10, 30, 'tv', '192.168.50.13');
                 INSERT INTO scans VALUES (1, 30, '203.0.113.8', 4, '192.168.50.0/24');
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');
                 INSERT INTO speed_tests VALUES (25, 100.0, 20.0, 9.0);
                 INSERT INTO home_routers VALUES ('A8:00:00:00:00:01', 5);
                 INSERT INTO settings VALUES ('lock_enabled', '0');",
            )
            .unwrap();
            dump_conn(&c)
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(
            s.table_names(),
            ["devices", "forgotten_routers", "home_routers", "scan_devices", "scans", "settings", "speed_tests"]
        );
        assert!(s.forgotten_routers().unwrap().is_empty());
        assert_eq!(s.dump(), before, "every existing row is unchanged");
        assert_eq!(s.home_routers().unwrap(), vec!["A8:00:00:00:00:01".to_string()]);
        drop(s);
        assert!(Store::open(&path).is_ok(), "opening again is harmless");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn an_existing_database_gains_an_empty_settings_table_and_nothing_else_changes() {
        let path = std::env::temp_dir().join(format!("network_orbit_settings_test_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let before = {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE devices (mac TEXT PRIMARY KEY, name TEXT, vendor TEXT, known INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, device_type TEXT, last_ip TEXT);
                 CREATE TABLE scans (id INTEGER PRIMARY KEY, taken_at INTEGER NOT NULL, public_ip TEXT, session_id INTEGER NOT NULL DEFAULT 0, subnets TEXT);
                 CREATE TABLE scan_devices (scan_id INTEGER NOT NULL, mac TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY (scan_id, mac));
                 CREATE TABLE speed_tests (taken_at INTEGER NOT NULL, down_mbps REAL NOT NULL, up_mbps REAL NOT NULL, ping_ms REAL NOT NULL);
                 CREATE TABLE home_routers (gateway_mac TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
                 INSERT INTO devices VALUES ('AA:AA:AA:00:00:0A', 'מטבח', NULL, 1, 10, 30, 'tv', '192.168.50.13');
                 INSERT INTO scans VALUES (1, 30, '203.0.113.8', 4, '192.168.50.0/24');
                 INSERT INTO scan_devices VALUES (1, 'AA:AA:AA:00:00:0A', '192.168.50.13');
                 INSERT INTO speed_tests VALUES (25, 100.0, 20.0, 9.0);
                 INSERT INTO home_routers VALUES ('A8:00:00:00:00:01', 5);",
            )
            .unwrap();
            dump_conn(&c)
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(
            s.table_names(),
            ["devices", "forgotten_routers", "home_routers", "scan_devices", "scans", "settings", "speed_tests"]
        );
        assert_eq!(count(&s, "SELECT COUNT(*) FROM settings"), 0);
        assert!(!s.lock_enabled().unwrap());
        assert_eq!(s.dump(), before, "every existing row is unchanged");
        drop(s);
        assert!(Store::open(&path).is_ok(), "opening again is harmless");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn device_types_list_has_twelve_entries_with_the_extender() {
        assert_eq!(DEVICE_TYPES.len(), 12);
        assert!(DEVICE_TYPES.contains(&"other"));
        assert!(DEVICE_TYPES.contains(&"extender"));
    }
}
