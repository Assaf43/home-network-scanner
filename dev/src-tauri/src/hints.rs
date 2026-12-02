//! Hints for the owner's questions: whether a network reaches the internet through the same line
//! as home (its public IP compared with the home one), why an unknown network looks like home,
//! and the second-network question at home. Pure rules plus the thin wrappers the place report
//! and `answer_second_network` use (public-IP lookups, passive reads, `link::plan_secondary`).

use crate::adapter::ActiveAdapter;
use crate::link::{downstream_skip, plan_secondary, LinkContext, SecondPlan};
use crate::model::{InternetLine, LooksLikeHomeReason, MacAddr, NetworkFacts, Place, SecondNetworkQuestion};
use crate::network::{looks_like_home, read_adapter_facts, read_adapter_neighbors, read_gateway_mac, CurrentNetwork};
use crate::probe::remembered_hop;
use crate::public_ip::{fetch_public_ip, fetch_public_ip_from};
use crate::scan::{remember_public_ip, reusable_public_ip, unix_now, AppState};

/// `same` when both public IPs are known and equal, `different` when both are known and differ,
/// `unknown` when either is missing.
pub fn internet_line(here: Option<&str>, home: Option<&str>) -> InternetLine {
    match (here, home) {
        (Some(a), Some(b)) if a.trim() == b.trim() => InternetLine::Same,
        (Some(_), Some(_)) => InternetLine::Different,
        _ => InternetLine::Unknown,
    }
}

/// Why an unknown network looks like home: `line` when the internet line is the same as home's,
/// else `devices` when the device-count rule holds (`network::looks_like_home`), else `None`.
pub fn looks_like_home_reason(line: InternetLine, known_here: u32, known_total: u32) -> Option<LooksLikeHomeReason> {
    if line == InternetLine::Same {
        Some(LooksLikeHomeReason::Line)
    } else if looks_like_home(known_here, known_total) {
        Some(LooksLikeHomeReason::Devices)
    } else {
        None
    }
}

/// The second-network question from the facts of that adapter's network (`network::build_facts`:
/// the name only on Wi-Fi, no vendor for a randomized MAC), its gateway MAC, its internet line and
/// whether the main router's MAC is in that adapter's neighbor rows (`SecondAsk::main_router_seen`;
/// true only for a router the owner forgot, otherwise it would be linked by proof) and whether its
/// router is one the owner forgot (`SecondAsk::router_forgotten`).
pub fn build_second_question(
    facts: NetworkFacts,
    gateway_mac: MacAddr,
    line: InternetLine,
    main_router_seen: bool,
    router_forgotten: bool,
) -> SecondNetworkQuestion {
    SecondNetworkQuestion {
        name: facts.name,
        connection: facts.connection,
        gateway_ip: facts.gateway_ip,
        gateway_mac: gateway_mac.to_string(),
        gateway_vendor: facts.gateway_vendor,
        internet_line: line,
        main_router_seen,
        router_forgotten,
    }
}

// ---- thin wrappers (OS, network, state); not called from tests ----

fn lock_err(what: &str) -> String {
    format!("STATE: {what} lock poisoned")
}

/// The public IP of network `key` through the per-network cache (`reusable_public_ip`, the same
/// TTL and retry rules as a scan): the service is asked only when the cache has nothing fresh
/// for this network. Before asking, a failure is remembered for `key` so that an overlapping
/// call does not ask again; the answer then replaces it. Memory only; no lock across the await.
pub async fn cached_public_ip(state: &AppState, key: &str) -> Result<Option<String>, String> {
    let now = unix_now();
    {
        let mut cache = state.public_ip_cache.lock().map_err(|_| lock_err("cache"))?;
        if let Some(ip) = reusable_public_ip(&cache, key, now) {
            return Ok(ip);
        }
        remember_public_ip(&mut cache, key, None, now);
    }
    let ip = fetch_public_ip().await.map(|ip| ip.to_string());
    let mut cache = state.public_ip_cache.lock().map_err(|_| lock_err("cache"))?;
    remember_public_ip(&mut cache, key, ip.clone(), now);
    Ok(ip)
}

/// The public IP of the newest home scan that has one.
fn home_public_ip(state: &AppState) -> Result<Option<String>, String> {
    state
        .store
        .lock()
        .map_err(|_| "SQL: store lock poisoned".to_string())?
        .home_public_ip()
        .map_err(|e| e.to_string())
}

