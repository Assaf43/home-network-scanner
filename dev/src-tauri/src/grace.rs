//! The grace rule: a home proven by its router's MAC stays home for a few checks while the
//! router does not answer. Pure code only; `network::current_network` applies it.

use std::net::Ipv4Addr;

use crate::model::Place;
use crate::network::{is_fallback_key, subnet_of};

/// How many consecutive checks without the gateway's MAC still count as home (a router may skip
/// an ARP answer now and then); the next miss makes the place `Unknown`.
pub const MISSES_BEFORE_UNKNOWN: u32 = 3;

/// Whether an evaluation of the place is a check that advances the miss count. Only the
/// `network_place` command (the UI's timer tick) advances it; every other command keeps it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissCount {
    Advance,
    Keep,
}

/// Where home was last proven by a gateway MAC read in this run: the network key (the router's
/// MAC) and the adapter's gateway IP and subnet at that moment. Memory only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HomeAnchor {
    pub key: String,
    pub gateway_ip: Ipv4Addr,
    pub network: Ipv4Addr,
    pub prefix_len: u8,
}

/// The grace state of this run (memory only, never stored): the last proven home and how many
/// checks in a row could not read the gateway's MAC since.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HomeGrace {
    pub anchor: Option<HomeAnchor>,
    pub misses: u32,
}

/// One reading of the current network before grace: the place `effective_place` decided, whether
/// the gateway's MAC was read, the network key and the adapter's gateway IP and subnet.
#[derive(Debug, Clone, Copy)]
pub struct Reading<'a> {
    pub place: Place,
    pub gateway_mac_read: bool,
    pub key: &'a str,
    pub gateway_ip: Option<Ipv4Addr>,
    pub local_ip: Ipv4Addr,
    pub prefix_len: u8,
}

/// The grace rule. Returns the remembered home key when the place stays `Home` by grace, `None`
/// when the reading's own place applies.
///
/// - A reading with the gateway's MAC resets the miss count; it becomes the new anchor when its
///   place is `Home` and clears the anchor otherwise (a readable stranger is `Unknown` at once).
/// - Without the MAC, grace applies only when the reading is `Unknown` (an Outside choice wins),
///   home was proven earlier in this run, and the gateway IP and the subnet are the anchor's; a
///   different gateway IP or subnet clears the anchor (`Unknown` at once).
/// - `MissCount::Advance` adds one miss; checks 1 to `MISSES_BEFORE_UNKNOWN` stay `Home`, the next
///   one is `Unknown`. `MissCount::Keep` evaluates with the current count and changes nothing.
pub fn apply_grace(grace: &mut HomeGrace, reading: Reading<'_>, count: MissCount) -> Option<String> {
    let (network, prefix_len) = subnet_of(reading.local_ip, reading.prefix_len);
    if reading.gateway_mac_read {
        grace.misses = 0;
        grace.anchor = match (reading.place, reading.gateway_ip) {
            (Place::Home, Some(gateway_ip)) => {
                Some(HomeAnchor { key: reading.key.to_string(), gateway_ip, network, prefix_len })
            }
            _ => None,
        };
        return None;
    }
    if reading.place != Place::Unknown {
        return None;
    }
    let anchor = grace.anchor.as_ref()?;
    let same_network =
        reading.gateway_ip == Some(anchor.gateway_ip) && anchor.network == network && anchor.prefix_len == prefix_len;
    if !same_network {
        grace.anchor = None;
        return None;
    }
    let misses = match count {
        MissCount::Advance => grace.misses.saturating_add(1),
        MissCount::Keep => grace.misses,
    };
    grace.misses = misses;
    (misses <= MISSES_BEFORE_UNKNOWN).then(|| anchor.key.clone())
}

