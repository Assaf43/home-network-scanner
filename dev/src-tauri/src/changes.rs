//! "Changes since last session" per network: which subnets a scan covered, and which devices
//! count as joined or left when the baseline scan and the current one covered different networks.
//! Pure rules only; `store::Store::record_scan` reads and writes the rows.

use std::collections::BTreeSet;
use std::net::Ipv4Addr;

use crate::network::subnet_of;

/// One covered network: its network address and prefix (`192.168.1.0/24`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Subnet {
    pub net: Ipv4Addr,
    pub prefix: u8,
}

impl Subnet {
    /// The subnet of `ip` with `prefix_len` (a prefix above 32 is treated as 32).
    pub fn of(ip: Ipv4Addr, prefix_len: u8) -> Subnet {
        let (net, prefix) = subnet_of(ip, prefix_len);
        Subnet { net, prefix }
    }

    /// True when `ip` lies inside this subnet.
    pub fn contains(&self, ip: Ipv4Addr) -> bool {
        subnet_of(ip, self.prefix).0 == self.net
    }
}

/// The text stored in `scans.subnets`: the CIDRs separated by commas, for example
/// `192.168.50.0/24,192.168.1.0/24`.
pub fn format_subnets(subnets: &[Subnet]) -> String {
    subnets.iter().map(|s| format!("{}/{}", s.net, s.prefix)).collect::<Vec<_>>().join(",")
}

/// The subnets of a stored `scans.subnets` text; an entry that does not parse is skipped.
pub fn parse_subnets(text: &str) -> Vec<Subnet> {
    text.split(',')
        .filter_map(|entry| {
            let (ip, prefix) = entry.trim().split_once('/')?;
            let ip: Ipv4Addr = ip.parse().ok()?;
            let prefix: u8 = prefix.parse().ok().filter(|p| *p <= 32)?;
            Some(Subnet::of(ip, prefix))
        })
        .collect()
}

