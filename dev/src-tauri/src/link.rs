//! Which second network belongs to home, and how the devices of two networks become one list.
//! Pure rules only; `scan::run_scan` reads the OS and applies them.

use std::net::Ipv4Addr;

use crate::adapter::ActiveAdapter;
use crate::model::{MacAddr, Place};
use crate::network::{subnet_of, NETWORK_CHANGED};
use crate::ping::in_subnet;
use crate::model::Neighbor;
use crate::neighbors::{filter_neighbors, RawNeighbor};
use crate::store::SeenDevice;

/// Why a second adapter's network is part of home.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkReason {
    /// (a) Its gateway's MAC is already a home router.
    HomeRouter,
    /// (b) Proof: its gateway is the router the upstream probe found in front of the main router
    /// AND the main router's MAC is in that adapter's neighbor table.
    Proof,
}

/// A second network linked to home, and the gateway MAC to remember as a home router (case (b)
/// with a readable MAC that is not in the list yet).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Link {
    pub reason: LinkReason,
    pub add_home_router: Option<MacAddr>,
}

/// What the linking rule knows besides the second adapter itself: the place (`graced`: home kept
/// only by grace), the current main router (the primary gateway's MAC, a home router at a home
/// proven by a MAC read), the home routers, the upstream hop the probe found, the gateway MACs
/// the owner answered "No" for during this run and the routers he forgot (`Store::forgotten_routers`).
#[derive(Debug, Clone, Copy)]
pub struct LinkContext<'a> {
    pub place: Place,
    pub graced: bool,
    pub main_router: Option<MacAddr>,
    pub home_routers: &'a [String],
    pub upstream_hop: Option<Ipv4Addr>,
    pub declined: &'a [MacAddr],
    pub forgotten: &'a [String],
}

/// The linking rule's answer for one second adapter's network.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecondDecision {
    /// Part of home: swept and stored with the primary network.
    Linked(Link),
    /// Its gateway is the upstream hop but there is no proof, or its router is one the owner
    /// forgot: the owner is asked; until he says yes it is neither swept nor stored.
    Ask,
    /// Not part of home and nothing to ask: never swept, stored or shown.
    Ignore,
}

/// The one linking rule, used by the scan and by the place report alike. Only at a home proven
/// by a MAC read (`place` is `Home`, not `graced`):
/// (a) the gateway's MAC is readable and a home router → linked;
/// a gateway MAC the owner declined this run → ignored;
/// a readable gateway MAC the owner forgot → `Ask`, whatever the hop and the proof (a forgotten
///     router comes back only by his own yes);
/// (b) the gateway IP is the `upstream_hop` and the main router's MAC is among `neighbors` (that
///     adapter's neighbor rows, read passively, called only here) → linked by proof, its gateway
///     MAC (when readable) to be added to the home routers; with an unreadable gateway MAC while
///     any router is forgotten → ignored (it cannot be told apart from the forgotten one);
/// the gateway IP is the hop without proof → `Ask` when its MAC is readable, else ignored.
/// A gateway IP that is not the hop is ignored. An IP match alone never links.
pub fn second_network_decision(
    ctx: &LinkContext,
    gateway_ip: Ipv4Addr,
    gateway_mac: Option<MacAddr>,
    neighbors: impl FnOnce() -> Vec<Neighbor>,
) -> SecondDecision {
    if ctx.place != Place::Home || ctx.graced {
        return SecondDecision::Ignore;
    }
    if gateway_mac.is_some_and(|m| listed(ctx.home_routers, m)) {
        return SecondDecision::Linked(Link { reason: LinkReason::HomeRouter, add_home_router: None });
    }
    if gateway_mac.is_some_and(|m| ctx.declined.contains(&m)) {
        return SecondDecision::Ignore;
    }
    if gateway_mac.is_some_and(|m| listed(ctx.forgotten, m)) {
        return SecondDecision::Ask;
    }
    if ctx.upstream_hop != Some(gateway_ip) {
        return SecondDecision::Ignore;
    }
    let proof = ctx.main_router.is_some_and(|main| neighbors().iter().any(|n| n.mac == main));
    match (proof, gateway_mac) {
        (true, None) if !ctx.forgotten.is_empty() => SecondDecision::Ignore,
        (true, add) => SecondDecision::Linked(Link { reason: LinkReason::Proof, add_home_router: add }),
        (false, Some(_)) => SecondDecision::Ask,
        (false, None) => SecondDecision::Ignore,
    }
}

/// True exactly when `mac` was read and is one of the routers the owner forgot (`forgotten`, from
/// `Store::forgotten_routers`, compared without case). Only tells the questions what to say; it
/// decides nothing.
pub fn router_forgotten(forgotten: &[String], mac: Option<MacAddr>) -> bool {
    mac.is_some_and(|m| listed(forgotten, m))
}

/// True when `mac` is in `list` (stored MAC texts, compared without case).
fn listed(list: &[String], mac: MacAddr) -> bool {
    let text = mac.to_string();
    list.iter().any(|r| r.eq_ignore_ascii_case(&text))
}

/// The other adapters that may carry a second home network, in the given (metric) order: those
/// with a default gateway, not the primary adapter, and whose subnet does not overlap the
/// primary's (an equal subnet is the same network; one containing the other cannot be told apart).
pub fn secondary_candidates<'a>(primary: &ActiveAdapter, others: &'a [ActiveAdapter]) -> Vec<&'a ActiveAdapter> {
    others
        .iter()
        .filter(|a| a.gateway.is_some() && a.if_index != primary.if_index && !subnets_overlap(a, primary))
        .collect()
}

/// The second network to scan with the primary one, its gateway MAC as read at the start (may be
/// unknown) and why it is linked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedSecondary {
    pub adapter: ActiveAdapter,
    pub gateway_mac: Option<MacAddr>,
    pub link: Link,
}

/// A second network to ask the owner about: its adapter, its gateway's MAC and whether the
/// current main router's MAC is among that adapter's neighbor rows (`plan_secondary` reads them
/// passively with the same reader the proof uses, at most once per candidate; false when there
/// is no main router); `router_forgotten` when its gateway's MAC is on the context's forgotten
/// list (`router_forgotten`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecondAsk {
    pub adapter: ActiveAdapter,
    pub gateway_mac: MacAddr,
    pub main_router_seen: bool,
    pub router_forgotten: bool,
}

/// The plan for the second adapters: the one linked network (scanned with the primary one), or,
/// when none is linked, the first network to ask about.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SecondPlan {
    pub linked: Option<PlannedSecondary>,
    pub ask: Option<SecondAsk>,
}

/// The plan over the candidates (`secondary_candidates`, metric order), each judged by
/// `second_network_decision`: the first linked one is the second network (any further one is
/// ignored); the first `Ask` is kept only when no candidate is linked. A candidate whose gateway
/// MAC is `skip_gateway` (a router found downstream on this primary network, `downstream_skip`)
/// is passed over. `read_mac` reads a candidate's gateway MAC (in a scan it may send the one
/// datagram to that gateway; in the place report it is passive); `read_neighbors` reads a
/// candidate's neighbor rows passively, at most once per candidate (for the proof, and for the
/// question's `main_router_seen`). Neither is called away from a proven home, and nothing is read
/// after the first linked candidate.
pub fn plan_secondary(
    ctx: &LinkContext,
    primary: &ActiveAdapter,
    others: &[ActiveAdapter],
    skip_gateway: Option<MacAddr>,
    mut read_mac: impl FnMut(&ActiveAdapter) -> Option<MacAddr>,
    mut read_neighbors: impl FnMut(&ActiveAdapter) -> Vec<Neighbor>,
) -> SecondPlan {
    let mut plan = SecondPlan::default();
    if ctx.place != Place::Home || ctx.graced {
        return plan;
    }
    for adapter in secondary_candidates(primary, others) {
        let Some(gateway_ip) = adapter.gateway else { continue };
        let gateway_mac = read_mac(adapter);
        if gateway_mac.is_some() && gateway_mac == skip_gateway {
            continue;
        }
        let mut rows: Option<Vec<Neighbor>> = None;
        let decision = second_network_decision(ctx, gateway_ip, gateway_mac, || {
            rows.get_or_insert_with(|| read_neighbors(adapter)).clone()
        });
        match decision {
            SecondDecision::Linked(link) => {
                plan.linked = Some(PlannedSecondary { adapter: adapter.clone(), gateway_mac, link });
                plan.ask = None;
                return plan;
            }
            SecondDecision::Ask => {
                if let (None, Some(mac)) = (&plan.ask, gateway_mac) {
                    let main_router_seen = ctx.main_router.is_some_and(|main| {
                        rows.get_or_insert_with(|| read_neighbors(adapter)).iter().any(|n| n.mac == main)
                    });
                    let router_forgotten = router_forgotten(ctx.forgotten, Some(mac));
                    plan.ask = Some(SecondAsk { adapter: adapter.clone(), gateway_mac: mac, main_router_seen, router_forgotten });
                }
            }
            SecondDecision::Ignore => {}
        }
    }
    plan
}