/// Which in-memory Outside choice survives this reading. A network proven home by its router's
/// MAC (the MAC was read and the place is `Home`: the moment the grace anchor is set) cancels an
/// Outside answer given without a MAC (a fallback key `no-mac:…`), so a silent home router is not
/// taken for that Outside network again. A choice keyed by a router's MAC belongs to that router
/// and is kept; any other reading changes nothing.
pub fn surviving_outside_choice(choice: Option<&str>, place: Place, gateway_mac_read: bool) -> Option<String> {
    let proven_home = gateway_mac_read && place == Place::Home;
    choice.filter(|c| !(proven_home && is_fallback_key(c))).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::{effective_place, fallback_key, network_key};

    const GW: &str = "AA:AA:AA:00:00:01";
    const OTHER_GW: &str = "BB:BB:BB:00:00:02";
    const FALLBACK: &str = "no-mac:192.168.50.0/24";

    // ---- which Outside choice survives ----

    #[test]
    fn a_proven_home_cancels_an_outside_answer_given_without_a_mac() {
        assert_eq!(surviving_outside_choice(Some(FALLBACK), Place::Home, true), None);
        // another subnet's fallback answer is cancelled too: home is proven here and now
        assert_eq!(surviving_outside_choice(Some("no-mac:10.0.0.0/24"), Place::Home, true), None);
    }

    #[test]
    fn a_mac_keyed_outside_choice_belongs_to_its_router_and_stays() {
        assert_eq!(surviving_outside_choice(Some(OTHER_GW), Place::Home, true), Some(OTHER_GW.to_string()));
    }

    #[test]
    fn without_a_proven_home_the_choice_stays() {
        for (place, read) in [
            (Place::Home, false),
            (Place::Unknown, false),
            (Place::Outside, false),
            (Place::Unknown, true),
            (Place::Outside, true),
        ] {
            assert_eq!(surviving_outside_choice(Some(FALLBACK), place, read), Some(FALLBACK.to_string()), "{place:?} {read}");
            assert_eq!(surviving_outside_choice(Some(OTHER_GW), place, read), Some(OTHER_GW.to_string()), "{place:?} {read}");
        }
        assert_eq!(surviving_outside_choice(None, Place::Home, true), None);
    }

    /// One evaluation as `network::current_network` makes it (a tick: `MissCount::Advance`):
    /// the place, grace, then the Outside choice that survives. Returns the place used.
    fn evaluate(mac: Option<&str>, routers: &[String], choice: &mut Option<String>, grace: &mut HomeGrace) -> Place {
        let local: Ipv4Addr = "192.168.50.20".parse().unwrap();
        let key = network_key(mac, local, 24);
        let place = effective_place(mac, routers, choice.as_deref(), &fallback_key(local, 24));
        let reading = Reading {
            place,
            gateway_mac_read: mac.is_some(),
            key: &key,
            gateway_ip: Some("192.168.50.1".parse().unwrap()),
            local_ip: local,
            prefix_len: 24,
        };
        let home_key = apply_grace(grace, reading, MissCount::Advance);
        *choice = surviving_outside_choice(choice.as_deref(), place, mac.is_some());
        if home_key.is_some() {
            Place::Home
        } else {
            place
        }
    }

    #[test]
    fn a_silent_home_router_answered_outside_does_not_flap_once_it_answers_again() {
        let routers = vec![GW.to_string()];
        let (mut choice, mut grace) = (None, HomeGrace::default());
        assert_eq!(evaluate(Some(GW), &routers, &mut choice, &mut grace), Place::Home);
        for miss in 1..=3 {
            assert_eq!(evaluate(None, &routers, &mut choice, &mut grace), Place::Home, "miss {miss}");
        }
        assert_eq!(evaluate(None, &routers, &mut choice, &mut grace), Place::Unknown, "4th miss: the question");
        // the question has no MAC, so only Outside can be answered: stored under the fallback key
        choice = Some(fallback_key("192.168.50.20".parse().unwrap(), 24));
        assert_eq!(choice.as_deref(), Some(FALLBACK));
        assert_eq!(evaluate(None, &routers, &mut choice, &mut grace), Place::Outside);
        // the router answers again: home, and the Outside answer given without a MAC is gone
        assert_eq!(evaluate(Some(GW), &routers, &mut choice, &mut grace), Place::Home);
        assert_eq!(choice, None);
        // the next missed answer is home by grace, not Outside
        assert_eq!(evaluate(None, &routers, &mut choice, &mut grace), Place::Home);
        assert_eq!(evaluate(None, &routers, &mut choice, &mut grace), Place::Home);
    }

    // ---- the grace rule ----

    const HOME_KEY: &str = GW;

    /// A reading on the home subnet 192.168.50.0/24 behind gateway 192.168.50.1.
    fn reading(place: Place, mac_read: bool) -> Reading<'static> {
        Reading {
            place,
            gateway_mac_read: mac_read,
            key: if mac_read { HOME_KEY } else { "no-mac:192.168.50.0/24" },
            gateway_ip: Some("192.168.50.1".parse().unwrap()),
            local_ip: "192.168.50.20".parse().unwrap(),
            prefix_len: 24,
        }
    }

    /// The reading of a home router answering.
    fn home_read() -> Reading<'static> {
        reading(Place::Home, true)
    }

    /// The reading of the same network with the router silent (no MAC, so `Unknown`).
    fn silent() -> Reading<'static> {
        reading(Place::Unknown, false)
    }

    fn proven_home() -> HomeGrace {
        let mut g = HomeGrace::default();
        assert_eq!(apply_grace(&mut g, home_read(), MissCount::Advance), None, "a proven home needs no grace");
        g
    }

    #[test]
    fn a_home_read_becomes_the_anchor() {
        let g = proven_home();
        assert_eq!(
            g.anchor,
            Some(HomeAnchor {
                key: HOME_KEY.to_string(),
                gateway_ip: "192.168.50.1".parse().unwrap(),
                network: "192.168.50.0".parse().unwrap(),
                prefix_len: 24,
            })
        );
        assert_eq!(g.misses, 0);
    }

    #[test]
    fn no_grace_without_a_home_earlier_in_this_run() {
        let mut g = HomeGrace::default();
        for _ in 0..5 {
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None);
        }
        assert_eq!(g.anchor, None);
    }

    #[test]
    fn misses_one_to_three_stay_home_the_fourth_is_unknown() {
        assert_eq!(MISSES_BEFORE_UNKNOWN, 3);
        let mut g = proven_home();
        for miss in 1..=3 {
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), Some(HOME_KEY.to_string()), "miss {miss}");
            assert_eq!(g.misses, miss);
        }
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None, "the 4th miss");
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None, "and every later one");
    }

    #[test]
    fn a_successful_read_resets_the_count() {
        let mut g = proven_home();
        for _ in 0..3 {
            apply_grace(&mut g, silent(), MissCount::Advance);
        }
        assert_eq!(apply_grace(&mut g, home_read(), MissCount::Advance), None);
        assert_eq!(g.misses, 0);
        for miss in 1..=3 {
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), Some(HOME_KEY.to_string()), "miss {miss}");
        }
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None);
        // even after the grace ended, the router answering again is home at once (no grace needed)
        assert_eq!(apply_grace(&mut g, home_read(), MissCount::Advance), None);
        assert_eq!(g.misses, 0);
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), Some(HOME_KEY.to_string()));
    }

    #[test]
    fn a_read_by_any_command_resets_the_count() {
        let mut g = proven_home();
        apply_grace(&mut g, silent(), MissCount::Advance);
        apply_grace(&mut g, silent(), MissCount::Advance);
        assert_eq!(apply_grace(&mut g, home_read(), MissCount::Keep), None);
        assert_eq!(g.misses, 0);
    }

    #[test]
    fn other_commands_neither_advance_nor_reset_the_count() {
        let mut g = proven_home();
        // a silent router seen by scan_network / an action before any tick missed: still home
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Keep), Some(HOME_KEY.to_string()));
        assert_eq!(g.misses, 0);
        for _ in 0..3 {
            apply_grace(&mut g, silent(), MissCount::Advance);
        }
        for _ in 0..5 {
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Keep), Some(HOME_KEY.to_string()));
        }
        assert_eq!(g.misses, 3, "Keep never advances");
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None);
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Keep), None, "after the 4th miss nobody gets grace");
    }

    #[test]
    fn a_readable_router_that_is_not_home_is_unknown_at_once() {
        let mut g = proven_home();
        let stranger = Reading { key: OTHER_GW, ..reading(Place::Unknown, true) };
        assert_eq!(apply_grace(&mut g, stranger, MissCount::Advance), None);
        assert_eq!(g.anchor, None, "the stranger ends the home of this run");
        assert_eq!(g.misses, 0);
        // the stranger's router then going silent on the same addresses is no home
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None);
        // and neither is an Outside look read with its MAC
        let mut g = proven_home();
        let outside = Reading { key: OTHER_GW, ..reading(Place::Outside, true) };
        assert_eq!(apply_grace(&mut g, outside, MissCount::Keep), None);
        assert_eq!(g.anchor, None);
    }

    #[test]
    fn a_changed_gateway_ip_or_subnet_is_unknown_at_once() {
        let other_gateway = Reading { gateway_ip: Some("192.168.50.254".parse().unwrap()), ..silent() };
        let no_gateway = Reading { gateway_ip: None, ..silent() };
        let other_subnet = Reading { local_ip: "192.168.51.20".parse().unwrap(), ..silent() };
        let other_prefix = Reading { prefix_len: 23, ..silent() };
        for (what, r) in [("gateway", other_gateway), ("none", no_gateway), ("subnet", other_subnet), ("prefix", other_prefix)] {
            for count in [MissCount::Advance, MissCount::Keep] {
                let mut g = proven_home();
                assert_eq!(apply_grace(&mut g, r, count), None, "{what} {count:?}");
                assert_eq!(g.anchor, None, "{what} {count:?}");
                // back on the home addresses but still silent: no grace any more
                assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None, "{what} {count:?}");
            }
        }
        // another address in the same subnet is the same network
        let mut g = proven_home();
        let same_subnet = Reading { local_ip: "192.168.50.77".parse().unwrap(), ..silent() };
        assert_eq!(apply_grace(&mut g, same_subnet, MissCount::Advance), Some(HOME_KEY.to_string()));
    }

    #[test]
    fn no_grace_for_an_outside_reading_that_survives() {
        // An Outside reading without a MAC comes from a fallback choice that survived, i.e. one
        // given after the grace ended and before the router answered again (a home MAC read
        // cancels it, `surviving_outside_choice`): it is Outside, not home by grace, and no miss.
        let mut g = proven_home();
        assert_eq!(apply_grace(&mut g, reading(Place::Outside, false), MissCount::Advance), None);
        assert_eq!(g.misses, 0, "an Outside reading is no miss");
    }

    #[test]
    fn grace_does_not_start_on_an_unknown_or_outside_network() {
        // proven only as Unknown / Outside: there is no home to keep
        for place in [Place::Unknown, Place::Outside] {
            let mut g = HomeGrace::default();
            apply_grace(&mut g, Reading { key: OTHER_GW, ..reading(place, true) }, MissCount::Advance);
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None, "{place:?}");
            assert_eq!(apply_grace(&mut g, silent(), MissCount::Keep), None, "{place:?}");
        }
    }

    #[test]
    fn the_miss_count_never_overflows() {
        let mut g = proven_home();
        g.misses = u32::MAX;
        assert_eq!(apply_grace(&mut g, silent(), MissCount::Advance), None);
        assert_eq!(g.misses, u32::MAX);
    }
}
