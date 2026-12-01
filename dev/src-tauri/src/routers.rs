//! The home routers the owner remembered: the list for the Settings panel (`home_networks`) and
//! forgetting one (`forget_home_router`). The decisions are pure; the commands are thin.

use std::sync::Mutex;

use serde::Serialize;

use crate::grace::HomeGrace;
use crate::link::ScannedHome;
use crate::model::{MacAddr, Place};
use crate::oui::OuiDb;
use crate::store::Store;

/// The error string of a MAC that is not `AA:BB:CC:DD:EE:FF`.
pub const INVALID_MAC: &str = "INVALID_MAC";

/// What a remembered router is right now: the main router of the home the PC is on, the router
/// of the second network the last home scan of this run linked (the internet line), or neither.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RouterRole {
    Main,
    Isp,
    Other,
}

/// One row of `home_networks`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeNetwork {
    /// Uppercase `AA:BB:CC:DD:EE:FF`.
    pub mac: String,
    /// The maker from the OUI table; `None` when unknown.
    pub vendor: Option<String>,
    pub added_at: i64,
    pub role: RouterRole,
    /// True exactly for `Main` and `Isp`.
    pub here_now: bool,
}

/// The routers seen now: `main` is the primary gateway's MAC when the place is home proven by a
/// MAC read (not by grace); `isp` is the gateway MAC of the second network linked by this run's
/// last home scan of this same primary network (`scanned.primary_key == key`), only then.
/// `place` is `None` when there is no network.
pub fn routers_here(
    place: Option<Place>,
    graced: bool,
    gateway_mac: Option<MacAddr>,
    key: &str,
    scanned: Option<&ScannedHome>,
) -> (Option<MacAddr>, Option<MacAddr>) {
    let main = gateway_mac.filter(|_| place == Some(Place::Home) && !graced);
    let isp = main.and_then(|main| {
        scanned
            .filter(|h| h.primary_key.eq_ignore_ascii_case(key))
            .and_then(|h| h.secondary.as_ref())
            .and_then(|s| s.gateway_mac)
            .filter(|isp| *isp != main)
    });
    (main, isp)
}

/// The rows of `home_networks`: one per stored router (`rows`: MAC and date, oldest first), with
/// its maker and role; `main` first, then `isp`, then the others oldest first.
pub fn home_network_rows(rows: &[(String, i64)], main: Option<MacAddr>, isp: Option<MacAddr>, oui: &OuiDb) -> Vec<HomeNetwork> {
    let mut out: Vec<HomeNetwork> = rows
        .iter()
        .map(|(stored, added_at)| {
            let parsed = stored.parse::<MacAddr>().ok();
            let role = match parsed {
                Some(m) if Some(m) == main => RouterRole::Main,
                Some(m) if Some(m) == isp => RouterRole::Isp,
                _ => RouterRole::Other,
            };
            HomeNetwork {
                mac: parsed.map(|m| m.to_string()).unwrap_or_else(|| stored.to_uppercase()),
                vendor: parsed.and_then(|m| oui.vendor(&m)).map(str::to_string),
                added_at: *added_at,
                role,
                here_now: role != RouterRole::Other,
            }
        })
        .collect();
    // A stable sort by role keeps the store's oldest-first order within the others.
    out.sort_by_key(|r| match r.role {
        RouterRole::Main => 0,
        RouterRole::Isp => 1,
        RouterRole::Other => 2,
    });
    out
}