/// `(joined, left)` against the baseline scan, each sorted and de-duplicated. `baseline` and
/// `current` are `(mac, ip)` rows. `baseline_subnets` is what the baseline scan recorded as
/// covered (`None` for an old scan without the column: it then covers a subnet exactly when it
/// recorded at least one address inside it; the subnets asked about are `current_subnets`).
/// Joined: in `current`, not in `baseline`, and its current address lies in a subnet the baseline
/// covered. Left: in `baseline`, not in `current`, and its baseline address lies in a subnet
/// covered now. An address that does not parse is in no subnet.
pub fn session_changes(
    baseline: &[(String, String)],
    baseline_subnets: Option<&[Subnet]>,
    current: &[(String, String)],
    current_subnets: &[Subnet],
) -> (Vec<String>, Vec<String>) {
    let addr = |ip: &str| ip.parse::<Ipv4Addr>().ok();
    let baseline_ips: Vec<Ipv4Addr> = baseline.iter().filter_map(|(_, ip)| addr(ip)).collect();
    // True when `ip` lies in a subnet the baseline covered.
    let baseline_covers = |ip: Ipv4Addr| match baseline_subnets {
        Some(list) => list.iter().any(|s| s.contains(ip)),
        None => current_subnets
            .iter()
            .any(|s| s.contains(ip) && baseline_ips.iter().any(|b| s.contains(*b))),
    };
    let covered_now = |ip: Ipv4Addr| current_subnets.iter().any(|s| s.contains(ip));
    let prev: BTreeSet<&str> = baseline.iter().map(|(m, _)| m.as_str()).collect();
    let curr: BTreeSet<&str> = current.iter().map(|(m, _)| m.as_str()).collect();
    let joined: BTreeSet<String> = current
        .iter()
        .filter(|(m, ip)| !prev.contains(m.as_str()) && addr(ip).is_some_and(baseline_covers))
        .map(|(m, _)| m.clone())
        .collect();
    let left: BTreeSet<String> = baseline
        .iter()
        .filter(|(m, ip)| !curr.contains(m.as_str()) && addr(ip).is_some_and(covered_now))
        .map(|(m, _)| m.clone())
        .collect();
    (joined.into_iter().collect(), left.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(net: &str, prefix: u8) -> Subnet {
        Subnet { net: net.parse().unwrap(), prefix }
    }
    fn rows(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(m, i)| (m.to_string(), i.to_string())).collect()
    }

    const HOME: &str = "192.168.50.0";
    const UP: &str = "192.168.1.0";

    #[test]
    fn a_subnet_is_normalised_and_holds_its_addresses() {
        assert_eq!(Subnet::of("192.168.50.20".parse().unwrap(), 24), sub(HOME, 24));
        let s = sub(HOME, 24);
        assert!(s.contains("192.168.50.7".parse().unwrap()));
        assert!(!s.contains("192.168.51.7".parse().unwrap()));
        assert!(sub("0.0.0.0", 0).contains("10.1.2.3".parse().unwrap()));
    }

    #[test]
    fn the_stored_text_round_trips_and_skips_bad_entries() {
        let both = [sub(HOME, 24), sub(UP, 24)];
        assert_eq!(format_subnets(&both), "192.168.50.0/24,192.168.1.0/24");
        assert_eq!(parse_subnets("192.168.50.0/24,192.168.1.0/24"), both.to_vec());
        assert_eq!(format_subnets(&[]), "");
        assert_eq!(parse_subnets(""), vec![]);
        assert_eq!(parse_subnets("192.168.50.0/24, junk,10.0.0.0/40,10.0.0.0/x, 192.168.1.0/24"), both.to_vec());
        // an entry is normalised to its network address
        assert_eq!(parse_subnets("192.168.50.20/24"), vec![sub(HOME, 24)]);
    }

    #[test]
    fn on_the_same_networks_the_changes_are_the_plain_difference() {
        let base = rows(&[("A", "192.168.50.7"), ("B", "192.168.50.8")]);
        let now = rows(&[("B", "192.168.50.8"), ("C", "192.168.50.9")]);
        let nets = [sub(HOME, 24)];
        assert_eq!(session_changes(&base, Some(&nets), &now, &nets), (vec!["C".into()], vec!["A".into()]));
    }

    #[test]
    fn connecting_the_second_adapter_reports_nothing_of_its_network() {
        // baseline: the primary network only; now both networks
        let base = rows(&[("A", "192.168.50.7")]);
        let now = rows(&[("A", "192.168.50.7"), ("ISP", "192.168.1.1"), ("X", "192.168.1.9")]);
        let (joined, left) = session_changes(&base, Some(&[sub(HOME, 24)]), &now, &[sub(HOME, 24), sub(UP, 24)]);
        assert!(joined.is_empty(), "{joined:?}");
        assert!(left.is_empty());
        // a new device on the primary network still counts
        let mut now2 = now.clone();
        now2.push(("N".into(), "192.168.50.44".into()));
        let (joined, _) = session_changes(&base, Some(&[sub(HOME, 24)]), &now2, &[sub(HOME, 24), sub(UP, 24)]);
        assert_eq!(joined, vec!["N".to_string()]);
    }

    #[test]
    fn disconnecting_the_second_adapter_reports_nothing_of_its_network() {
        let base = rows(&[("A", "192.168.50.7"), ("ISP", "192.168.1.1"), ("X", "192.168.1.9")]);
        let now = rows(&[("A", "192.168.50.7")]);
        let (joined, left) = session_changes(&base, Some(&[sub(HOME, 24), sub(UP, 24)]), &now, &[sub(HOME, 24)]);
        assert!(joined.is_empty());
        assert!(left.is_empty(), "{left:?}");
        // a device of the primary network that is gone still counts
        let (_, left) = session_changes(&base, Some(&[sub(HOME, 24), sub(UP, 24)]), &[], &[sub(HOME, 24)]);
        assert_eq!(left, vec!["A".to_string()]);
    }

    #[test]
    fn an_old_scan_without_the_column_covers_the_subnets_it_recorded_addresses_in() {
        let base = rows(&[("A", "192.168.50.7"), ("B", "192.168.50.8")]);
        // now both networks: the old scan recorded no address in 192.168.1.0/24
        let now = rows(&[("A", "192.168.50.7"), ("C", "192.168.50.9"), ("X", "192.168.1.9")]);
        let (joined, left) = session_changes(&base, None, &now, &[sub(HOME, 24), sub(UP, 24)]);
        assert_eq!(joined, vec!["C".to_string()]);
        assert_eq!(left, vec!["B".to_string()]);
        // an old scan with addresses on both networks covers both
        let base2 = rows(&[("A", "192.168.50.7"), ("Y", "192.168.1.5")]);
        let (joined, left) = session_changes(&base2, None, &now, &[sub(HOME, 24), sub(UP, 24)]);
        assert_eq!(joined, vec!["C".to_string(), "X".to_string()]);
        assert_eq!(left, vec!["Y".to_string()]);
        // an empty old scan covers nothing: nothing joined
        let (joined, left) = session_changes(&[], None, &now, &[sub(HOME, 24)]);
        assert!(joined.is_empty() && left.is_empty());
    }

    #[test]
    fn a_device_that_moved_between_the_networks_is_neither_joined_nor_left() {
        let base = rows(&[("M", "192.168.1.20")]);
        let now = rows(&[("M", "192.168.50.20")]);
        let nets = [sub(HOME, 24), sub(UP, 24)];
        assert_eq!(session_changes(&base, Some(&nets), &now, &nets), (vec![], vec![]));
    }

    #[test]
    fn unparsable_addresses_are_in_no_subnet_and_output_is_sorted_once() {
        let nets = [sub(HOME, 24)];
        let base = rows(&[("L", "not-an-ip"), ("Z", "192.168.50.14"), ("B", "192.168.50.4")]);
        let now = rows(&[("J", "bad"), ("D", "192.168.50.9"), ("C", "192.168.50.8"), ("C", "192.168.50.8")]);
        let (joined, left) = session_changes(&base, Some(&nets), &now, &nets);
        assert_eq!(joined, vec!["C".to_string(), "D".to_string()]);
        assert_eq!(left, vec!["B".to_string(), "Z".to_string()]);
    }
}
