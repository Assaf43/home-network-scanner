use std::collections::BTreeMap;
use std::net::Ipv4Addr;

use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIpNetTable2, MIB_IPNET_TABLE2};
use windows::Win32::Networking::WinSock::{AF_INET, NL_NEIGHBOR_STATE};

use crate::error::ScanError;
use crate::model::{MacAddr, Neighbor};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NeighborState {
    Reachable,
    Stale,
    Delay,
    Probe,
    Permanent,
    Incomplete,
    Unreachable,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawNeighbor {
    pub ip: Ipv4Addr,
    pub mac: Vec<u8>,
    pub if_index: u32,
    pub state: NeighborState,
}

/// `ERROR_NOT_FOUND`: the OS has no rows for the request (for example an empty ARP table).
const ERROR_NOT_FOUND_CODE: u32 = 1168;

/// What a `Get*Table2` return code means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TableOutcome {
    /// The table was returned.
    Rows,
    /// "Nothing there": a valid, empty answer.
    Empty,
    /// A real failure with this code.
    Failed(u32),
}

/// Classifies the return code of `GetIpNetTable2` / `GetIpForwardTable2`.
pub(crate) fn classify_table_code(code: u32) -> TableOutcome {
    match code {
        0 => TableOutcome::Rows,
        ERROR_NOT_FOUND_CODE => TableOutcome::Empty,
        other => TableOutcome::Failed(other),
    }
}

/// Frees a table returned by `GetIpNetTable2` / `GetIpForwardTable2` on every path.
pub(crate) struct MibTableGuard(pub(crate) *const std::ffi::c_void);

impl Drop for MibTableGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: the pointer came from a successful Get*Table2 call and is freed exactly once.
            unsafe { FreeMibTable(self.0) };
        }
    }
}

fn map_state(state: NL_NEIGHBOR_STATE) -> NeighborState {
    match state.0 {
        0 => NeighborState::Unreachable,
        1 => NeighborState::Incomplete,
        2 => NeighborState::Probe,
        3 => NeighborState::Delay,
        4 => NeighborState::Stale,
        5 => NeighborState::Reachable,
        6 => NeighborState::Permanent,
        _ => NeighborState::Other,
    }
}

/// Reads the OS IPv4 neighbor (ARP) table. Sends nothing on the network.
pub fn read_neighbor_table() -> Result<Vec<RawNeighbor>, ScanError> {
    let mut table: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
    // SAFETY: `table` is a valid out-pointer; on success Windows allocates the table.
    let err = unsafe { GetIpNetTable2(AF_INET, &mut table) };
    let _guard = MibTableGuard(table as *const _);
    match classify_table_code(err.0) {
        TableOutcome::Rows if !table.is_null() => {}
        TableOutcome::Rows | TableOutcome::Empty => return Ok(vec![]),
        TableOutcome::Failed(code) => {
            return Err(ScanError::Os(format!("GetIpNetTable2 failed with code {code}")));
        }
    }
    // SAFETY: on success `table` points to a valid table with `NumEntries` rows that stay
    // alive until `_guard` drops at the end of this function.
    let rows = unsafe {
        let n = (*table).NumEntries as usize;
        std::slice::from_raw_parts((*table).Table.as_ptr(), n)
    };
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        // SAFETY: we requested AF_INET, so the Ipv4 member of the union is the active one.
        let addr = unsafe { r.Address.Ipv4.sin_addr.S_un.S_addr };
        let len = (r.PhysicalAddressLength as usize).min(r.PhysicalAddress.len());
        out.push(RawNeighbor {
            ip: Ipv4Addr::from(addr.to_ne_bytes()),
            mac: r.PhysicalAddress[..len].to_vec(),
            if_index: r.InterfaceIndex,
            state: map_state(r.State),
        });
    }
    Ok(out)
}

/// True for the states in which the neighbor table holds a usable MAC.
fn is_live(state: NeighborState) -> bool {
    matches!(
        state,
        NeighborState::Reachable
            | NeighborState::Stale
            | NeighborState::Delay
            | NeighborState::Probe
            | NeighborState::Permanent
    )
}