/// The answer to the second-network question is accepted only for the question pending right
/// now (`pending`, from a fresh `plan_secondary`): `gateway_mac` must parse and be its gateway's
/// MAC (compared without case); otherwise `"NETWORK_CHANGED"` and nothing is written.
pub fn check_second_answer(pending: Option<&SecondAsk>, gateway_mac: &str) -> Result<MacAddr, &'static str> {
    let given: MacAddr = gateway_mac.parse().map_err(|_| NETWORK_CHANGED)?;
    match pending {
        Some(p) if p.gateway_mac == given => Ok(given),
        _ => Err(NETWORK_CHANGED),
    }
}

/// One device list from the two networks' lists. `primary` is the primary network's list
/// (this PC first, the main router flagged `is_gateway`); `upstream` the upstream network's (its
/// router flagged `is_upstream_router`); `pc_macs` every adapter MAC of this PC (uppercase).
/// - a MAC of any adapter of this PC is never a device row, except this PC's own row;
/// - a MAC on both networks keeps its primary row; when that row is the main router, it gets
///   `upstream_ip`, its address on the upstream network;
/// - every other upstream device is added as it is (network 1).
pub fn merge_seen(primary: Vec<SeenDevice>, upstream: Vec<SeenDevice>, pc_macs: &[String]) -> Vec<SeenDevice> {
    let is_pc = |mac: &str| pc_macs.iter().any(|m| m.eq_ignore_ascii_case(mac));
    let mut merged: Vec<SeenDevice> = primary.into_iter().filter(|d| d.is_this_pc || !is_pc(&d.mac)).collect();
    for d in upstream {
        if is_pc(&d.mac) {
            continue;
        }
        if let Some(row) = merged.iter_mut().find(|r| r.mac.eq_ignore_ascii_case(&d.mac)) {
            if row.is_gateway && row.upstream_ip.is_none() {
                row.upstream_ip = Some(d.ip);
            }
            continue;
        }
        merged.push(d);
    }
    merged
}

/// The re-check of the second network just before the scan writes: it is still the same network
/// when the adapter is still there (`now`, found by interface index) with the same address,
/// prefix and gateway IP, and, when the gateway MAC was read at the start, the same MAC now.
pub fn secondary_unchanged(
    start: &ActiveAdapter,
    start_mac: Option<MacAddr>,
    now: Option<&ActiveAdapter>,
    now_mac: Option<MacAddr>,
) -> bool {
    let Some(now) = now else {
        return false;
    };
    let same_addresses =
        now.local_ip == start.local_ip && now.prefix_len == start.prefix_len && now.gateway == start.gateway;
    same_addresses && start_mac.is_none_or(|m| now_mac == Some(m))
}

/// The networks a home scan covered: the primary network's key and, when one was included, the
/// second network's adapter and gateway as they were when the scan wrote (memory only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedHome {
    pub primary_key: String,
    pub secondary: Option<ScannedSecondary>,
}

/// The second network of a home scan: its adapter (interface index, this PC's address and
/// prefix) and its gateway (the upstream router).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedSecondary {
    pub if_index: u32,
    pub local_ip: Ipv4Addr,
    pub prefix_len: u8,
    pub gateway_ip: Option<Ipv4Addr>,
    pub gateway_mac: Option<MacAddr>,
}

/// The second network of a home scan after the re-check: its adapter, its gateway MAC as read at
/// the start, its filtered neighbors and the router MAC to remember (linking case (b)).
#[derive(Debug, Clone)]
pub struct SecondaryInputs {
    pub adapter: ActiveAdapter,
    pub gateway_mac: Option<MacAddr>,
    pub neighbors: Vec<Neighbor>,
    pub add_home_router: Option<MacAddr>,
}

/// The planned second network with its rows of the neighbor table (`raw`, read once for both
/// networks): only that adapter's interface and subnet.
pub fn secondary_inputs(plan: PlannedSecondary, raw: Vec<RawNeighbor>) -> SecondaryInputs {
    let a = &plan.adapter;
    let neighbors = filter_neighbors(raw, a.if_index, a.local_ip, a.prefix_len);
    SecondaryInputs {
        neighbors,
        gateway_mac: plan.gateway_mac,
        add_home_router: plan.link.add_home_router,
        adapter: plan.adapter,
    }
}

/// The second network survives the re-check before writing only when `secondary_unchanged`
/// says so for the adapter found now (by interface index among `now_others`) and the gateway MAC
/// read now (`now_mac`); otherwise it is dropped and the scan writes the primary network alone.
pub fn confirm_secondary(
    secondary: Option<SecondaryInputs>,
    now_others: &[ActiveAdapter],
    now_mac: impl FnOnce(&ActiveAdapter) -> Option<MacAddr>,
) -> Option<SecondaryInputs> {
    let s = secondary?;
    let now = now_others.iter().find(|a| a.if_index == s.adapter.if_index);
    let mac = now.and_then(now_mac);
    secondary_unchanged(&s.adapter, s.gateway_mac, now, mac).then_some(s)
}

/// The second network as a home scan may write it, judged against the routers forgotten by the
/// time it writes (`forgotten`, read under the store lock): it is dropped (the primary network is
/// written alone) when its gateway MAC is forgotten, or when its gateway MAC is unreadable while
/// any router is forgotten (such a network was linked by proof, and cannot be told apart from the
/// forgotten one). A Forget made while the scan ran thus wins over the plan made before it.
pub fn drop_forgotten(secondary: Option<SecondaryInputs>, forgotten: &[String]) -> Option<SecondaryInputs> {
    let s = secondary?;
    let keep = match s.gateway_mac {
        Some(mac) => !listed(forgotten, mac),
        None => forgotten.is_empty(),
    };
    keep.then_some(s)
}

/// The Ping/Wake record of a home scan (`ScannedHome`) as it may be kept with `forgotten` the
/// routers forgotten now: none when its primary network's router (`primary_key`, compared without
/// case) is forgotten (as `forget_router` leaves it); without its second network when that
/// network's gateway MAC is forgotten, or unreadable while any router is forgotten (the rule of
/// `drop_forgotten`); otherwise unchanged.
pub fn unforgotten_record(record: ScannedHome, forgotten: &[String]) -> Option<ScannedHome> {
    if forgotten.iter().any(|f| f.eq_ignore_ascii_case(&record.primary_key)) {
        return None;
    }
    let secondary = record.secondary.filter(|s| match s.gateway_mac {
        Some(mac) => !listed(forgotten, mac),
        None => forgotten.is_empty(),
    });
    Some(ScannedHome { primary_key: record.primary_key, secondary })
}

/// A second network is behind the main router (downstream), not in front of it, when
/// its gateway's MAC (`gateway_mac`, as read at the start) is seen as a device on the primary
/// network in this scan (`primary`: the primary adapter's neighbor rows after the sweep), not
/// counting this PC's own MACs (`pc_macs`, compared without case). An unknown gateway MAC cannot
/// be judged: false.
pub fn secondary_is_downstream(gateway_mac: Option<MacAddr>, primary: &[Neighbor], pc_macs: &[String]) -> bool {
    let Some(gateway) = gateway_mac else {
        return false;
    };
    let text = gateway.to_string();
    if pc_macs.iter().any(|m| m.eq_ignore_ascii_case(&text)) {
        return false;
    }
    primary.iter().any(|n| n.mac == gateway)
}

