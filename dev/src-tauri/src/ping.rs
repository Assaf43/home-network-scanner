use std::ffi::c_void;
use std::mem::size_of;
use std::net::Ipv4Addr;

use windows::Win32::Foundation::{GetLastError, HANDLE};
use windows::Win32::NetworkManagement::IpHelper::{
    IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho, ICMP_ECHO_REPLY, IP_SUCCESS,
};

use crate::error::ScanError;
use crate::link::{network_for, ActionNet};
use crate::model::{MacAddr, PingResult};
use crate::scan::OutsideLook;

const PAYLOAD: [u8; 8] = *b"netorbit";
/// Reply buffer size: a fixed 128 bytes, comfortably above the documented minimum
/// (one ICMP_ECHO_REPLY, the 8-byte payload and 8 bytes for an ICMP error).
const REPLY_BUFFER_BYTES: usize = 128;

/// The ICMP statuses that mean "no echo reply came back" (not an API failure):
/// net/host/protocol/port unreachable, request timed out, TTL expired in transit or during
/// reassembly, and bad destination.
const UNREACHABLE_STATUSES: [u32; 8] = [11002, 11003, 11004, 11005, 11010, 11013, 11014, 11018];

/// Decides what a failed `IcmpSendEcho` last-error code means: one of the unreachable
/// statuses is `reachable: false`; every other code is an OS error carrying the code.
pub fn classify_ping_failure(code: u32) -> Result<PingResult, ScanError> {
    if UNREACHABLE_STATUSES.contains(&code) {
        Ok(PingResult { reachable: false, rtt_ms: None })
    } else {
        Err(ScanError::Os(format!("IcmpSendEcho failed with error {code}")))
    }
}

/// The address a ping may target: it must be in the subnet of `local`/`prefix_len` and, on
/// subnets with a network and a broadcast address (prefix below /31), be neither of them.
/// `Err("NOT_ALLOWED")` otherwise.
pub fn ping_target(ip: Ipv4Addr, local: Ipv4Addr, prefix_len: u8) -> Result<Ipv4Addr, &'static str> {
    if !in_subnet(ip, local, prefix_len) {
        return Err("NOT_ALLOWED");
    }
    if prefix_len < 31 {
        let host_mask = u32::MAX.checked_shr(u32::from(prefix_len)).unwrap_or(0);
        let host_bits = u32::from(ip) & host_mask;
        if host_bits == 0 || host_bits == host_mask {
            return Err("NOT_ALLOWED");
        }
    }
    Ok(ip)
}

/// The ping target at home: the device's address from the last scan, checked with `ping_target`
/// against the scanned home network that holds it (this PC's address and prefix on that network,
/// so the echo leaves through that network's adapter). An address in none of `nets` →
/// `Err("NOT_ALLOWED")`, as before.
pub fn home_ping_target(ip: Ipv4Addr, nets: &[ActionNet]) -> Result<Ipv4Addr, &'static str> {
    let net = network_for(ip, nets).ok_or("NOT_ALLOWED")?;
    ping_target(ip, net.local_ip, net.prefix_len)
}

/// The ping target of `mac` outside: its IP in the in-memory Outside `look`, only when the
/// look belongs to the network the PC is on now (`current_key`), then the `ping_target` rule.
/// No look, a look of another network or a MAC that is not in it → `Err("NOT_FOUND")`.
pub fn look_ping_target(
    look: Option<&OutsideLook>,
    current_key: &str,
    mac: &MacAddr,
    local: Ipv4Addr,
    prefix_len: u8,
) -> Result<Ipv4Addr, &'static str> {
    let look = look
        .filter(|l| l.network_key.eq_ignore_ascii_case(current_key))
        .ok_or("NOT_FOUND")?;
    let ip = *look.ips.get(mac).ok_or("NOT_FOUND")?;
    ping_target(ip, local, prefix_len)
}

