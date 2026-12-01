use std::net::{Ipv4Addr, Ipv6Addr};

use windows::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_NO_DATA, NO_ERROR};
use windows::Win32::NetworkManagement::IpHelper::{
    GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_MULTICAST, GetAdaptersAddresses, GetIpForwardTable2,
    IP_ADAPTER_ADDRESSES_LH, IP_ADAPTER_DNS_SERVER_ADDRESS_XP, IP_ADAPTER_UNICAST_ADDRESS_LH,
    MIB_IPFORWARD_TABLE2,
};
use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows::Win32::Networking::WinSock::{
    AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6, SOCKET_ADDRESS,
};

use crate::error::ScanError;
use crate::model::{ConnectionKind, HostInfo, MacAddr};
use crate::neighbors::{classify_table_code, MibTableGuard, TableOutcome};

/// The adapter that owns the IPv4 default route, with everything the scan needs to know.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveAdapter {
    pub if_index: u32,
    pub mac: MacAddr,
    pub local_ip: Ipv4Addr,
    pub prefix_len: u8,
    pub gateway: Option<Ipv4Addr>,
    pub info: HostInfo,
}

/// One IPv4 default route joined with its adapter, as plain data for the pure choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Candidate {
    if_index: u32,
    is_up: bool,
    has_ipv4: bool,
    /// Route metric plus the adapter's IPv4 interface metric.
    metric: u64,
}

/// The indexes of the usable candidates (Up, with an IPv4 address), best first: lowest metric,
/// ties broken by the lowest interface index. An adapter with several default routes appears
/// once, at its best route.
fn order_candidates(candidates: &[Candidate]) -> Vec<usize> {
    let mut usable: Vec<(usize, &Candidate)> =
        candidates.iter().enumerate().filter(|(_, c)| c.is_up && c.has_ipv4).collect();
    usable.sort_by_key(|(i, c)| (c.metric, c.if_index, *i));
    let mut seen: Vec<u32> = Vec::new();
    usable
        .into_iter()
        .filter(|(_, c)| {
            let first = !seen.contains(&c.if_index);
            seen.push(c.if_index);
            first
        })
        .map(|(i, _)| i)
        .collect()
}

/// Picks the index of the best candidate (the first of `order_candidates`). `NoNetwork` if none
/// qualifies. `list_adapters` takes the first of the order itself; the tests use this form.
#[cfg(test)]
fn select_best(candidates: &[Candidate]) -> Result<usize, ScanError> {
    order_candidates(candidates).first().copied().ok_or(ScanError::NoNetwork)
}

/// Plain-data copy of what we need from one `IP_ADAPTER_ADDRESSES_LH`.
struct AdapterData {
    if_index: u32,
    is_up: bool,
    if_type: u32,
    mac: Vec<u8>,
    ipv4: Option<(Ipv4Addr, u8)>,
    ipv4_metric: u32,
    dns: Vec<String>,
    link_speed_bps: u64,
    has_global_ipv6: bool,
}

enum Ip {
    V4(Ipv4Addr),
    V6(Ipv6Addr),
}

/// Decodes a `SOCKET_ADDRESS` into an IP, checking family and length first.
fn socket_ip(sa: &SOCKET_ADDRESS) -> Option<Ip> {
    if sa.lpSockaddr.is_null() || sa.iSockaddrLength < std::mem::size_of::<u16>() as i32 {
        return None;
    }
    let len = sa.iSockaddrLength as usize;
    // SAFETY: lpSockaddr is non-null and at least 2 bytes long (the family field).
    let family = unsafe { (*(sa.lpSockaddr as *const SOCKADDR)).sa_family };
    if family == AF_INET && len >= std::mem::size_of::<SOCKADDR_IN>() {
        // SAFETY: family is AF_INET and the buffer is at least a SOCKADDR_IN long.
        let raw = unsafe { (*(sa.lpSockaddr as *const SOCKADDR_IN)).sin_addr.S_un.S_addr };
        Some(Ip::V4(Ipv4Addr::from(raw.to_ne_bytes())))
    } else if family == AF_INET6 && len >= std::mem::size_of::<SOCKADDR_IN6>() {
        // SAFETY: family is AF_INET6 and the buffer is at least a SOCKADDR_IN6 long.
        let bytes = unsafe { (*(sa.lpSockaddr as *const SOCKADDR_IN6)).sin6_addr.u.Byte };
        Some(Ip::V6(Ipv6Addr::from(bytes)))
    } else {
        None
    }
}

fn is_global_ipv6(a: &Ipv6Addr) -> bool {
    let b = a.octets();
    let link_local = b[0] == 0xfe && (b[1] & 0xc0) == 0x80;
    let unique_local = (b[0] & 0xfe) == 0xfc;
    !(a.is_loopback() || a.is_unspecified() || a.is_multicast() || link_local || unique_local)
}