/// The second network after the downstream check: a downstream one is dropped (not stored, not
/// shown, no home router added; the scan writes the primary network alone) and its gateway MAC is
/// returned so that later scans on this primary network do not sweep it again.
pub fn drop_downstream(
    secondary: Option<SecondaryInputs>,
    primary: &[Neighbor],
    pc_macs: &[String],
) -> (Option<SecondaryInputs>, Option<MacAddr>) {
    match secondary {
        Some(s) if secondary_is_downstream(s.gateway_mac, primary, pc_macs) => (None, s.gateway_mac),
        other => (other, None),
    }
}

/// A second network found downstream (`drop_downstream`): its gateway MAC and the primary network
/// key it was found on. Memory only, for the rest of the run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownstreamSecondary {
    pub primary_key: String,
    pub gateway_mac: MacAddr,
}

/// The gateway MAC `plan_secondary` skips on the primary network `key`: the remembered downstream
/// router when it was found on the same primary network; on another one it is asked again.
pub fn downstream_skip(memo: Option<&DownstreamSecondary>, key: &str) -> Option<MacAddr> {
    memo.filter(|m| m.primary_key.eq_ignore_ascii_case(key)).map(|m| m.gateway_mac)
}

/// The networks a finished home scan covered, kept in memory for Ping and Wake.
pub fn scanned_home(key: &str, secondary: Option<&SecondaryInputs>) -> ScannedHome {
    ScannedHome {
        primary_key: key.to_string(),
        secondary: secondary.map(|s| ScannedSecondary {
            if_index: s.adapter.if_index,
            local_ip: s.adapter.local_ip,
            prefix_len: s.adapter.prefix_len,
            gateway_ip: s.adapter.gateway,
            gateway_mac: s.gateway_mac,
        }),
    }
}

/// A scanned home network Ping and Wake may use: this PC's address and prefix on it (the adapter
/// the packets leave through) and its gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ActionNet {
    pub local_ip: Ipv4Addr,
    pub prefix_len: u8,
    pub gateway: Option<Ipv4Addr>,
}

/// True when the gateway MAC read now matches the one recorded at scan time; nothing recorded →
/// nothing to compare. A recorded MAC that is not readable now does not match.
pub fn same_gateway_mac(recorded: Option<MacAddr>, now: Option<MacAddr>) -> bool {
    recorded.is_none_or(|m| now == Some(m))
}

/// The home networks an action may use now: the primary adapter's network, plus the second
/// network of the last home scan when that scan was made on this primary network (`key`), its
/// adapter is still there unchanged (same interface index, address, prefix and gateway) and, when
/// the scan recorded its gateway MAC, `read_mac(if_index, gateway)` (a passive read of that
/// adapter's neighbor rows) shows the same MAC now (`same_gateway_mac`). `read_mac` is called at
/// most once, only for such a secondary.
pub fn action_networks(
    primary: &ActiveAdapter,
    key: &str,
    others: &[ActiveAdapter],
    scanned: Option<&ScannedHome>,
    read_mac: impl FnOnce(u32, Ipv4Addr) -> Option<MacAddr>,
) -> Vec<ActionNet> {
    let mut nets = vec![ActionNet { local_ip: primary.local_ip, prefix_len: primary.prefix_len, gateway: primary.gateway }];
    let second = scanned
        .filter(|h| h.primary_key.eq_ignore_ascii_case(key))
        .and_then(|h| h.secondary.as_ref())
        .filter(|s| {
            others.iter().any(|a| {
                a.if_index == s.if_index
                    && a.local_ip == s.local_ip
                    && a.prefix_len == s.prefix_len
                    && a.gateway == s.gateway_ip
            })
        });
    let second = second.filter(|s| match (s.gateway_mac, s.gateway_ip) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(_), Some(gateway)) => same_gateway_mac(s.gateway_mac, read_mac(s.if_index, gateway)),
    });
    if let Some(s) = second {
        nets.push(ActionNet { local_ip: s.local_ip, prefix_len: s.prefix_len, gateway: s.gateway_ip });
    }
    nets
}

/// The first of `nets` whose subnet holds `ip`.
pub fn network_for(ip: Ipv4Addr, nets: &[ActionNet]) -> Option<&ActionNet> {
    nets.iter().find(|n| in_subnet(ip, n.local_ip, n.prefix_len))
}