/// A real unicast MAC: 6 bytes, not all zero, not multicast or broadcast.
fn unicast_mac(bytes: &[u8]) -> Option<MacAddr> {
    let bytes = <[u8; 6]>::try_from(bytes).ok()?;
    (bytes != [0u8; 6] && bytes[0] & 1 == 0).then_some(MacAddr(bytes))
}

/// The gateway's MAC as the neighbor table of interface `if_index` holds it, if it does.
pub fn gateway_mac_in(raw: &[RawNeighbor], if_index: u32, gateway: Ipv4Addr) -> Option<MacAddr> {
    raw.iter()
        .filter(|r| r.if_index == if_index && r.ip == gateway && is_live(r.state))
        .find_map(|r| unicast_mac(&r.mac))
}

/// Keeps only real LAN hosts of the given interface and subnet, one entry per MAC
/// (the lowest IP), sorted by IP.
pub fn filter_neighbors(
    raw: Vec<RawNeighbor>,
    if_index: u32,
    local: Ipv4Addr,
    prefix_len: u8,
) -> Vec<Neighbor> {
    if prefix_len > 32 {
        return Vec::new();
    }
    let mask: u32 = if prefix_len == 0 { 0 } else { u32::MAX << (32 - prefix_len) };
    let net = u32::from(local) & mask;
    let bcast = net | !mask;

    let mut best: BTreeMap<MacAddr, Ipv4Addr> = BTreeMap::new();
    for r in raw {
        if r.if_index != if_index || r.ip == local {
            continue;
        }
        if !is_live(r.state) {
            continue;
        }
        // all-zero, multicast or broadcast MACs are dropped
        let Some(mac) = unicast_mac(&r.mac) else { continue };
        let ip = u32::from(r.ip);
        if ip & mask != net {
            continue;
        }
        if prefix_len < 31 && (ip == net || ip == bcast) {
            continue;
        }
        best.entry(mac)
            .and_modify(|cur| {
                if r.ip < *cur {
                    *cur = r.ip;
                }
            })
            .or_insert(r.ip);
    }
    let mut out: Vec<Neighbor> = best.into_iter().map(|(mac, ip)| Neighbor { ip, mac }).collect();
    out.sort_by_key(|n| n.ip);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(ip: &str, mac: &[u8], idx: u32, st: NeighborState) -> RawNeighbor {
        RawNeighbor { ip: ip.parse().unwrap(), mac: mac.to_vec(), if_index: idx, state: st }
    }
    const L: &str = "192.168.50.20";
    const M: [u8; 6] = [0xA4, 0x5E, 0x60, 1, 2, 3];

    #[test]
    fn table_codes_are_classified() {
        assert_eq!(classify_table_code(0), TableOutcome::Rows);
        assert_eq!(classify_table_code(1168), TableOutcome::Empty);
        assert_eq!(classify_table_code(87), TableOutcome::Failed(87));
        assert_eq!(classify_table_code(5), TableOutcome::Failed(5));
    }

    #[test]
    fn gateway_mac_is_read_from_its_own_interface_and_live_entry() {
        let gw: Ipv4Addr = "192.168.50.1".parse().unwrap();
        let v = vec![
            raw("192.168.50.1", &[0xAA, 0, 0, 0, 0, 9], 12, NeighborState::Reachable), // other interface
            raw("192.168.50.13", &[0xAA, 0, 0, 0, 0, 2], 7, NeighborState::Reachable),  // other host
            raw("192.168.50.1", &M, 7, NeighborState::Stale),
        ];
        assert_eq!(gateway_mac_in(&v, 7, gw), Some(MacAddr(M)));
    }
    #[test]
    fn gateway_mac_is_missing_when_not_resolved() {
        let gw: Ipv4Addr = "192.168.50.1".parse().unwrap();
        let v = vec![
            raw("192.168.50.1", &[0; 6], 7, NeighborState::Incomplete),
            raw("192.168.50.1", &M, 7, NeighborState::Unreachable),
            raw("192.168.50.1", &[1, 0, 0x5E, 0, 0, 1], 7, NeighborState::Permanent),
            raw("192.168.50.1", &[1, 2, 3], 7, NeighborState::Reachable),
        ];
        assert_eq!(gateway_mac_in(&v, 7, gw), None);
        assert_eq!(gateway_mac_in(&[], 7, gw), None);
    }
    #[test]
    fn keeps_reachable_host_on_same_interface() {
        let out = filter_neighbors(vec![raw("192.168.50.31", &M, 7, NeighborState::Reachable)], 7, L.parse().unwrap(), 24);
        assert_eq!(out.len(), 1);
    }
    #[test]
    fn drops_other_interfaces() {
        let out = filter_neighbors(vec![raw("192.168.50.31", &M, 12, NeighborState::Reachable)], 7, L.parse().unwrap(), 24);
        assert!(out.is_empty());
    }
    #[test]
    fn drops_multicast_broadcast_and_out_of_subnet() {
        let v = vec![
            raw("224.0.0.251", &[1, 0, 0x5E, 0, 0, 0xFB], 7, NeighborState::Permanent),
            raw("192.168.50.255", &[0xFF; 6], 7, NeighborState::Permanent),
            raw("10.0.0.5", &M, 7, NeighborState::Reachable),
        ];
        assert!(filter_neighbors(v, 7, L.parse().unwrap(), 24).is_empty());
    }
    #[test]
    fn drops_incomplete_unreachable_zero_and_wrong_length_mac() {
        let v = vec![
            raw("192.168.50.40", &[0; 6], 7, NeighborState::Incomplete),
            raw("192.168.50.41", &M, 7, NeighborState::Unreachable),
            raw("192.168.50.42", &[1, 2, 3], 7, NeighborState::Reachable),
        ];
        assert!(filter_neighbors(v, 7, L.parse().unwrap(), 24).is_empty());
    }
    #[test]
    fn one_mac_with_two_ips_keeps_lowest_ip() {
        let out = filter_neighbors(
            vec![raw("192.168.50.29", &M, 7, NeighborState::Stale), raw("192.168.50.23", &M, 7, NeighborState::Reachable)],
            7, L.parse().unwrap(), 24);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].ip.to_string(), "192.168.50.23");
    }
    #[test]
    fn drops_network_address_local_ip_and_multicast_mac_on_host_ip() {
        let v = vec![
            raw("192.168.50.0", &M, 7, NeighborState::Stale),
            raw("192.168.50.20", &[0xB4, 0x5E, 0x60, 9, 9, 9], 7, NeighborState::Reachable),
            raw("192.168.50.77", &[0x01, 0x00, 0x5E, 1, 2, 3], 7, NeighborState::Permanent),
        ];
        assert!(filter_neighbors(v, 7, L.parse().unwrap(), 24).is_empty());
    }
    #[test]
    fn keeps_all_live_states_sorted_by_ip() {
        let v = vec![
            raw("192.168.50.90", &[0xA4, 0, 0, 0, 0, 5], 7, NeighborState::Permanent),
            raw("192.168.50.80", &[0xA4, 0, 0, 0, 0, 4], 7, NeighborState::Probe),
            raw("192.168.50.70", &[0xA4, 0, 0, 0, 0, 3], 7, NeighborState::Delay),
            raw("192.168.50.60", &[0xA4, 0, 0, 0, 0, 2], 7, NeighborState::Stale),
            raw("192.168.50.50", &[0xA4, 0, 0, 0, 0, 1], 7, NeighborState::Reachable),
        ];
        let ips: Vec<String> = filter_neighbors(v, 7, L.parse().unwrap(), 24).iter().map(|n| n.ip.to_string()).collect();
        assert_eq!(ips, ["192.168.50.50", "192.168.50.60", "192.168.50.70", "192.168.50.80", "192.168.50.90"]);
    }
}