/// The error for a failing `GetAdaptersAddresses` code: `ERROR_NO_DATA` (no adapters at all)
/// means there is no network; anything else is an OS failure.
fn adapters_error(code: u32) -> ScanError {
    if code == ERROR_NO_DATA.0 {
        ScanError::NoNetwork
    } else {
        ScanError::Os(format!("GetAdaptersAddresses failed with code {code}"))
    }
}

/// Calls `GetAdaptersAddresses` with the grow-and-retry buffer pattern and copies the
/// result into owned data. The OS buffer never escapes this function.
fn read_adapters() -> Result<Vec<AdapterData>, ScanError> {
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST;
    let mut size: u32 = 16 * 1024;
    // u64 elements keep the buffer 8-byte aligned, as the structs require.
    let mut buf: Vec<u64> = Vec::new();
    let mut attempts = 0;
    loop {
        buf.resize((size as usize).div_ceil(8), 0);
        let head = buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
        // SAFETY: `head` points to at least `size` writable bytes; `size` is a valid pointer.
        let rc = unsafe {
            GetAdaptersAddresses(AF_UNSPEC.0 as u32, flags, None, Some(head), &mut size)
        };
        if rc == NO_ERROR.0 {
            break;
        }
        attempts += 1;
        if rc == ERROR_BUFFER_OVERFLOW.0 && attempts < 5 {
            continue;
        }
        return Err(adapters_error(rc));
    }

    let mut out = Vec::new();
    let mut p = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !p.is_null() {
        // SAFETY: `p` is the head or a `Next` pointer inside the buffer filled by the OS,
        // which `buf` keeps alive for the whole loop.
        let a = unsafe { &*p };
        let mac_len = (a.PhysicalAddressLength as usize).min(a.PhysicalAddress.len());

        let mut ipv4: Option<(Ipv4Addr, u8)> = None;
        let mut has_global_ipv6 = false;
        let mut u = a.FirstUnicastAddress as *const IP_ADAPTER_UNICAST_ADDRESS_LH;
        while !u.is_null() {
            // SAFETY: list node inside the OS-filled buffer.
            let ua = unsafe { &*u };
            match socket_ip(&ua.Address) {
                Some(Ip::V4(ip)) if ipv4.is_none() && !ip.is_link_local() && !ip.is_unspecified() => {
                    ipv4 = Some((ip, ua.OnLinkPrefixLength));
                }
                Some(Ip::V6(ip)) if is_global_ipv6(&ip) => has_global_ipv6 = true,
                _ => {}
            }
            u = ua.Next;
        }

        let mut dns = Vec::new();
        let mut d = a.FirstDnsServerAddress as *const IP_ADAPTER_DNS_SERVER_ADDRESS_XP;
        while !d.is_null() {
            // SAFETY: list node inside the OS-filled buffer.
            let da = unsafe { &*d };
            match socket_ip(&da.Address) {
                Some(Ip::V4(ip)) => dns.push(ip.to_string()),
                Some(Ip::V6(ip)) => dns.push(ip.to_string()),
                None => {}
            }
            d = da.Next;
        }

        out.push(AdapterData {
            // SAFETY: the Anonymous union is a plain (Length, IfIndex) pair of u32s.
            if_index: unsafe { a.Anonymous1.Anonymous.IfIndex },
            is_up: a.OperStatus == IfOperStatusUp,
            if_type: a.IfType,
            mac: a.PhysicalAddress[..mac_len].to_vec(),
            ipv4,
            ipv4_metric: a.Ipv4Metric,
            dns,
            link_speed_bps: a.TransmitLinkSpeed,
            has_global_ipv6,
        });
        p = a.Next;
    }
    Ok(out)
}

/// The physical addresses of all adapters, keeping only real 6-byte, non-zero ones.
fn six_byte_macs(adapters: &[AdapterData]) -> Vec<MacAddr> {
    let mut out: Vec<MacAddr> = Vec::new();
    for a in adapters {
        if let Ok(bytes) = <[u8; 6]>::try_from(a.mac.as_slice()) {
            let mac = MacAddr(bytes);
            if bytes != [0u8; 6] && !out.contains(&mac) {
                out.push(mac);
            }
        }
    }
    out
}

/// One IPv4 default route: interface index, route metric, next hop.
struct DefaultRoute {
    if_index: u32,
    metric: u32,
    next_hop: Ipv4Addr,
}