/// True when two adapters' subnets overlap: equal, or one contains the other.
fn subnets_overlap(a: &ActiveAdapter, b: &ActiveAdapter) -> bool {
    let shorter = a.prefix_len.min(b.prefix_len);
    subnet_of(a.local_ip, shorter) == subnet_of(b.local_ip, shorter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ConnectionKind, HostInfo};

    const MAIN: &str = "A8:00:00:00:00:01"; // the main router (primary gateway)
    const ISP: &str = "A8:00:00:00:01:01"; // the ISP router (upstream gateway)
    const PC_CABLE: &str = "A8:00:00:00:00:20";
    const PC_WIFI: &str = "A8:00:00:00:01:30";

    fn mac(s: &str) -> MacAddr {
        s.parse().unwrap()
    }
    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }
    fn routers(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn adapter(if_index: u32, local: &str, prefix: u8, gateway: Option<&str>, m: &str) -> ActiveAdapter {
        ActiveAdapter {
            if_index,
            mac: mac(m),
            local_ip: ip(local),
            prefix_len: prefix,
            gateway: gateway.map(ip),
            info: HostInfo {
                local_ip: local.into(),
                prefix_len: prefix,
                gateway_ip: gateway.map(str::to_string),
                dns_servers: vec![],
                connection: ConnectionKind::Wifi,
                link_speed_mbps: None,
                ipv6_enabled: false,
                second_adapter: None,
            },
        }
    }

    // ---- the linking rule ----

    fn ctx<'a>(home_routers: &'a [String], hop: Option<&str>, declined: &'a [MacAddr]) -> LinkContext<'a> {
        LinkContext {
            place: Place::Home,
            graced: false,
            main_router: Some(mac(MAIN)),
            home_routers,
            upstream_hop: hop.map(ip),
            declined,
            forgotten: &[],
        }
    }

    fn nb_list(list: &[(&str, &str)]) -> Vec<Neighbor> {
        list.iter().map(|(i, m)| Neighbor { ip: ip(i), mac: mac(m) }).collect()
    }

    /// The second adapter's neighbor rows on the ISP router's network: the ISP router and the
    /// main router's upstream side (the proof).
    fn upstream_rows() -> Vec<Neighbor> {
        nb_list(&[("192.168.1.1", ISP), ("192.168.1.20", MAIN)])
    }

    fn no_read() -> Vec<Neighbor> {
        panic!("the neighbor rows are not read here")
    }

    fn linked(reason: LinkReason, add: Option<&str>) -> SecondDecision {
        SecondDecision::Linked(Link { reason, add_home_router: add.map(mac) })
    }

    #[test]
    fn a_gateway_already_a_home_router_is_linked() {
        let home = routers(&[MAIN, ISP]);
        let d = second_network_decision(&ctx(&home, None, &[]), ip("192.168.1.1"), Some(mac(ISP)), no_read);
        assert_eq!(d, linked(LinkReason::HomeRouter, None));
        // MACs compare without case; a matching hop changes nothing then; a "No" cannot apply
        let lower = routers(&[MAIN, &ISP.to_lowercase()]);
        let declined = [mac(ISP)];
        let d = second_network_decision(&ctx(&lower, Some("192.168.1.1"), &declined), ip("192.168.1.1"), Some(mac(ISP)), no_read);
        assert_eq!(d, linked(LinkReason::HomeRouter, None));
    }

    #[test]
    fn the_hop_with_the_main_router_seen_is_proof_and_its_mac_becomes_a_home_router() {
        let home = routers(&[MAIN]);
        let d = second_network_decision(&ctx(&home, Some("192.168.1.1"), &[]), ip("192.168.1.1"), Some(mac(ISP)), upstream_rows);
        assert_eq!(d, linked(LinkReason::Proof, Some(ISP)));
    }

    #[test]
    fn an_ip_match_alone_never_links_it_asks() {
        // an IP match alone is no proof: the gateway IP is the hop, but the main router is not seen there
        let home = routers(&[MAIN]);
        let c = ctx(&home, Some("192.168.1.1"), &[]);
        let strangers = || nb_list(&[("192.168.1.1", ISP), ("192.168.1.9", "A8:00:00:00:01:09")]);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), strangers), SecondDecision::Ask);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), Vec::new), SecondDecision::Ask);
    }

    #[test]
    fn only_the_current_main_router_is_proof() {
        // another remembered home router seen on that network does not count
        const OLD_HOME: &str = "A8:00:00:00:03:01";
        let home = routers(&[OLD_HOME, MAIN]);
        let c = ctx(&home, Some("192.168.1.1"), &[]);
        let rows = || nb_list(&[("192.168.1.1", ISP), ("192.168.1.20", OLD_HOME)]);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), rows), SecondDecision::Ask);
        // without a known main router there is no proof
        let mut c = c;
        c.main_router = None;
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), upstream_rows), SecondDecision::Ask);
    }

    #[test]
    fn an_unrelated_network_is_ignored_without_reading_its_rows() {
        // another gateway IP than the hop, a MAC that is no home router
        let home = routers(&[MAIN]);
        assert_eq!(
            second_network_decision(&ctx(&home, Some("192.168.1.1"), &[]), ip("10.0.0.1"), Some(mac(ISP)), no_read),
            SecondDecision::Ignore
        );
        assert_eq!(second_network_decision(&ctx(&home, None, &[]), ip("10.0.0.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore);
        assert_eq!(second_network_decision(&ctx(&[], None, &[]), ip("10.0.0.1"), None, no_read), SecondDecision::Ignore);
        // no probe result: even the main router seen there does not link (no hop to match)
        assert_eq!(second_network_decision(&ctx(&home, None, &[]), ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore);
    }

    #[test]
    fn nothing_is_linked_or_asked_away_from_a_proven_home() {
        let home = routers(&[MAIN, ISP]);
        for place in [Place::Outside, Place::Unknown] {
            let mut c = ctx(&home, Some("192.168.1.1"), &[]);
            c.place = place;
            assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore, "{place:?}");
        }
        // home kept only by grace: neither rule (a) nor (b), no question
        let mut c = ctx(&home, Some("192.168.1.1"), &[]);
        c.graced = true;
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore);
        let only_main = routers(&[MAIN]);
        let mut c = ctx(&only_main, Some("192.168.1.1"), &[]);
        c.graced = true;
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore);
    }

    #[test]
    fn an_unknown_gateway_mac_is_linked_only_by_proof_adds_nothing_and_is_never_asked_about() {
        // (a) needs a readable MAC
        let home = routers(&[MAIN, ISP]);
        assert_eq!(second_network_decision(&ctx(&home, None, &[]), ip("192.168.1.1"), None, no_read), SecondDecision::Ignore);
        // (b) with proof: linked, nothing to remember
        let only_main = routers(&[MAIN]);
        let c = ctx(&only_main, Some("192.168.1.1"), &[]);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), None, upstream_rows), linked(LinkReason::Proof, None));
        // without proof: no question (its MAC cannot be named), ignored
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), None, Vec::new), SecondDecision::Ignore);
    }

    #[test]
    fn a_network_declined_this_run_is_ignored_without_reading_its_rows() {
        let home = routers(&[MAIN]);
        let declined = [mac(ISP)];
        let c = ctx(&home, Some("192.168.1.1"), &declined);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore);
        // another network's "No" changes nothing here
        let other = [mac("A8:00:00:00:09:01")];
        let c = ctx(&home, Some("192.168.1.1"), &other);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), Vec::new), SecondDecision::Ask);
    }

    // ---- a forgotten router ----

    #[test]
    fn a_forgotten_router_with_the_proof_is_asked_about_not_linked() {
        let home = routers(&[MAIN]);
        let forgotten = routers(&[ISP]);
        let c = LinkContext { forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), upstream_rows), SecondDecision::Ask);
        // compared without case
        let lower = routers(&[&ISP.to_lowercase()]);
        let c = LinkContext { forgotten: &lower, ..ctx(&home, Some("192.168.1.1"), &[]) };
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), upstream_rows), SecondDecision::Ask);
    }

    #[test]
    fn a_forgotten_router_is_asked_about_whatever_the_hop() {
        let home = routers(&[MAIN]);
        let forgotten = routers(&[ISP]);
        // the hop is another router, or the probe found nothing: still the question
        for hop in [Some("192.168.1.254"), None] {
            let c = LinkContext { forgotten: &forgotten, ..ctx(&home, hop, &[]) };
            assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), upstream_rows), SecondDecision::Ask, "{hop:?}");
            assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), Vec::new), SecondDecision::Ask, "{hop:?}");
        }
    }

    #[test]
    fn a_forgotten_router_the_owner_declined_this_run_is_ignored() {
        let home = routers(&[MAIN]);
        let forgotten = routers(&[ISP]);
        let declined = [mac(ISP)];
        for hop in [Some("192.168.1.1"), None] {
            let c = LinkContext { forgotten: &forgotten, ..ctx(&home, hop, &declined) };
            assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore, "{hop:?}");
        }
    }

    #[test]
    fn a_forgotten_router_away_from_a_proven_home_is_ignored() {
        let home = routers(&[MAIN]);
        let forgotten = routers(&[ISP]);
        for (place, graced) in [(Place::Outside, false), (Place::Unknown, false), (Place::Home, true)] {
            let c = LinkContext { place, graced, forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
            assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), no_read), SecondDecision::Ignore, "{place:?}");
        }
    }

    #[test]
    fn while_a_router_is_forgotten_a_proof_with_an_unreadable_gateway_mac_is_not_taken() {
        let home = routers(&[MAIN]);
        // the forgotten router may be this very network: it cannot be told apart
        let forgotten = routers(&["A8:00:00:00:05:01"]);
        let c = LinkContext { forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), None, upstream_rows), SecondDecision::Ignore);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), None, Vec::new), SecondDecision::Ignore);
        // a readable MAC that is not forgotten: the proof links as before
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), Some(mac(ISP)), upstream_rows), linked(LinkReason::Proof, Some(ISP)));
        // with an empty forgotten list nothing changes: linked by proof, nothing to remember
        let c = ctx(&home, Some("192.168.1.1"), &[]);
        assert_eq!(second_network_decision(&c, ip("192.168.1.1"), None, upstream_rows), linked(LinkReason::Proof, None));
    }

    #[test]
    fn the_question_about_a_forgotten_router_says_whether_the_main_router_is_seen_there() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home = routers(&[MAIN]);
        let forgotten = routers(&[ISP]);
        let c = LinkContext { forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
        let plan = plan_secondary(&c, &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), |_| upstream_rows());
        assert_eq!(
            plan,
            SecondPlan {
                linked: None,
                ask: Some(SecondAsk { adapter: wifi.clone(), gateway_mac: mac(ISP), main_router_seen: true, router_forgotten: true }),
            }
        );
        // not seen there (and no hop at all): asked, not seen
        let c = LinkContext { forgotten: &forgotten, ..ctx(&home, None, &[]) };
        let plan = plan_secondary(&c, &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), |_| nb_list(&[("192.168.1.1", ISP)]));
        assert_eq!(plan.ask.map(|a| a.main_router_seen), Some(false));
        // a question about a router that is not forgotten: the main router is never seen there
        let c = ctx(&home, Some("192.168.1.1"), &[]);
        let plan = plan_secondary(&c, &primary(), &[wifi], None, |_| Some(mac(ISP)), |_| nb_list(&[("192.168.1.1", ISP)]));
        assert_eq!(plan.ask.map(|a| a.main_router_seen), Some(false));
    }

    #[test]
    fn whether_a_router_is_forgotten() {
        let forgotten = routers(&[&ISP.to_lowercase()]);
        assert!(router_forgotten(&forgotten, Some(mac(ISP))), "compared without case");
        assert!(!router_forgotten(&forgotten, Some(mac(MAIN))), "another router");
        assert!(!router_forgotten(&forgotten, None), "an unreadable MAC is never forgotten");
        assert!(!router_forgotten(&[], Some(mac(ISP))), "nothing forgotten");
    }

    #[test]
    fn the_question_says_whether_its_router_is_forgotten() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home = routers(&[MAIN]);
        let rows = |_: &ActiveAdapter| nb_list(&[("192.168.1.1", ISP)]);
        // forgotten (in another case): true
        let forgotten = routers(&[&ISP.to_lowercase()]);
        let c = LinkContext { forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
        let plan = plan_secondary(&c, &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), rows);
        assert_eq!(plan.ask.map(|a| a.router_forgotten), Some(true));
        // the hop without proof, another router forgotten: false
        let other = routers(&["A8:00:00:00:05:01"]);
        let c = LinkContext { forgotten: &other, ..ctx(&home, Some("192.168.1.1"), &[]) };
        let plan = plan_secondary(&c, &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), rows);
        assert_eq!(plan.ask.map(|a| a.router_forgotten), Some(false));
        // nothing forgotten: false
        let plan = plan_secondary(&ctx(&home, Some("192.168.1.1"), &[]), &primary(), &[wifi], None, |_| Some(mac(ISP)), rows);
        assert_eq!(plan.ask.map(|a| a.router_forgotten), Some(false));
    }

    #[test]
    fn a_second_network_whose_router_was_forgotten_meanwhile_is_not_written() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let inputs = |gateway_mac: Option<&str>| SecondaryInputs {
            adapter: wifi.clone(),
            gateway_mac: gateway_mac.map(mac),
            neighbors: upstream_rows(),
            add_home_router: gateway_mac.map(mac),
        };
        let keep = |s: Option<SecondaryInputs>| s.map(|s| s.gateway_mac);
        // nothing forgotten: kept, readable MAC or not
        assert_eq!(keep(drop_forgotten(Some(inputs(Some(ISP))), &[])), Some(Some(mac(ISP))));
        assert_eq!(keep(drop_forgotten(Some(inputs(None)), &[])), Some(None));
        // its router forgotten (any case): dropped
        assert_eq!(keep(drop_forgotten(Some(inputs(Some(ISP))), &routers(&[ISP]))), None);
        assert_eq!(keep(drop_forgotten(Some(inputs(Some(ISP))), &routers(&[&ISP.to_lowercase()]))), None);
        // another router forgotten: a readable MAC is kept, an unreadable one is dropped (it cannot be
        // told apart from the forgotten one)
        let other = routers(&["A8:00:00:00:05:01"]);
        assert_eq!(keep(drop_forgotten(Some(inputs(Some(ISP))), &other)), Some(Some(mac(ISP))));
        assert_eq!(keep(drop_forgotten(Some(inputs(None)), &other)), None);
        assert_eq!(keep(drop_forgotten(None, &other)), None);
    }

    #[test]
    fn the_ping_wake_record_keeps_only_what_is_not_forgotten() {
        let record = |second: Option<Option<&str>>| ScannedHome {
            primary_key: MAIN.to_string(),
            secondary: second.map(|gw| ScannedSecondary {
                if_index: 18,
                local_ip: ip("192.168.1.30"),
                prefix_len: 24,
                gateway_ip: Some(ip("192.168.1.1")),
                gateway_mac: gw.map(mac),
            }),
        };
        // nothing forgotten: unchanged, readable MAC or not
        assert_eq!(unforgotten_record(record(Some(Some(ISP))), &[]), Some(record(Some(Some(ISP)))));
        assert_eq!(unforgotten_record(record(Some(None)), &[]), Some(record(Some(None))));
        // the second network's router forgotten (any case): the second network goes
        assert_eq!(unforgotten_record(record(Some(Some(ISP))), &routers(&[ISP])), Some(record(None)));
        assert_eq!(unforgotten_record(record(Some(Some(ISP))), &routers(&[&ISP.to_lowercase()])), Some(record(None)));
        // another router forgotten: a readable second network stays, an unreadable one goes (it cannot
        // be told apart from the forgotten one)
        let other = routers(&["A8:00:00:00:05:01"]);
        assert_eq!(unforgotten_record(record(Some(Some(ISP))), &other), Some(record(Some(Some(ISP)))));
        assert_eq!(unforgotten_record(record(Some(None)), &other), Some(record(None)));
        // the main router forgotten (any case): no record
        assert_eq!(unforgotten_record(record(Some(Some(ISP))), &routers(&[&MAIN.to_lowercase()])), None);
        assert_eq!(unforgotten_record(record(None), &routers(&[MAIN])), None);
    }

    #[test]
    fn the_neighbor_rows_of_a_candidate_are_read_at_most_once() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home = routers(&[MAIN]);
        for forgotten in [routers(&[ISP]), routers(&[])] {
            let c = LinkContext { forgotten: &forgotten, ..ctx(&home, Some("192.168.1.1"), &[]) };
            let mut reads = 0;
            let plan = plan_secondary(&c, &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), |_| {
                reads += 1;
                nb_list(&[("192.168.1.1", ISP)])
            });
            assert!(plan.ask.is_some());
            assert_eq!(reads, 1, "{forgotten:?}");
        }
    }

    // ---- which adapter is the second network ----

    fn primary() -> ActiveAdapter {
        let mut a = adapter(15, "192.168.50.20", 24, Some("192.168.50.1"), PC_CABLE);
        a.info.connection = ConnectionKind::Wired;
        a
    }

    /// Every candidate's neighbor rows: the main router is seen on interface 18 only.
    fn rows_of(a: &ActiveAdapter) -> Vec<Neighbor> {
        if a.if_index == 18 { upstream_rows() } else { vec![] }
    }

    #[test]
    fn candidates_skip_the_primarys_subnet_and_adapters_without_a_gateway() {
        let others = vec![
            adapter(30, "192.168.50.77", 24, Some("192.168.50.1"), "A8:00:00:00:00:30"), // same subnet
            adapter(31, "10.9.0.5", 24, None, "A8:00:00:00:00:31"),                         // no gateway
            adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI),
            adapter(15, "172.16.0.9", 24, Some("172.16.0.1"), PC_CABLE), // the primary itself
            adapter(40, "10.8.0.2", 24, Some("10.8.0.1"), "A8:00:00:00:00:40"),
        ];
        let got: Vec<u32> = secondary_candidates(&primary(), &others).iter().map(|a| a.if_index).collect();
        assert_eq!(got, vec![18, 40], "metric order is kept");
    }

    #[test]
    fn candidates_overlapping_the_primarys_subnet_are_skipped() {
        let others = vec![
            adapter(30, "192.168.0.9", 16, Some("192.168.0.1"), "A8:00:00:00:00:30"), // contains 192.168.50.0/24
            adapter(31, "192.168.50.150", 25, Some("192.168.50.129"), "A8:00:00:00:00:31"), // inside it
            adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI),
        ];
        let got: Vec<u32> = secondary_candidates(&primary(), &others).iter().map(|a| a.if_index).collect();
        assert_eq!(got, vec![18]);
        // a primary /16 holding the second adapter's /24
        let wide = adapter(15, "192.168.50.20", 16, Some("192.168.50.1"), PC_CABLE);
        let wifi = vec![adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI)];
        assert!(secondary_candidates(&wide, &wifi).is_empty());
        // neighbouring subnets do not overlap
        let next = vec![adapter(18, "192.168.51.30", 24, Some("192.168.51.1"), PC_WIFI)];
        assert_eq!(secondary_candidates(&primary(), &next).len(), 1);
    }

    #[test]
    fn the_first_linked_candidate_is_the_one_second_network() {
        let vpn = adapter(40, "10.8.0.2", 24, Some("10.8.0.1"), "A8:00:00:00:00:40");
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let other_linked = adapter(50, "192.168.7.4", 24, Some("192.168.7.1"), "A8:00:00:00:00:50");
        let others = vec![vpn, wifi.clone(), other_linked];
        let home = routers(&[MAIN, "A8:00:00:00:07:01"]);
        let mut asked = Vec::new();
        let plan = plan_secondary(
            &ctx(&home, Some("192.168.1.1"), &[]),
            &primary(),
            &others,
            None,
            |a| {
                asked.push(a.if_index);
                match a.if_index {
                    40 => Some(mac("A8:00:00:00:08:01")),
                    18 => Some(mac(ISP)),
                    _ => Some(mac("A8:00:00:00:07:01")), // a home router too, but only one second network
                }
            },
            rows_of,
        );
        assert_eq!(
            plan,
            SecondPlan {
                linked: Some(PlannedSecondary {
                    adapter: wifi,
                    gateway_mac: Some(mac(ISP)),
                    link: Link { reason: LinkReason::Proof, add_home_router: Some(mac(ISP)) },
                }),
                ask: None,
            }
        );
        assert_eq!(asked, vec![40, 18], "stops at the first linked candidate");
    }

    #[test]
    fn the_hop_without_proof_is_asked_about_and_not_scanned() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home = routers(&[MAIN]);
        let plan = plan_secondary(&ctx(&home, Some("192.168.1.1"), &[]), &primary(), &[wifi.clone()], None, |_| Some(mac(ISP)), |_| {
            nb_list(&[("192.168.1.1", ISP)])
        });
        assert_eq!(
            plan,
            SecondPlan {
                linked: None,
                ask: Some(SecondAsk { adapter: wifi.clone(), gateway_mac: mac(ISP), main_router_seen: false, router_forgotten: false }),
            }
        );
        // once the owner said No: neither
        let declined = [mac(ISP)];
        let plan = plan_secondary(&ctx(&home, Some("192.168.1.1"), &declined), &primary(), &[wifi], None, |_| Some(mac(ISP)), |_| {
            panic!("a declined network's rows are not read")
        });
        assert_eq!(plan, SecondPlan::default());
    }

    #[test]
    fn a_linked_candidate_wins_over_an_earlier_question() {
        let asked_about = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home_lan = adapter(50, "192.168.7.4", 24, Some("192.168.7.1"), "A8:00:00:00:00:50");
        let home = routers(&[MAIN, "A8:00:00:00:07:01"]);
        let plan = plan_secondary(
            &ctx(&home, Some("192.168.1.1"), &[]),
            &primary(),
            &[asked_about.clone(), home_lan.clone()],
            None,
            |a| Some(if a.if_index == 18 { mac(ISP) } else { mac("A8:00:00:00:07:01") }),
            |_| vec![],
        );
        assert_eq!(plan.linked.map(|p| p.adapter), Some(home_lan));
        assert_eq!(plan.ask, None, "no question while a second network is linked");
        // two candidates to ask about: the first one is asked
        let second = adapter(60, "10.6.0.4", 24, Some("192.168.1.1"), "A8:00:00:00:00:60");
        let plan = plan_secondary(
            &ctx(&home, Some("192.168.1.1"), &[]),
            &primary(),
            &[asked_about.clone(), second],
            None,
            |_| Some(mac(ISP)),
            |_| vec![],
        );
        assert_eq!(plan.ask.map(|a| a.adapter), Some(asked_about));
    }

    #[test]
    fn an_unrelated_second_adapter_gives_no_second_network() {
        let others = vec![adapter(18, "10.0.0.37", 24, Some("10.0.0.1"), PC_WIFI)];
        let home = routers(&[MAIN]);
        let plan =
            plan_secondary(&ctx(&home, Some("192.168.1.1"), &[]), &primary(), &others, None, |_| Some(mac("A8:00:00:00:09:01")), rows_of);
        assert_eq!(plan, SecondPlan::default());
    }

    #[test]
    fn away_from_home_no_gateway_is_even_asked() {
        let others = vec![adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI)];
        let home = routers(&[ISP]);
        for (place, graced) in [(Place::Outside, false), (Place::Unknown, false), (Place::Home, true)] {
            let mut asked = 0;
            let mut c = ctx(&home, Some("192.168.1.1"), &[]);
            c.place = place;
            c.graced = graced;
            let plan = plan_secondary(
                &c,
                &primary(),
                &others,
                None,
                |_| {
                    asked += 1;
                    Some(mac(ISP))
                },
                |_| panic!("no rows are read away from a proven home"),
            );
            assert_eq!(plan, SecondPlan::default(), "{place:?} {graced}");
            assert_eq!(asked, 0, "{place:?} {graced}: nothing is sent to a second network away from a proven home");
        }
    }

    #[test]
    fn a_same_subnet_second_adapter_is_the_same_network_and_ignored() {
        let others = vec![adapter(18, "192.168.50.77", 24, Some("192.168.50.1"), PC_WIFI)];
        let home = routers(&[MAIN]);
        let plan = plan_secondary(&ctx(&home, None, &[]), &primary(), &others, None, |_| Some(mac(MAIN)), rows_of);
        assert_eq!(plan, SecondPlan::default());
    }

    // ---- the answer to the second-network question ----

    #[test]
    fn only_the_pending_question_can_be_answered() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let pending = SecondAsk { adapter: wifi, gateway_mac: mac(ISP), main_router_seen: false, router_forgotten: false };
        assert_eq!(check_second_answer(Some(&pending), ISP), Ok(mac(ISP)));
        assert_eq!(check_second_answer(Some(&pending), &ISP.to_lowercase()), Ok(mac(ISP)));
        assert_eq!(check_second_answer(Some(&pending), "A8:00:00:00:09:01"), Err("NETWORK_CHANGED"));
        assert_eq!(check_second_answer(Some(&pending), "not a mac"), Err("NETWORK_CHANGED"));
        assert_eq!(check_second_answer(None, ISP), Err("NETWORK_CHANGED"), "no question is pending");
    }

    // ---- merging the two lists ----

    fn seen(m: &str, ip: &str, network: u8) -> SeenDevice {
        SeenDevice {
            mac: m.into(),
            ip: ip.into(),
            vendor: None,
            randomized_mac: false,
            is_gateway: false,
            is_this_pc: false,
            network,
            upstream_ip: None,
            is_upstream_router: false,
        }
    }

    fn primary_list() -> Vec<SeenDevice> {
        let mut pc = seen(PC_CABLE, "192.168.50.20", 0);
        pc.is_this_pc = true;
        let mut main = seen(MAIN, "192.168.50.1", 0);
        main.is_gateway = true;
        vec![pc, main, seen("A8:00:00:00:00:07", "192.168.50.7", 0), seen("A8:00:00:00:00:44", "192.168.50.44", 0)]
    }

    fn upstream_list() -> Vec<SeenDevice> {
        let mut isp = seen(ISP, "192.168.1.1", 1);
        isp.is_upstream_router = true;
        vec![
            isp,
            seen(MAIN, "192.168.1.20", 1),                 // the main router's other side
            seen(PC_WIFI, "192.168.1.30", 1),              // this PC's Wi-Fi (never a row)
            seen("A8:00:00:00:00:44", "192.168.1.44", 1), // seen on both networks
            seen("A8:00:00:00:01:09", "192.168.1.9", 1),
        ]
    }

    fn pcs() -> Vec<String> {
        vec![PC_CABLE.to_string(), PC_WIFI.to_string()]
    }

    #[test]
    fn this_pc_is_one_row_on_the_primary_network() {
        let mut primary = primary_list();
        primary.push(seen(PC_WIFI, "192.168.50.99", 0)); // another adapter of this PC seen at home
        let merged = merge_seen(primary, upstream_list(), &pcs());
        let pc: Vec<&SeenDevice> = merged.iter().filter(|d| pcs().contains(&d.mac)).collect();
        assert_eq!(pc.len(), 1);
        assert!(pc[0].is_this_pc);
        assert_eq!((pc[0].ip.as_str(), pc[0].network), ("192.168.50.20", 0));
    }

    #[test]
    fn the_main_router_is_one_row_with_its_upstream_address() {
        let merged = merge_seen(primary_list(), upstream_list(), &pcs());
        let main: Vec<&SeenDevice> = merged.iter().filter(|d| d.mac == MAIN).collect();
        assert_eq!(main.len(), 1);
        assert!(main[0].is_gateway);
        assert!(!main[0].is_upstream_router);
        assert_eq!(main[0].ip, "192.168.50.1");
        assert_eq!(main[0].network, 0);
        assert_eq!(main[0].upstream_ip.as_deref(), Some("192.168.1.20"));
    }

    #[test]
    fn another_mac_on_both_networks_keeps_its_primary_row() {
        let merged = merge_seen(primary_list(), upstream_list(), &pcs());
        let both: Vec<&SeenDevice> = merged.iter().filter(|d| d.mac == "A8:00:00:00:00:44").collect();
        assert_eq!(both.len(), 1);
        assert_eq!((both[0].ip.as_str(), both[0].network), ("192.168.50.44", 0));
        assert_eq!(both[0].upstream_ip, None, "only the main router carries an upstream address");
    }

    #[test]
    fn upstream_devices_keep_their_network_and_the_isp_router_its_flag() {
        let merged = merge_seen(primary_list(), upstream_list(), &pcs());
        let isp = merged.iter().find(|d| d.mac == ISP).unwrap();
        assert!(isp.is_upstream_router);
        assert!(!isp.is_gateway);
        assert_eq!((isp.ip.as_str(), isp.network), ("192.168.1.1", 1));
        let other = merged.iter().find(|d| d.mac == "A8:00:00:00:01:09").unwrap();
        assert_eq!(other.network, 1);
        assert!(!other.is_upstream_router);
        let macs: Vec<&str> = merged.iter().map(|d| d.mac.as_str()).collect();
        assert_eq!(
            macs,
            [PC_CABLE, MAIN, "A8:00:00:00:00:07", "A8:00:00:00:00:44", ISP, "A8:00:00:00:01:09"],
            "primary rows first, then the upstream ones; one row per MAC"
        );
        assert_eq!(merged.iter().filter(|d| d.is_upstream_router).count(), 1);
        assert_eq!(merged.iter().filter(|d| d.is_gateway).count(), 1);
    }

    #[test]
    fn macs_compare_without_case() {
        let mut up = upstream_list();
        up[1].mac = MAIN.to_lowercase();
        up[2].mac = PC_WIFI.to_lowercase();
        let merged = merge_seen(primary_list(), up, &pcs());
        assert_eq!(merged.len(), 6);
        assert_eq!(merged.iter().find(|d| d.mac == MAIN).unwrap().upstream_ip.as_deref(), Some("192.168.1.20"));
    }

    #[test]
    fn without_an_upstream_list_the_primary_list_is_unchanged() {
        let merged = merge_seen(primary_list(), vec![], &pcs());
        let macs: Vec<&str> = merged.iter().map(|d| d.mac.as_str()).collect();
        assert_eq!(macs, [PC_CABLE, MAIN, "A8:00:00:00:00:07", "A8:00:00:00:00:44"]);
        assert!(merged.iter().all(|d| d.network == 0 && d.upstream_ip.is_none() && !d.is_upstream_router));
    }

    // ---- the re-check before writing ----

    #[test]
    fn the_second_network_is_dropped_when_it_changed_or_went_away() {
        let start = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let isp = Some(mac(ISP));
        assert!(secondary_unchanged(&start, isp, Some(&start.clone()), isp));
        // the MAC was not readable at the start: only the addresses are compared
        assert!(secondary_unchanged(&start, None, Some(&start.clone()), None));
        assert!(secondary_unchanged(&start, None, Some(&start.clone()), isp));

        let other_gateway = adapter(18, "192.168.1.30", 24, Some("192.168.1.254"), PC_WIFI);
        assert!(!secondary_unchanged(&start, isp, Some(&other_gateway), isp), "gateway IP changed");
        let no_gateway = adapter(18, "192.168.1.30", 24, None, PC_WIFI);
        assert!(!secondary_unchanged(&start, isp, Some(&no_gateway), isp), "gateway gone");
        assert!(!secondary_unchanged(&start, isp, Some(&start.clone()), Some(mac("A8:00:00:00:09:01"))), "MAC changed");
        assert!(!secondary_unchanged(&start, isp, Some(&start.clone()), None), "MAC no longer readable");
        assert!(!secondary_unchanged(&start, isp, None, None), "adapter gone");
        let other_subnet = adapter(18, "10.0.0.37", 24, Some("192.168.1.1"), PC_WIFI);
        assert!(!secondary_unchanged(&start, isp, Some(&other_subnet), isp), "address changed");
        let other_prefix = adapter(18, "192.168.1.30", 23, Some("192.168.1.1"), PC_WIFI);
        assert!(!secondary_unchanged(&start, isp, Some(&other_prefix), isp), "prefix changed");
    }

    // ---- the networks Ping and Wake may use ----


    fn scanned(key: &str, wifi: &ActiveAdapter) -> ScannedHome {
        ScannedHome {
            primary_key: key.into(),
            secondary: Some(ScannedSecondary {
                if_index: wifi.if_index,
                local_ip: wifi.local_ip,
                prefix_len: wifi.prefix_len,
                gateway_ip: wifi.gateway,
                gateway_mac: Some(mac(ISP)),
            }),
        }
    }

    fn net(local: &str, prefix: u8, gateway: &str) -> ActionNet {
        ActionNet { local_ip: ip(local), prefix_len: prefix, gateway: Some(ip(gateway)) }
    }

    #[test]
    fn actions_use_the_second_network_only_while_it_is_the_scanned_one() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let primary_net = net("192.168.50.20", 24, "192.168.50.1");
        let both = vec![primary_net, net("192.168.1.30", 24, "192.168.1.1")];
        let home = scanned(MAIN, &wifi);
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], Some(&home), |_, _| Some(mac(ISP))), both);
        assert_eq!(action_networks(&primary(), &MAIN.to_lowercase(), &[wifi.clone()], Some(&home), |_, _| Some(mac(ISP))), both);
        // no home scan yet, or one without a second network: the primary network alone
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], None, |_, _| Some(mac(ISP))), vec![primary_net]);
        let single = ScannedHome { primary_key: MAIN.into(), secondary: None };
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], Some(&single), |_, _| Some(mac(ISP))), vec![primary_net]);
        // a scan of another primary network, or the second adapter gone or changed
        assert_eq!(action_networks(&primary(), "A8:00:00:00:00:02", &[wifi.clone()], Some(&home), |_, _| Some(mac(ISP))), vec![primary_net]);
        assert_eq!(action_networks(&primary(), MAIN, &[], Some(&home), |_, _| Some(mac(ISP))), vec![primary_net]);
        let moved = adapter(18, "10.0.0.37", 24, Some("10.0.0.1"), PC_WIFI);
        assert_eq!(action_networks(&primary(), MAIN, &[moved], Some(&home), |_, _| Some(mac(ISP))), vec![primary_net]);
        let other_gateway = adapter(18, "192.168.1.30", 24, Some("192.168.1.254"), PC_WIFI);
        assert_eq!(action_networks(&primary(), MAIN, &[other_gateway], Some(&home), |_, _| Some(mac(ISP))), vec![primary_net]);
        let other_index = adapter(19, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        assert_eq!(action_networks(&primary(), MAIN, &[other_index], Some(&home), |_, _| Some(mac(ISP))), vec![primary_net]);
    }

    #[test]
    fn a_second_network_whose_router_changed_is_not_used_for_actions() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let home = scanned(MAIN, &wifi);
        let primary_net = net("192.168.50.20", 24, "192.168.50.1");
        let both = vec![primary_net, net("192.168.1.30", 24, "192.168.1.1")];
        // same subnet, gateway IP and address, but another router answers there now
        let mut asked = None;
        let got = action_networks(&primary(), MAIN, &[wifi.clone()], Some(&home), |i, g| {
            asked = Some((i, g));
            Some(mac("A8:00:00:00:09:01"))
        });
        assert_eq!(got, vec![primary_net]);
        assert_eq!(asked, Some((18, ip("192.168.1.1"))), "read on that adapter for that gateway");
        // not readable now → not usable
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], Some(&home), |_, _| None), vec![primary_net]);
        // the same router → usable
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], Some(&home), |_, _| Some(mac(ISP))), both);
        // no MAC was recorded at scan time (linked by proof with an unreadable MAC): addresses only
        let mut no_mac = home.clone();
        if let Some(sec) = no_mac.secondary.as_mut() {
            sec.gateway_mac = None;
        }
        assert_eq!(action_networks(&primary(), MAIN, &[wifi.clone()], Some(&no_mac), |_, _| None), both);
        // the reader is not even asked when there is no usable secondary
        let read = std::cell::Cell::new(false);
        action_networks(&primary(), MAIN, &[], Some(&home), |_, _| {
            read.set(true);
            None
        });
        assert!(!read.get());
    }

    #[test]
    fn the_gateway_mac_comparison() {
        let isp = Some(mac(ISP));
        assert!(same_gateway_mac(isp, isp));
        assert!(!same_gateway_mac(isp, Some(mac(MAIN))));
        assert!(!same_gateway_mac(isp, None));
        assert!(same_gateway_mac(None, None));
        assert!(same_gateway_mac(None, isp));
    }

    #[test]
    fn the_network_of_an_address_is_the_first_that_holds_it() {
        let nets = vec![net("192.168.50.20", 24, "192.168.50.1"), net("192.168.1.30", 24, "192.168.1.1")];
        assert_eq!(network_for(ip("192.168.50.7"), &nets), Some(&nets[0]));
        assert_eq!(network_for(ip("192.168.1.9"), &nets), Some(&nets[1]));
        assert_eq!(network_for(ip("10.0.0.9"), &nets), None);
        assert_eq!(network_for(ip("192.168.1.9"), &[]), None);
    }

    #[test]
    fn the_scanned_home_remembers_the_second_networks_adapter_and_gateway() {
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let s = SecondaryInputs { adapter: wifi, gateway_mac: Some(ISP.parse().unwrap()), neighbors: vec![], add_home_router: None };
        assert_eq!(
            scanned_home(MAIN, Some(&s)),
            ScannedHome {
                primary_key: MAIN.into(),
                secondary: Some(ScannedSecondary {
                    if_index: 18,
                    local_ip: "192.168.1.30".parse().unwrap(),
                    prefix_len: 24,
                    gateway_ip: Some("192.168.1.1".parse().unwrap()),
                    gateway_mac: Some(ISP.parse().unwrap()),
                }),
            }
        );
        assert_eq!(scanned_home(MAIN, None), ScannedHome { primary_key: MAIN.into(), secondary: None });
    }

    // ---- a second network behind the main router (downstream) ----

    fn nb(ip_text: &str, m: &str) -> Neighbor {
        Neighbor { ip: ip(ip_text), mac: mac(m) }
    }

    /// The primary network's neighbor rows: the main router, a device and this PC's other adapter.
    fn primary_rows() -> Vec<Neighbor> {
        vec![nb("192.168.50.1", MAIN), nb("192.168.50.7", "A8:00:00:00:00:07"), nb("192.168.50.99", PC_WIFI)]
    }

    #[test]
    fn a_second_gateway_seen_on_the_primary_network_is_downstream() {
        // upstream (the usual case): the ISP router is not a device of the primary network
        assert!(!secondary_is_downstream(Some(mac(ISP)), &primary_rows(), &pcs()));
        // reversed: the second network's router is a device on the primary network
        assert!(secondary_is_downstream(Some(mac("A8:00:00:00:00:07")), &primary_rows(), &pcs()));
        // the primary network's own gateway counts as seen there too
        assert!(secondary_is_downstream(Some(mac(MAIN)), &primary_rows(), &pcs()));
        // an unknown gateway MAC cannot be judged: kept as today
        assert!(!secondary_is_downstream(None, &primary_rows(), &pcs()));
        // this PC's own MACs are not devices of the primary network (compared without case)
        let lower: Vec<String> = pcs().iter().map(|m| m.to_lowercase()).collect();
        assert!(!secondary_is_downstream(Some(mac(PC_WIFI)), &primary_rows(), &lower));
        assert!(!secondary_is_downstream(Some(mac(ISP)), &[], &pcs()));
    }

    fn inputs_with_gateway(gateway_mac: Option<MacAddr>) -> SecondaryInputs {
        SecondaryInputs {
            adapter: adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI),
            gateway_mac,
            neighbors: vec![nb("192.168.1.9", "A8:00:00:00:01:09")],
            add_home_router: gateway_mac,
        }
    }

    #[test]
    fn a_downstream_second_network_is_dropped_and_its_router_returned() {
        let down = mac("A8:00:00:00:00:07");
        let (kept, found) = drop_downstream(Some(inputs_with_gateway(Some(down))), &primary_rows(), &pcs());
        assert!(kept.is_none());
        assert_eq!(found, Some(down));
        // upstream and unknown: kept, nothing to remember
        let (kept, found) = drop_downstream(Some(inputs_with_gateway(Some(mac(ISP)))), &primary_rows(), &pcs());
        assert_eq!(kept.map(|s| s.gateway_mac), Some(Some(mac(ISP))));
        assert_eq!(found, None);
        let (kept, found) = drop_downstream(Some(inputs_with_gateway(None)), &primary_rows(), &pcs());
        assert!(kept.is_some());
        assert_eq!(found, None);
        let (kept, found) = drop_downstream(None, &primary_rows(), &pcs());
        assert!(kept.is_none());
        assert_eq!(found, None);
    }

    #[test]
    fn a_dropped_second_network_gives_ping_and_wake_the_primary_network_alone() {
        let down = mac("A8:00:00:00:00:07");
        let (kept, _) = drop_downstream(Some(inputs_with_gateway(Some(down))), &primary_rows(), &pcs());
        let home = scanned_home(MAIN, kept.as_ref());
        assert_eq!(home.secondary, None);
        let wifi = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let nets = action_networks(&primary(), MAIN, &[wifi], Some(&home), |_, _| Some(down));
        assert_eq!(nets, vec![net("192.168.50.20", 24, "192.168.50.1")]);
        assert_eq!(network_for(ip("192.168.1.9"), &nets), None, "its addresses are in no usable network");
        assert_eq!(crate::ping::home_ping_target(ip("192.168.1.9"), &nets), Err("NOT_ALLOWED"));
        let target = mac("A8:00:00:00:01:09");
        let wake = crate::wol::wake_target(&target, &[mac(PC_CABLE)], &[mac(MAIN)], Some(ip("192.168.1.9")), &nets);
        assert_eq!(wake, Err("NOT_ALLOWED"));
    }

    #[test]
    fn a_downstream_router_is_skipped_only_on_the_primary_network_it_was_found_on() {
        let down = mac("A8:00:00:00:00:07");
        let memo = DownstreamSecondary { primary_key: MAIN.into(), gateway_mac: down };
        assert_eq!(downstream_skip(Some(&memo), MAIN), Some(down));
        assert_eq!(downstream_skip(Some(&memo), &MAIN.to_lowercase()), Some(down));
        assert_eq!(downstream_skip(Some(&memo), "A8:00:00:00:00:02"), None, "another primary network: asked again");
        assert_eq!(downstream_skip(None, MAIN), None);
    }

    #[test]
    fn the_plan_skips_a_candidate_whose_router_was_found_downstream() {
        let down = mac("A8:00:00:00:00:07");
        let lan = adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI);
        let next = adapter(50, "192.168.7.4", 24, Some("192.168.7.1"), "A8:00:00:00:00:50");
        let others = vec![lan.clone(), next.clone()];
        let read = |a: &ActiveAdapter| Some(if a.if_index == 18 { down } else { mac("A8:00:00:00:07:01") });
        let home = routers(&[MAIN, "A8:00:00:00:00:07", "A8:00:00:00:07:01"]);
        let c = ctx(&home, None, &[]);
        // skipped: the next linked candidate is the second network
        let plan = plan_secondary(&c, &primary(), &others, Some(down), read, rows_of);
        assert_eq!(plan.linked.map(|p| p.adapter), Some(next));
        // nothing to skip, or another MAC to skip: the first candidate as before
        let plan = plan_secondary(&c, &primary(), &others, None, read, rows_of);
        assert_eq!(plan.linked.map(|p| p.adapter), Some(lan.clone()));
        let plan = plan_secondary(&c, &primary(), &others, Some(mac(ISP)), read, rows_of);
        assert_eq!(plan.linked.map(|p| p.adapter), Some(lan));
        // an unreadable gateway MAC is never taken for the skipped one (linked here by proof)
        let unread = vec![adapter(18, "192.168.1.30", 24, Some("192.168.1.1"), PC_WIFI)];
        let only_main = routers(&[MAIN]);
        let plan = plan_secondary(&ctx(&only_main, Some("192.168.1.1"), &[]), &primary(), &unread, Some(down), |_| None, rows_of);
        assert!(plan.linked.is_some());
    }
}