/// The internet line of the unknown network `key`: its public IP (`cached_public_ip`, the one
/// lookup allowed before the answer) compared with home's. The address is never reported.
pub async fn unknown_network_line(state: &AppState, key: &str) -> Result<InternetLine, String> {
    let here = cached_public_ip(state, key).await?;
    let home = home_public_ip(state)?;
    Ok(internet_line(here.as_deref(), home.as_deref()))
}

/// The plan for the second adapters right now, without probing and without sending anything:
/// the upstream hop the last home scan of this run remembered, the gateway MACs and the proof
/// read passively, the home and the forgotten routers from the store. Empty away from a home
/// proven by a MAC read. The same rule as the scan.
pub async fn read_second_plan(state: &AppState, net: &CurrentNetwork) -> Result<SecondPlan, String> {
    if net.place != Place::Home || net.graced {
        return Ok(SecondPlan::default());
    }
    let (routers, forgotten) = {
        let store = state.store.lock().map_err(|_| "SQL: store lock poisoned".to_string())?;
        (store.home_routers().map_err(|e| e.to_string())?, store.forgotten_routers().map_err(|e| e.to_string())?)
    };
    let hop = remembered_hop(state.upstream_probe.lock().map_err(|_| lock_err("probe"))?.as_ref(), &net.key);
    let skip = downstream_skip(state.downstream_secondary.lock().map_err(|_| lock_err("downstream"))?.as_ref(), &net.key);
    let declined = state.declined_second.lock().map_err(|_| lock_err("declined"))?.clone();
    let (place, graced, main_router) = (net.place, net.graced, net.gateway_mac);
    let (primary, others) = (net.adapter.clone(), net.others.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let ctx = LinkContext {
            place,
            graced,
            main_router,
            home_routers: &routers,
            upstream_hop: hop,
            declined: &declined,
            forgotten: &forgotten,
        };
        let passive_mac = |a: &ActiveAdapter| a.gateway.and_then(|g| read_gateway_mac(a.if_index, g));
        plan_secondary(&ctx, &primary, &others, skip, passive_mac, read_adapter_neighbors)
    })
    .await
    .map_err(|e| format!("OS: {e}"))
}