/// Forgets the home router `mac`: deletes its row of `home_routers` and records it as forgotten
/// at `now` (one transaction; nothing else in the store changes; a router that is not stored is
/// no error and records nothing). A forgotten router comes back as a home router only by the
/// owner's own yes. Then drops what this run remembers about it: the grace anchor when it is that
/// router's home (so the next place check is `Unknown` even while the router is silent), and the
/// Ping/Wake record of the last home scan when that router was its primary network (the whole
/// record) or its linked second network (that network). Each lock is taken alone.
pub fn forget_router(
    store: &Mutex<Store>,
    grace: &Mutex<HomeGrace>,
    networks: &Mutex<Option<ScannedHome>>,
    mac: &str,
    now: i64,
) -> Result<(), String> {
    let mac: MacAddr = mac.parse().map_err(|_| INVALID_MAC.to_string())?;
    let text = mac.to_string();
    store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .forget_home_router(&text, now)
        .map_err(|e| e.to_string())?;
    {
        let mut g = grace.lock().map_err(|_| "STATE: grace lock poisoned".to_string())?;
        if g.anchor.as_ref().is_some_and(|a| a.key.eq_ignore_ascii_case(&text)) {
            *g = HomeGrace::default();
        }
    }
    let mut nets = networks.lock().map_err(|_| "STATE: networks lock poisoned".to_string())?;
    if nets.as_ref().is_some_and(|h| h.primary_key.eq_ignore_ascii_case(&text)) {
        *nets = None;
    } else if let Some(h) = nets.as_mut() {
        if h.secondary.as_ref().and_then(|s| s.gateway_mac) == Some(mac) {
            h.secondary = None;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grace::HomeAnchor;
    use crate::link::ScannedSecondary;

    const MAIN: &str = "A8:00:00:00:00:01";
    const ISP: &str = "A8:00:00:00:00:02";
    const OLD: &str = "A8:00:00:00:00:03";
    const NEW: &str = "A8:00:00:00:00:04";

    fn mac(s: &str) -> MacAddr {
        s.parse().unwrap()
    }

    fn scanned(primary: &str, second: Option<&str>) -> ScannedHome {
        ScannedHome {
            primary_key: primary.to_string(),
            secondary: second.map(|g| ScannedSecondary {
                if_index: 7,
                local_ip: "192.168.1.20".parse().unwrap(),
                prefix_len: 24,
                gateway_ip: Some("192.168.1.1".parse().unwrap()),
                gateway_mac: Some(mac(g)),
            }),
        }
    }

    fn oui() -> OuiDb {
        OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,A80000,Example Routers Ltd.,x\n")
    }

    // ---- who is here now ----

    #[test]
    fn at_a_proven_home_the_gateway_is_main_and_the_linked_second_network_is_isp() {
        let s = scanned(MAIN, Some(ISP));
        assert_eq!(routers_here(Some(Place::Home), false, Some(mac(MAIN)), MAIN, Some(&s)), (Some(mac(MAIN)), Some(mac(ISP))));
        // no second network linked in this run
        assert_eq!(routers_here(Some(Place::Home), false, Some(mac(MAIN)), MAIN, Some(&scanned(MAIN, None))), (Some(mac(MAIN)), None));
        assert_eq!(routers_here(Some(Place::Home), false, Some(mac(MAIN)), MAIN, None), (Some(mac(MAIN)), None));
    }

    #[test]
    fn a_scan_of_another_home_network_names_no_isp() {
        let s = scanned(OLD, Some(ISP));
        assert_eq!(routers_here(Some(Place::Home), false, Some(mac(MAIN)), MAIN, Some(&s)), (Some(mac(MAIN)), None));
    }

    #[test]
    fn away_from_a_proven_home_nothing_is_here() {
        let s = scanned(MAIN, Some(ISP));
        for (place, graced) in [(Some(Place::Outside), false), (Some(Place::Unknown), false), (Some(Place::Home), true), (None, false)] {
            assert_eq!(routers_here(place, graced, Some(mac(MAIN)), MAIN, Some(&s)), (None, None), "{place:?} {graced}");
        }
        // home without a MAC read cannot happen unless graced; it is no proof either
        assert_eq!(routers_here(Some(Place::Home), false, None, MAIN, Some(&s)), (None, None));
    }

    #[test]
    fn the_isp_is_never_the_main_router_too() {
        let s = scanned(MAIN, Some(MAIN));
        assert_eq!(routers_here(Some(Place::Home), false, Some(mac(MAIN)), MAIN, Some(&s)), (Some(mac(MAIN)), None));
    }

    // ---- the rows ----

    fn rows() -> Vec<(String, i64)> {
        // oldest first, as the store lists them
        vec![(OLD.to_string(), 10), (ISP.to_string(), 20), (MAIN.to_string(), 30), (NEW.to_string(), 40)]
    }

    #[test]
    fn main_then_isp_then_the_others_oldest_first() {
        let out = home_network_rows(&rows(), Some(mac(MAIN)), Some(mac(ISP)), &oui());
        let order: Vec<(&str, RouterRole, bool)> = out.iter().map(|r| (r.mac.as_str(), r.role, r.here_now)).collect();
        assert_eq!(
            order,
            [
                (MAIN, RouterRole::Main, true),
                (ISP, RouterRole::Isp, true),
                (OLD, RouterRole::Other, false),
                (NEW, RouterRole::Other, false),
            ]
        );
        assert_eq!(out[0].added_at, 30);
        assert_eq!(out[0].vendor.as_deref(), Some("Example Routers Ltd."));
    }

    #[test]
    fn away_every_row_is_other_and_not_here() {
        let out = home_network_rows(&rows(), None, None, &oui());
        assert_eq!(out.len(), 4);
        assert!(out.iter().all(|r| r.role == RouterRole::Other && !r.here_now));
        let macs: Vec<&str> = out.iter().map(|r| r.mac.as_str()).collect();
        assert_eq!(macs, [OLD, ISP, MAIN, NEW]);
    }

    #[test]
    fn a_router_seen_now_but_not_stored_adds_no_row() {
        let out = home_network_rows(&[(OLD.to_string(), 10)], Some(mac(MAIN)), Some(mac(ISP)), &oui());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].role, RouterRole::Other);
    }

    #[test]
    fn macs_are_uppercase_and_unknown_makers_are_none() {
        let out = home_network_rows(
            &[("a8:00:00:00:00:01".to_string(), 5), ("C0:00:00:00:00:01".to_string(), 6), ("not-a-mac".to_string(), 7)],
            Some(mac(MAIN)),
            None,
            &oui(),
        );
        assert_eq!(out[0].mac, MAIN);
        assert_eq!(out[0].role, RouterRole::Main, "matched ignoring case");
        assert_eq!(out[1].mac, "C0:00:00:00:00:01");
        assert_eq!(out[1].vendor, None);
        assert_eq!(out[2].mac, "NOT-A-MAC");
        assert_eq!(out[2].vendor, None);
    }

    #[test]
    fn a_row_serializes_in_camel_case() {
        let out = home_network_rows(&[(ISP.to_string(), 20)], None, Some(mac(ISP)), &oui());
        assert_eq!(
            serde_json::to_value(&out[0]).unwrap(),
            serde_json::json!({ "mac": ISP, "vendor": "Example Routers Ltd.", "addedAt": 20, "role": "isp", "hereNow": true })
        );
        assert_eq!(serde_json::to_value(RouterRole::Main).unwrap(), serde_json::json!("main"));
        assert_eq!(serde_json::to_value(RouterRole::Other).unwrap(), serde_json::json!("other"));
    }

    // ---- forgetting ----

    fn anchored(key: &str) -> Mutex<HomeGrace> {
        Mutex::new(HomeGrace {
            anchor: Some(HomeAnchor {
                key: key.to_string(),
                gateway_ip: "192.168.50.1".parse().unwrap(),
                network: "192.168.50.0".parse().unwrap(),
                prefix_len: 24,
            }),
            misses: 2,
        })
    }

    fn store_with(routers: &[&str]) -> Mutex<Store> {
        let s = Store::open_in_memory().unwrap();
        for (i, r) in routers.iter().enumerate() {
            s.add_home_router_by_owner(r, 10 * (i as i64 + 1)).unwrap();
        }
        Mutex::new(s)
    }

    #[test]
    fn a_bad_mac_is_refused_and_nothing_changes() {
        let store = store_with(&[MAIN]);
        let grace = anchored(MAIN);
        let nets = Mutex::new(Some(scanned(MAIN, Some(ISP))));
        for bad in ["", "A8:00:00:00:00", "A8-00-00-00-00-01", "A8:00:00:00:00:01:02", "zz:00:00:00:00:01", "%"] {
            assert_eq!(forget_router(&store, &grace, &nets, bad, 500), Err(INVALID_MAC.to_string()), "{bad:?}");
        }
        assert_eq!(store.lock().unwrap().home_routers().unwrap(), [MAIN]);
        assert!(grace.lock().unwrap().anchor.is_some());
        assert!(nets.lock().unwrap().is_some());
    }

    #[test]
    fn forgetting_the_main_router_ends_this_runs_home() {
        let store = store_with(&[MAIN, ISP]);
        let grace = anchored(MAIN);
        let nets = Mutex::new(Some(scanned(MAIN, Some(ISP))));
        forget_router(&store, &grace, &nets, "a8:00:00:00:00:01", 500).unwrap();
        assert_eq!(store.lock().unwrap().home_routers().unwrap(), [ISP]);
        assert_eq!(*grace.lock().unwrap(), HomeGrace::default(), "no grace keeps the forgotten home");
        assert_eq!(*nets.lock().unwrap(), None, "no Ping/Wake on the forgotten home's record");
    }

    #[test]
    fn forgetting_the_internet_line_router_drops_only_that_network_from_the_record() {
        let store = store_with(&[MAIN, ISP]);
        let grace = anchored(MAIN);
        let nets = Mutex::new(Some(scanned(MAIN, Some(ISP))));
        forget_router(&store, &grace, &nets, ISP, 500).unwrap();
        assert_eq!(store.lock().unwrap().home_routers().unwrap(), [MAIN]);
        assert_eq!(*grace.lock().unwrap(), *anchored(MAIN).lock().unwrap(), "the home of this run stays");
        assert_eq!(*nets.lock().unwrap(), Some(scanned(MAIN, None)));
    }

    #[test]
    fn forgetting_another_router_touches_only_its_row() {
        let store = store_with(&[MAIN, ISP, OLD]);
        let grace = anchored(MAIN);
        let nets = Mutex::new(Some(scanned(MAIN, Some(ISP))));
        forget_router(&store, &grace, &nets, OLD, 500).unwrap();
        assert_eq!(store.lock().unwrap().home_routers().unwrap(), [MAIN, ISP]);
        assert_eq!(*grace.lock().unwrap(), *anchored(MAIN).lock().unwrap());
        assert_eq!(*nets.lock().unwrap(), Some(scanned(MAIN, Some(ISP))));
    }

    #[test]
    fn forgetting_is_idempotent() {
        let store = store_with(&[MAIN]);
        let grace = Mutex::new(HomeGrace::default());
        let nets = Mutex::new(None);
        assert_eq!(forget_router(&store, &grace, &nets, NEW, 500), Ok(()), "never stored");
        assert_eq!(forget_router(&store, &grace, &nets, MAIN, 500), Ok(()));
        assert_eq!(forget_router(&store, &grace, &nets, MAIN, 500), Ok(()), "again");
        assert!(store.lock().unwrap().home_routers().unwrap().is_empty());
    }

    #[test]
    fn forgetting_leaves_devices_scans_names_and_history_untouched() {
        let store = store_with(&[MAIN, ISP]);
        {
            let s = store.lock().unwrap();
            let seen = |m: &str, ip: &str| crate::store::SeenDevice {
                mac: m.into(),
                ip: ip.into(),
                vendor: Some("Example Routers Ltd.".into()),
                randomized_mac: false,
                is_gateway: m == MAIN,
                is_this_pc: false,
                network: 0,
                upstream_ip: None,
                is_upstream_router: false,
            };
            s.record_lan(100, 1, Some("203.0.113.8"), &[seen(MAIN, "192.168.50.1"), seen(OLD, "192.168.50.13")]).unwrap();
            s.record_lan(200, 2, None, &[seen(MAIN, "192.168.50.1")]).unwrap();
            s.rename_device(MAIN, "הראוטר").unwrap();
            s.set_device_type(OLD, Some("tv")).unwrap();
            s.save_speed(&crate::model::SpeedResult { taken_at: 150, down_mbps: 50.0, up_mbps: 10.0, ping_ms: 9.0 }).unwrap();
            s.set_setting("example", "kept").unwrap();
        }
        let others = || -> Vec<String> {
            store
                .lock()
                .unwrap()
                .dump()
                .into_iter()
                .filter(|r| !r.starts_with("home_routers:") && !r.starts_with("forgotten_routers:"))
                .collect()
        };
        let before = others();
        for t in ["devices:", "scans:", "scan_devices:", "speed_tests:", "settings:"] {
            assert!(before.iter().any(|r| r.starts_with(t)), "{t} has rows to protect");
        }
        forget_router(&store, &Mutex::new(HomeGrace::default()), &Mutex::new(None), MAIN, 500).unwrap();
        assert_eq!(others(), before, "only the router's home_routers row went (and its forgotten record came)");
        assert_eq!(store.lock().unwrap().home_routers().unwrap(), [ISP]);
        assert_eq!(store.lock().unwrap().forgotten_routers().unwrap(), [MAIN]);
    }

    #[test]
    fn no_grace_brings_a_forgotten_main_router_back() {
        use crate::grace::{apply_grace, MissCount, Reading};
        use crate::network::{effective_place, fallback_key};
        let store = store_with(&[MAIN]);
        let grace = anchored(MAIN);
        forget_router(&store, &grace, &Mutex::new(None), MAIN, 500).unwrap();
        let routers = store.lock().unwrap().home_routers().unwrap();
        let local = "192.168.50.20".parse().unwrap();
        let fallback = fallback_key(local, 24);
        // one reading as `network::current_network` makes it, from the store's routers
        let reading = |mac: Option<&'static str>| Reading {
            place: effective_place(mac, &routers, None, &fallback),
            gateway_mac_read: mac.is_some(),
            key: mac.unwrap_or("no-mac:192.168.50.0/24"),
            gateway_ip: Some("192.168.50.1".parse().unwrap()),
            local_ip: local,
            prefix_len: 24,
        };
        // the router answers: it is no home router any more, so the reading is Unknown and sets no anchor
        let mut g = grace.lock().unwrap();
        assert_eq!(reading(Some(MAIN)).place, Place::Unknown);
        assert_eq!(apply_grace(&mut g, reading(Some(MAIN)), MissCount::Advance), None);
        assert_eq!(g.anchor, None);
        // the router silent right after: no grace, Unknown at once (for every kind of check)
        for count in [MissCount::Advance, MissCount::Keep] {
            assert_eq!(apply_grace(&mut g, reading(None), count), None, "{count:?}");
        }
        assert_eq!(g.anchor, None);
    }

    #[test]
    fn forgetting_records_the_router_as_forgotten_only_when_it_was_a_home_router() {
        let store = store_with(&[MAIN, ISP]);
        let (grace, nets) = (Mutex::new(HomeGrace::default()), Mutex::new(None));
        forget_router(&store, &grace, &nets, "a8:00:00:00:00:02", 500).unwrap();
        forget_router(&store, &grace, &nets, NEW, 600).unwrap();
        assert_eq!(store.lock().unwrap().forgotten_routers().unwrap(), [ISP], "uppercase; a router never stored is not recorded");
        assert_eq!(forget_router(&store, &grace, &nets, ISP, 700), Ok(()), "still idempotent");
        assert_eq!(store.lock().unwrap().forgotten_routers().unwrap(), [ISP]);
    }
}