fn read_default_routes() -> Result<Vec<DefaultRoute>, ScanError> {
    let mut table: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
    // SAFETY: `table` is a valid out-pointer; on success Windows allocates the table.
    let err = unsafe { GetIpForwardTable2(AF_INET, &mut table) };
    let _guard = MibTableGuard(table as *const _);
    match classify_table_code(err.0) {
        TableOutcome::Rows if !table.is_null() => {}
        // No default routes: the caller ends in `ScanError::NoNetwork`.
        TableOutcome::Rows | TableOutcome::Empty => return Ok(vec![]),
        TableOutcome::Failed(code) => {
            return Err(ScanError::Os(format!("GetIpForwardTable2 failed with code {code}")));
        }
    }
    // SAFETY: on success `table` holds `NumEntries` valid rows until `_guard` drops.
    let rows = unsafe {
        let n = (*table).NumEntries as usize;
        std::slice::from_raw_parts((*table).Table.as_ptr(), n)
    };
    Ok(rows
        .iter()
        .filter(|r| r.DestinationPrefix.PrefixLength == 0)
        .map(|r| {
            // SAFETY: we requested AF_INET, so the Ipv4 member of the union is the active one.
            let raw = unsafe { r.NextHop.Ipv4.sin_addr.S_un.S_addr };
            DefaultRoute {
                if_index: r.InterfaceIndex,
                metric: r.Metric,
                next_hop: Ipv4Addr::from(raw.to_ne_bytes()),
            }
        })
        .collect())
}

/// The adapters of this PC that have an IPv4 default route, read together: the primary one
/// (lowest metric, the place is decided from it), the others that are Up with an IPv4 address and
/// a default gateway (best metric first), and the MACs of every adapter of this PC.
#[derive(Debug, Clone)]
pub struct AdapterSet {
    pub primary: ActiveAdapter,
    pub others: Vec<ActiveAdapter>,
    /// Every adapter MAC of this PC (up or down), the primary's included.
    pub pc_macs: Vec<MacAddr>,
}

/// One default route joined with its adapter, as an `ActiveAdapter`.
fn build_adapter(route: &DefaultRoute, adapter: &AdapterData) -> Result<ActiveAdapter, ScanError> {
    let (local_ip, prefix_len) = adapter.ipv4.ok_or(ScanError::NoNetwork)?;
    let mac: [u8; 6] = adapter.mac.as_slice().try_into().map_err(|_| {
        ScanError::Os(format!(
            "adapter {} has a {}-byte physical address, expected 6",
            adapter.if_index,
            adapter.mac.len()
        ))
    })?;
    let gateway = (!route.next_hop.is_unspecified()).then_some(route.next_hop);
    let connection = match adapter.if_type {
        6 => ConnectionKind::Wired,
        71 => ConnectionKind::Wifi,
        _ => ConnectionKind::Other,
    };
    let link_speed_mbps = match adapter.link_speed_bps {
        0 | u64::MAX => None,
        bps => Some(bps / 1_000_000),
    };
    Ok(ActiveAdapter {
        if_index: adapter.if_index,
        mac: MacAddr(mac),
        local_ip,
        prefix_len,
        gateway,
        info: HostInfo {
            local_ip: local_ip.to_string(),
            prefix_len,
            gateway_ip: gateway.map(|g| g.to_string()),
            dns_servers: adapter.dns.clone(),
            connection,
            link_speed_mbps,
            ipv6_enabled: adapter.has_global_ipv6,
            second_adapter: None,
        },
    })
}

/// Reads the adapters and the default routes once and returns the `AdapterSet`. No usable
/// adapter → `NoNetwork`. A further adapter that cannot be described (no gateway, a physical
/// address that is not 6 bytes) is left out of `others`; the primary one is an error as before.
pub fn list_adapters() -> Result<AdapterSet, ScanError> {
    let adapters = read_adapters()?;
    let routes = read_default_routes()?;

    // Join each default route with its adapter; routes whose adapter is unknown are ignored.
    let joined: Vec<(&DefaultRoute, &AdapterData)> = routes
        .iter()
        .filter_map(|r| adapters.iter().find(|a| a.if_index == r.if_index).map(|a| (r, a)))
        .collect();
    let candidates: Vec<Candidate> = joined
        .iter()
        .map(|(r, a)| Candidate {
            if_index: a.if_index,
            is_up: a.is_up,
            has_ipv4: a.ipv4.is_some(),
            metric: r.metric as u64 + a.ipv4_metric as u64,
        })
        .collect();
    let order = order_candidates(&candidates);
    let (&best, rest) = order.split_first().ok_or(ScanError::NoNetwork)?;
    let (route, adapter) = joined[best];
    let primary = build_adapter(route, adapter)?;
    let others = rest
        .iter()
        .filter_map(|&i| {
            let (route, adapter) = joined[i];
            build_adapter(route, adapter).ok()
        })
        .filter(|a| a.gateway.is_some() && a.if_index != primary.if_index)
        .collect();
    let mut pc_macs = six_byte_macs(&adapters);
    if !pc_macs.contains(&primary.mac) {
        pc_macs.push(primary.mac);
    }
    Ok(AdapterSet { primary, others, pc_macs })
}