/// The second-network question at home, when `read_second_plan` has one to ask: its facts and
/// its internet line from one public-IP lookup bound to that adapter, made at most once per run
/// for that network (by gateway MAC; a failure is kept too, and is marked before the lookup so
/// an overlapping call does not ask again). `None` when there is nothing to ask.
pub async fn read_second_question(state: &AppState, net: &CurrentNetwork) -> Result<Option<SecondNetworkQuestion>, String> {
    let Some(ask) = read_second_plan(state, net).await?.ask else {
        return Ok(None);
    };
    let cached = {
        let mut lookups = state.second_ip_lookups.lock().map_err(|_| lock_err("lookups"))?;
        let cached = lookups.get(&ask.gateway_mac).cloned();
        if cached.is_none() {
            lookups.insert(ask.gateway_mac, None);
        }
        cached
    };
    let here = match cached {
        Some(ip) => ip,
        None => {
            let ip = fetch_public_ip_from(ask.adapter.local_ip).await.map(|ip| ip.to_string());
            state.second_ip_lookups.lock().map_err(|_| lock_err("lookups"))?.insert(ask.gateway_mac, ip.clone());
            ip
        }
    };
    let home = home_public_ip(state)?;
    let facts = read_adapter_facts(&ask.adapter, Some(ask.gateway_mac), &state.oui).await;
    let line = internet_line(here.as_deref(), home.as_deref());
    Ok(Some(build_second_question(facts, ask.gateway_mac, line, ask.main_router_seen, ask.router_forgotten)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ConnectionKind, WifiSecurity};
    use crate::network::{build_facts, OsFacts};
    use crate::oui::OuiDb;

    fn oui() -> OuiDb {
        OuiDb::from_csv("Registry,Assignment,Organization Name,Organization Address\nMA-L,A80000,Example Routers Ltd.,X\nMA-L,AEAAAA,Fake Corp,X\n")
    }

    #[test]
    fn the_second_question_carries_the_networks_facts_and_line() {
        let isp: MacAddr = "A8:00:00:00:01:01".parse().unwrap();
        let os = OsFacts { ssid: Some("רשת למעלה".into()), security: Some(WifiSecurity::Secured), ..OsFacts::default() };
        let facts = build_facts(ConnectionKind::Wifi, Some("192.168.1.1".parse().unwrap()), Some(isp), &oui(), os);
        assert_eq!(
            build_second_question(facts, isp, InternetLine::Different, false, false),
            SecondNetworkQuestion {
                name: Some("רשת למעלה".into()),
                connection: ConnectionKind::Wifi,
                gateway_ip: Some("192.168.1.1".into()),
                gateway_mac: "A8:00:00:00:01:01".into(),
                gateway_vendor: Some("Example Routers Ltd.".into()),
                internet_line: InternetLine::Different,
                main_router_seen: false,
                router_forgotten: false,
            }
        );
        // on a cable no name; a randomized gateway MAC has no vendor
        let random: MacAddr = "AE:AA:AA:00:00:01".parse().unwrap();
        let facts = build_facts(ConnectionKind::Wired, Some("10.0.0.1".parse().unwrap()), Some(random), &oui(), OsFacts::default());
        let q = build_second_question(facts, random, InternetLine::Unknown, false, false);
        assert_eq!((q.name, q.gateway_vendor, q.gateway_mac.as_str()), (None, None, "AE:AA:AA:00:00:01"));
        assert_eq!(q.internet_line, InternetLine::Unknown);
        assert_eq!(q.connection, ConnectionKind::Wired);
        assert!(!q.main_router_seen);
    }

    #[test]
    fn the_second_question_says_truthfully_whether_the_main_router_is_seen_there() {
        // a forgotten router's network can show the main router too: the flag is passed on as given
        let isp: MacAddr = "A8:00:00:00:01:01".parse().unwrap();
        let facts = || build_facts(ConnectionKind::Wifi, Some("192.168.1.1".parse().unwrap()), Some(isp), &oui(), OsFacts::default());
        assert!(build_second_question(facts(), isp, InternetLine::Same, true, true).main_router_seen);
        assert!(!build_second_question(facts(), isp, InternetLine::Same, false, true).main_router_seen);
        let json = serde_json::to_value(build_second_question(facts(), isp, InternetLine::Same, true, true)).unwrap();
        assert_eq!(json["mainRouterSeen"], true);
    }

    #[test]
    fn the_second_question_says_whether_its_router_is_forgotten() {
        let isp: MacAddr = "A8:00:00:00:01:01".parse().unwrap();
        let facts = || build_facts(ConnectionKind::Wifi, Some("192.168.1.1".parse().unwrap()), Some(isp), &oui(), OsFacts::default());
        assert!(build_second_question(facts(), isp, InternetLine::Same, false, true).router_forgotten);
        assert!(!build_second_question(facts(), isp, InternetLine::Same, false, false).router_forgotten);
        let json = serde_json::to_value(build_second_question(facts(), isp, InternetLine::Same, false, true)).unwrap();
        assert_eq!(json["routerForgotten"], true);
        let json = serde_json::to_value(build_second_question(facts(), isp, InternetLine::Same, false, false)).unwrap();
        assert_eq!(json["routerForgotten"], false);
    }

    #[test]
    fn the_line_compares_the_two_public_ips() {
        assert_eq!(internet_line(Some("203.0.113.77"), Some("203.0.113.77")), InternetLine::Same);
        assert_eq!(internet_line(Some("198.51.100.9"), Some("203.0.113.77")), InternetLine::Different);
        assert_eq!(internet_line(None, Some("203.0.113.77")), InternetLine::Unknown, "lookup failed here");
        assert_eq!(internet_line(Some("203.0.113.77"), None), InternetLine::Unknown, "no home IP stored yet");
        assert_eq!(internet_line(None, None), InternetLine::Unknown);
        // surrounding spaces never make a difference
        assert_eq!(internet_line(Some(" 203.0.113.77"), Some("203.0.113.77 ")), InternetLine::Same);
    }

    #[test]
    fn the_reason_prefers_the_line_then_the_devices() {
        use LooksLikeHomeReason::{Devices, Line};
        assert_eq!(looks_like_home_reason(InternetLine::Same, 0, 0), Some(Line));
        assert_eq!(looks_like_home_reason(InternetLine::Same, 3, 4), Some(Line), "the line wins");
        assert_eq!(looks_like_home_reason(InternetLine::Different, 3, 4), Some(Devices));
        assert_eq!(looks_like_home_reason(InternetLine::Unknown, 1, 2), Some(Devices));
        assert_eq!(looks_like_home_reason(InternetLine::Different, 1, 3), None);
        assert_eq!(looks_like_home_reason(InternetLine::Unknown, 0, 0), None);
        assert_eq!(looks_like_home_reason(InternetLine::Unknown, 1, 1), None, "one remembered device is not enough");
    }
}