/// True when `target` lies in the subnet of `local`/`prefix_len`. A prefix above 32 never matches.
pub fn in_subnet(target: Ipv4Addr, local: Ipv4Addr, prefix_len: u8) -> bool {
    if prefix_len > 32 {
        return false;
    }
    let mask = u32::MAX.checked_shl(32 - u32::from(prefix_len)).unwrap_or(0);
    u32::from(target) & mask == u32::from(local) & mask
}

/// Closes the ICMP handle on every path out of `ping_once`.
pub(crate) struct IcmpHandle(pub(crate) HANDLE);

impl Drop for IcmpHandle {
    fn drop(&mut self) {
        // SAFETY: the handle came from IcmpCreateFile and is closed exactly once, here.
        let _ = unsafe { IcmpCloseHandle(self.0) };
    }
}

/// Sends one ICMP echo request and waits up to `timeout_ms`. A timeout or an ICMP
/// "unreachable" answer is `reachable: false`; any other API failure is `ScanError::Os`.
/// Blocking: call it from `spawn_blocking`.
pub fn ping_once(target: Ipv4Addr, timeout_ms: u32) -> Result<PingResult, ScanError> {
    // SAFETY: IcmpCreateFile takes no arguments; the binding checks the returned handle.
    let raw = unsafe { IcmpCreateFile() }.map_err(|e| ScanError::Os(e.to_string()))?;
    let handle = IcmpHandle(raw);

    // u64 elements keep the buffer 8-byte aligned, as ICMP_ECHO_REPLY requires.
    const _: () = assert!(REPLY_BUFFER_BYTES >= size_of::<ICMP_ECHO_REPLY>() + PAYLOAD.len() + 8);
    let mut buffer = vec![0u64; REPLY_BUFFER_BYTES / 8];
    let buffer_bytes = (buffer.len() * 8) as u32;

    // SAFETY: handle is valid; PAYLOAD is PAYLOAD.len() bytes; `buffer` is writable for
    // `buffer_bytes` bytes; no options pointer; the address is the IPv4 octets in network order.
    let replies = unsafe {
        IcmpSendEcho(
            handle.0,
            u32::from_ne_bytes(target.octets()),
            PAYLOAD.as_ptr() as *const c_void,
            PAYLOAD.len() as u16,
            None,
            buffer.as_mut_ptr() as *mut c_void,
            buffer_bytes,
            timeout_ms,
        )
    };

    if replies == 0 {
        // SAFETY: reads the calling thread's last-error value; no preconditions.
        let code = unsafe { GetLastError() }.0;
        return classify_ping_failure(code);
    }

    // SAFETY: IcmpSendEcho returned at least one reply, so the start of `buffer` (8-byte
    // aligned, larger than ICMP_ECHO_REPLY) holds an ICMP_ECHO_REPLY it wrote. The struct is
    // copied by value; its Data pointer is never followed.
    let reply = unsafe { std::ptr::read(buffer.as_ptr() as *const ICMP_ECHO_REPLY) };
    if reply.Status == IP_SUCCESS {
        Ok(PingResult { reachable: true, rtt_ms: Some(reply.RoundTripTime) })
    } else {
        Ok(PingResult { reachable: false, rtt_ms: None })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }

    #[test]
    fn in_subnet_accepts_hosts_of_the_local_network() {
        assert!(in_subnet(ip("192.168.50.7"), ip("192.168.50.20"), 24));
        assert!(in_subnet(ip("192.168.50.255"), ip("192.168.50.20"), 24));
        assert!(in_subnet(ip("10.0.7.9"), ip("10.0.5.20"), 22));
    }

    #[test]
    fn in_subnet_rejects_other_networks() {
        assert!(!in_subnet(ip("192.168.51.7"), ip("192.168.50.20"), 24));
        assert!(!in_subnet(ip("203.0.113.5"), ip("192.168.50.20"), 24));
        assert!(!in_subnet(ip("10.0.8.1"), ip("10.0.5.20"), 22));
    }

    #[test]
    fn unreachable_statuses_are_not_reachable() {
        for code in [11002, 11003, 11004, 11005, 11010, 11013, 11014, 11018] {
            assert_eq!(classify_ping_failure(code), Ok(PingResult { reachable: false, rtt_ms: None }), "{code}");
        }
    }

    #[test]
    fn other_failure_codes_are_os_errors_with_the_code() {
        for code in [11001, 11006, 11008, 11050, 5, 0] {
            assert_eq!(
                classify_ping_failure(code),
                Err(ScanError::Os(format!("IcmpSendEcho failed with error {code}"))),
                "{code}"
            );
        }
    }

    #[test]
    fn ping_target_allows_hosts_in_the_subnet() {
        assert_eq!(ping_target(ip("192.168.50.7"), ip("192.168.50.20"), 24), Ok(ip("192.168.50.7")));
        assert_eq!(ping_target(ip("10.0.6.0"), ip("10.0.5.20"), 22), Ok(ip("10.0.6.0")));
    }

    #[test]
    fn ping_target_rejects_outside_network_and_broadcast_addresses() {
        assert_eq!(ping_target(ip("203.0.113.5"), ip("192.168.50.20"), 24), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("192.168.50.0"), ip("192.168.50.20"), 24), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("192.168.50.255"), ip("192.168.50.20"), 24), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("10.0.7.255"), ip("10.0.5.20"), 22), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("10.0.4.0"), ip("10.0.5.20"), 22), Err("NOT_ALLOWED"));
    }

    #[test]
    fn ping_target_small_prefixes_have_no_reserved_addresses() {
        // /31: both addresses are hosts; /32: only the address itself.
        assert_eq!(ping_target(ip("192.168.50.0"), ip("192.168.50.1"), 31), Ok(ip("192.168.50.0")));
        assert_eq!(ping_target(ip("192.168.50.1"), ip("192.168.50.0"), 31), Ok(ip("192.168.50.1")));
        assert_eq!(ping_target(ip("192.168.50.13"), ip("192.168.50.1"), 31), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("192.168.50.20"), ip("192.168.50.20"), 32), Ok(ip("192.168.50.20")));
        assert_eq!(ping_target(ip("192.168.50.21"), ip("192.168.50.20"), 32), Err("NOT_ALLOWED"));
        assert_eq!(ping_target(ip("192.168.50.21"), ip("192.168.50.20"), 33), Err("NOT_ALLOWED"));
    }

    // ---- ping outside, from the in-memory look ----

    const CAFE: &str = "A8:00:00:00:00:01";

    fn mac(s: &str) -> MacAddr {
        s.parse().unwrap()
    }

    fn look(entries: &[(&str, &str)]) -> OutsideLook {
        OutsideLook {
            network_key: CAFE.to_string(),
            ips: entries.iter().map(|(m, i)| (mac(m), ip(i))).collect(),
        }
    }

    #[test]
    fn a_device_in_the_look_is_pinged_at_its_ip() {
        let l = look(&[("A8:00:00:00:00:09", "10.0.0.9")]);
        assert_eq!(
            look_ping_target(Some(&l), CAFE, &mac("A8:00:00:00:00:09"), ip("10.0.0.37"), 24),
            Ok(ip("10.0.0.9"))
        );
    }

    #[test]
    fn a_mac_that_is_not_in_the_look_is_not_found() {
        let l = look(&[("A8:00:00:00:00:09", "10.0.0.9")]);
        assert_eq!(
            look_ping_target(Some(&l), CAFE, &mac("A8:00:00:00:00:0A"), ip("10.0.0.37"), 24),
            Err("NOT_FOUND")
        );
        assert_eq!(look_ping_target(None, CAFE, &mac("A8:00:00:00:00:09"), ip("10.0.0.37"), 24), Err("NOT_FOUND"));
    }

    #[test]
    fn a_look_of_another_network_is_never_used() {
        let l = look(&[("A8:00:00:00:00:09", "10.0.0.9")]);
        for other in ["A8:00:00:00:00:02", "no-mac:10.0.0.0/24"] {
            assert_eq!(
                look_ping_target(Some(&l), other, &mac("A8:00:00:00:00:09"), ip("10.0.0.37"), 24),
                Err("NOT_FOUND"),
                "{other}"
            );
        }
        // the key compares like a MAC: case does not matter
        assert_eq!(
            look_ping_target(Some(&l), &CAFE.to_lowercase(), &mac("A8:00:00:00:00:09"), ip("10.0.0.37"), 24),
            Ok(ip("10.0.0.9"))
        );
    }

    #[test]
    fn a_look_address_outside_the_subnet_or_reserved_is_refused() {
        let l = look(&[
            ("A8:00:00:00:00:01", "10.0.1.5"),
            ("A8:00:00:00:00:02", "10.0.0.0"),
            ("A8:00:00:00:00:03", "10.0.0.255"),
            ("A8:00:00:00:00:04", "203.0.113.5"),
        ]);
        for m in ["A8:00:00:00:00:01", "A8:00:00:00:00:02", "A8:00:00:00:00:03", "A8:00:00:00:00:04"] {
            assert_eq!(
                look_ping_target(Some(&l), CAFE, &mac(m), ip("10.0.0.37"), 24),
                Err("NOT_ALLOWED"),
                "{m}"
            );
        }
    }

    #[test]
    fn in_subnet_edge_prefixes() {
        assert!(in_subnet(ip("203.0.113.5"), ip("192.168.50.20"), 0));
        assert!(in_subnet(ip("192.168.50.20"), ip("192.168.50.20"), 32));
        assert!(!in_subnet(ip("192.168.50.21"), ip("192.168.50.20"), 32));
        // an invalid prefix never matches anything but is also never a panic
        assert!(!in_subnet(ip("192.168.50.21"), ip("192.168.50.20"), 33));
    }

    // ---- ping at home with two networks ----

    fn net(local: &str, prefix: u8, gateway: &str) -> ActionNet {
        ActionNet { local_ip: ip(local), prefix_len: prefix, gateway: Some(ip(gateway)) }
    }

    #[test]
    fn a_device_on_the_upstream_network_is_pinged_with_that_adapters_address_and_prefix() {
        // the upstream network is a /23: 192.168.0.255 is a host there (a broadcast in a /24)
        let nets = vec![net("192.168.50.20", 24, "192.168.50.1"), net("192.168.0.30", 23, "192.168.0.1")];
        assert_eq!(home_ping_target(ip("192.168.1.9"), &nets), Ok(ip("192.168.1.9")));
        assert_eq!(home_ping_target(ip("192.168.0.255"), &nets), Ok(ip("192.168.0.255")));
        assert_eq!(home_ping_target(ip("192.168.1.255"), &nets), Err("NOT_ALLOWED"), "its broadcast");
        assert_eq!(home_ping_target(ip("192.168.0.0"), &nets), Err("NOT_ALLOWED"), "its network address");
        assert_eq!(home_ping_target(ip("192.168.50.7"), &nets), Ok(ip("192.168.50.7")));
    }

    #[test]
    fn an_address_in_neither_home_network_is_refused() {
        let nets = vec![net("192.168.50.20", 24, "192.168.50.1"), net("192.168.1.30", 24, "192.168.1.1")];
        for other in ["10.0.0.9", "192.168.2.9", "203.0.113.5"] {
            assert_eq!(home_ping_target(ip(other), &nets), Err("NOT_ALLOWED"), "{other}");
        }
        // with the primary network alone, the upstream address is refused as before
        assert_eq!(home_ping_target(ip("192.168.1.9"), &nets[..1]), Err("NOT_ALLOWED"));
        assert_eq!(home_ping_target(ip("192.168.1.9"), &[]), Err("NOT_ALLOWED"));
    }
}