/// Finds the adapter that owns the best IPv4 default route (Up, has IPv4, lowest metric).
pub fn active_adapter() -> Result<ActiveAdapter, ScanError> {
    list_adapters().map(|set| set.primary)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(if_index: u32, is_up: bool, has_ipv4: bool, metric: u64) -> Candidate {
        Candidate { if_index, is_up, has_ipv4, metric }
    }

    #[test]
    fn no_data_from_adapters_is_no_network_other_codes_are_os_errors() {
        assert_eq!(adapters_error(232), ScanError::NoNetwork);
        assert_eq!(adapters_error(87), ScanError::Os("GetAdaptersAddresses failed with code 87".into()));
    }

    fn data(mac: Vec<u8>) -> AdapterData {
        AdapterData {
            if_index: 1,
            is_up: true,
            if_type: 6,
            mac,
            ipv4: None,
            ipv4_metric: 0,
            dns: vec![],
            link_speed_bps: 0,
            has_global_ipv6: false,
        }
    }

    #[test]
    fn local_macs_keep_only_six_byte_non_zero_distinct_addresses() {
        let list = vec![
            data(vec![0xAA, 0, 0, 0, 0, 1]),
            data(vec![]),
            data(vec![0; 6]),
            data(vec![1, 2, 3, 4, 5, 6, 7, 8]),
            data(vec![0xAA, 0, 0, 0, 0, 2]),
            data(vec![0xAA, 0, 0, 0, 0, 1]),
        ];
        assert_eq!(
            six_byte_macs(&list),
            vec![MacAddr([0xAA, 0, 0, 0, 0, 1]), MacAddr([0xAA, 0, 0, 0, 0, 2])]
        );
    }

    #[test]
    fn empty_list_is_no_network() {
        assert_eq!(select_best(&[]), Err(ScanError::NoNetwork));
    }
    #[test]
    fn down_adapter_with_lower_metric_is_skipped() {
        let v = [c(18, false, true, 10), c(15, true, true, 25)];
        assert_eq!(select_best(&v), Ok(1));
    }
    #[test]
    fn only_down_adapters_is_no_network() {
        let v = [c(18, false, true, 10), c(15, false, true, 25)];
        assert_eq!(select_best(&v), Err(ScanError::NoNetwork));
    }
    #[test]
    fn up_adapter_without_ipv4_is_skipped() {
        let v = [c(18, true, false, 1), c(15, true, true, 25)];
        assert_eq!(select_best(&v), Ok(1));
    }
    #[test]
    fn lowest_metric_wins_among_up_adapters() {
        let v = [c(15, true, true, 25), c(52, true, true, 5), c(65, true, true, 40)];
        assert_eq!(select_best(&v), Ok(1));
    }
    #[test]
    fn tie_is_broken_by_lowest_if_index() {
        let v = [c(52, true, true, 25), c(15, true, true, 25), c(65, true, true, 25)];
        assert_eq!(select_best(&v), Ok(1));
    }
    #[test]
    fn candidates_are_ordered_by_metric_and_each_adapter_appears_once() {
        let v = [
            c(52, true, true, 25),
            c(15, true, true, 10),
            c(18, false, true, 1),
            c(65, true, false, 2),
            c(15, true, true, 40), // a second default route of adapter 15
            c(7, true, true, 25),
        ];
        assert_eq!(order_candidates(&v), vec![1, 5, 0]);
        assert_eq!(order_candidates(&[]), Vec::<usize>::new());
        assert_eq!(select_best(&v), Ok(1));
    }

    /// Read-only look at this PC's adapters (nothing is sent).
    /// Run with `cargo test --offline --lib -- --ignored --nocapture prints_this_pcs_adapters`.
    #[test]
    #[ignore]
    fn prints_this_pcs_adapters() {
        let set = list_adapters().expect("adapters");
        let show = |a: &ActiveAdapter| {
            format!(
                "if {} {:?} /{} gateway {}",
                a.if_index,
                a.info.connection,
                a.prefix_len,
                if a.gateway.is_some() { "<private address>" } else { "<nothing>" }
            )
        };
        println!("primary: {}", show(&set.primary));
        for a in &set.others {
            println!("other:   {}", show(a));
        }
        println!("adapter MACs of this PC: {}", set.pc_macs.len());
    }

    #[test]
    fn global_ipv6_excludes_non_internet_addresses() {
        for a in ["::1", "fe80::1", "fd35:1234::1", "fc00::1", "ff02::1", "::"] {
            assert!(!is_global_ipv6(&a.parse().unwrap()), "{a} must not count");
        }
        assert!(is_global_ipv6(&"2a00:1450:4001::200e".parse().unwrap()));
    }
}
