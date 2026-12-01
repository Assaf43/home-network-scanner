//! The upstream probe: an ICMP echo with TTL 2 to a documentation address (a second one when the
//! first names no hop), sent at home only, to learn the address of the router in front of the
//! main router. Pure rules plus a thin FFI wrapper around the existing ICMP API.

use std::ffi::c_void;
use std::mem::size_of;
use std::net::Ipv4Addr;
use std::sync::Mutex;

use windows::Win32::Foundation::GetLastError;
use windows::Win32::NetworkManagement::IpHelper::{
    IcmpCreateFile, IcmpSendEcho2Ex, ICMP_ECHO_REPLY, IP_OPTION_INFORMATION, IP_TTL_EXPIRED_TRANSIT,
};
use windows::Win32::System::IO::IO_STATUS_BLOCK;

use crate::error::ScanError;
use crate::ping::IcmpHandle;

/// The probe's destination: a documentation address (TEST-NET-1) that no real host has. The echo
/// never reaches it: it expires at the second router on the way.
pub const PROBE_TARGET: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 1);
/// The echo expires at the second hop: the first is the main router, the second the one in front.
pub const PROBE_TTL: u8 = 2;
/// How long each probe echo waits for the "TTL expired in transit" answer.
pub const PROBE_TIMEOUT_MS: u32 = 1000;

const PAYLOAD: [u8; 8] = *b"netorbit";
/// Reply buffer: one ICMP_ECHO_REPLY plus room for the payload, an ICMP error and the
/// IO_STATUS_BLOCK of `IcmpSendEcho2Ex` (checked in `send_echo`).
const REPLY_BUFFER_BYTES: usize = 128;

/// True for a private IPv4 address: 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16.
pub fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// The upstream router from what the probe heard: only a private address counts (a public hop
/// is the provider's network, not a router in the home).
pub fn upstream_hop(heard: Option<Ipv4Addr>) -> Option<Ipv4Addr> {
    heard.filter(|ip| is_private_v4(*ip))
}

/// The hop's address from one ICMP reply: set only for "TTL expired in transit" from a real
/// address; an echo reply or any other status says nothing about the second hop.
pub fn hop_from_reply(status: u32, address: Ipv4Addr) -> Option<Ipv4Addr> {
    (status == IP_TTL_EXPIRED_TRANSIT && !address.is_unspecified()).then_some(address)
}

/// A probe that found nothing may run again on the same network after this many seconds.
pub const PROBE_RETRY_SECS: i64 = 600;

/// The probe result of this run for one primary network (memory only): the network key it was
/// made on, the upstream router it found (`None` for "nothing" and for a failed probe) and when
/// it ran (Unix seconds).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeMemo {
    pub key: String,
    pub hop: Option<Ipv4Addr>,
    pub at: i64,
}

/// The remembered probe result for network `key` at `now`: `Some(hop)` when it is to be reused,
/// `None` when the probe has to run. A found hop is reused for the run (until the primary
/// network changes); "nothing" only for `PROBE_RETRY_SECS` (a clock that went backwards is
/// never fresh).
pub fn cached_probe(memo: Option<&ProbeMemo>, key: &str, now: i64) -> Option<Option<Ipv4Addr>> {
    let m = memo.filter(|m| m.key.eq_ignore_ascii_case(key))?;
    let fresh = m.hop.is_some() || (now >= m.at && now - m.at < PROBE_RETRY_SECS);
    fresh.then_some(m.hop)
}

/// The hop the last probe of this run found on network `key`, without probing and without any
/// age rule (the place report reads it; only a home scan probes).
pub fn remembered_hop(memo: Option<&ProbeMemo>, key: &str) -> Option<Ipv4Addr> {
    memo.filter(|m| m.key.eq_ignore_ascii_case(key)).and_then(|m| m.hop)
}

/// What one probe echo returned: the status and address of the first reply in the buffer, and
/// the thread's last error when the call reported no reply (`None` when it reported one).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EchoReply {
    pub status: u32,
    pub address: Ipv4Addr,
    pub call_error: Option<u32>,
}

/// One probe may send a second echo, right after the first returns, only when the first named
/// no hop (a timeout or any other status than "TTL expired in transit" from a real address).
pub fn send_second_echo(first: &EchoReply) -> bool {
    hop_from_reply(first.status, first.address).is_none()
}

/// The hop the probe heard: the first echo that named one.
pub fn hop_of(echoes: &[EchoReply]) -> Option<Ipv4Addr> {
    echoes.iter().find_map(|e| hop_from_reply(e.status, e.address))
}

/// The log line of a probe that ended with nothing: the raw status of each echo (and the call's
/// error code when it reported no reply), or the OS / thread error. Never an address.
pub fn nothing_note(echoes: &Result<Vec<EchoReply>, String>, heard: Option<Ipv4Addr>) -> String {
    let detail = match echoes {
        Err(e) => e.clone(),
        Ok(_) if heard.is_some() => "the second hop is not a private address".to_string(),
        Ok(list) if list.is_empty() => "no echo was sent".to_string(),
        Ok(list) => list
            .iter()
            .enumerate()
            .map(|(i, e)| match e.call_error {
                Some(code) => format!("echo {} status {} (call error {code})", i + 1, e.status),
                None => format!("echo {} status {}", i + 1, e.status),
            })
            .collect::<Vec<_>>()
            .join(", "),
    };
    format!("upstream probe found nothing: {detail}")
}

/// Sends the probe from `source` (the primary adapter's address): one echo, and a second one
/// right after it when `send_second_echo` says so; at most two. Blocking: call it from
/// `spawn_blocking`.
pub fn probe_echoes(source: Ipv4Addr) -> Result<Vec<EchoReply>, ScanError> {
    // SAFETY: IcmpCreateFile takes no arguments; the binding checks the returned handle.
    let raw = unsafe { IcmpCreateFile() }.map_err(|e| ScanError::Os(e.to_string()))?;
    let handle = IcmpHandle(raw);
    let first = send_echo(&handle, source);
    let mut echoes = vec![first];
    if send_second_echo(&first) {
        echoes.push(send_echo(&handle, source));
    }
    Ok(echoes)
}

/// One echo with TTL 2 to `PROBE_TARGET` from `source`, waiting up to `PROBE_TIMEOUT_MS`.
fn send_echo(handle: &IcmpHandle, source: Ipv4Addr) -> EchoReply {
    // IcmpSendEcho2* needs room for one ICMP_ECHO_REPLY, the payload, 8 bytes for an ICMP error
    // and an IO_STATUS_BLOCK in the reply buffer.
    const _: () = assert!(
        REPLY_BUFFER_BYTES >= size_of::<ICMP_ECHO_REPLY>() + PAYLOAD.len() + 8 + size_of::<IO_STATUS_BLOCK>()
    );
    // u64 elements keep the buffer 8-byte aligned, as ICMP_ECHO_REPLY requires; zeroed, so an
    // untouched buffer reads as status 0 (success) from 0.0.0.0, which is never a hop.
    let mut buffer = vec![0u64; REPLY_BUFFER_BYTES / 8];
    let buffer_bytes = (buffer.len() * 8) as u32;
    let options = IP_OPTION_INFORMATION { Ttl: PROBE_TTL, ..Default::default() };

    // SAFETY: handle is valid; no event and no APC routine (synchronous call); PAYLOAD is
    // PAYLOAD.len() bytes; `options` lives for the call; `buffer` is writable for
    // `buffer_bytes` bytes; addresses are the IPv4 octets in network order.
    let replies = unsafe {
        IcmpSendEcho2Ex(
            handle.0,
            None,
            None,
            None,
            u32::from_ne_bytes(source.octets()),
            u32::from_ne_bytes(PROBE_TARGET.octets()),
            PAYLOAD.as_ptr() as *const c_void,
            PAYLOAD.len() as u16,
            Some(&options),
            buffer.as_mut_ptr() as *mut c_void,
            buffer_bytes,
            PROBE_TIMEOUT_MS,
        )
    };
    // SAFETY: reads the calling thread's last-error value; no preconditions.
    let call_error = (replies == 0).then(|| unsafe { GetLastError() }.0);
    // The reply count is not trusted: Windows reports "TTL expired" either as one reply with
    // that status or as a failed call with the reply still written. The buffer is read in both
    // cases; only its first two u32 fields (address, status) are used, which are laid out alike
    // in the 32- and 64-bit reply structures.
    // SAFETY: the buffer is 8-byte aligned, initialised and larger than ICMP_ECHO_REPLY; the
    // struct is copied by value and its Data pointer is never followed.
    let reply = unsafe { std::ptr::read(buffer.as_ptr() as *const ICMP_ECHO_REPLY) };
    EchoReply { status: reply.Status, address: Ipv4Addr::from(reply.Address.to_ne_bytes()), call_error }
}

/// The upstream router of the primary network `key`, probing from `source` only when
/// `cached_probe` says so: this run has not probed this network yet, or the last probe found
/// nothing `PROBE_RETRY_SECS` ago or more (one probe: at most two echoes, `probe_echoes`). The
/// result, also "nothing" or a failed probe, is remembered for `key` (memory only); a probe that ends
/// with nothing writes one log line (`nothing_note`). The probe runs on a blocking thread; no
/// lock is held across it.
pub async fn upstream_router(
    cache: &Mutex<Option<ProbeMemo>>,
    key: &str,
    source: Ipv4Addr,
) -> Result<Option<Ipv4Addr>, String> {
    let memo = cache.lock().map_err(|_| "STATE: probe lock poisoned".to_string())?.clone();
    if let Some(hop) = cached_probe(memo.as_ref(), key, crate::scan::unix_now()) {
        return Ok(hop);
    }
    let echoes = match tauri::async_runtime::spawn_blocking(move || probe_echoes(source)).await {
        Ok(result) => result.map_err(|e| e.to_string()),
        Err(e) => Err(format!("OS: {e}")),
    };
    let heard = echoes.as_ref().ok().and_then(|list| hop_of(list));
    let hop = upstream_hop(heard);
    if hop.is_none() {
        eprintln!("{}", nothing_note(&echoes, heard));
    }
    *cache.lock().map_err(|_| "STATE: probe lock poisoned".to_string())? =
        Some(ProbeMemo { key: key.to_string(), hop, at: crate::scan::unix_now() });
    Ok(hop)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }

    #[test]
    fn the_three_private_ranges_and_their_boundaries() {
        for inside in [
            "10.0.0.0", "10.0.0.1", "10.255.255.255",
            "172.16.0.0", "172.16.0.1", "172.31.255.255",
            "192.168.0.0", "192.168.1.1", "192.168.255.255",
        ] {
            assert!(is_private_v4(ip(inside)), "{inside}");
        }
        for outside in [
            "9.255.255.255", "11.0.0.0",
            "172.15.255.255", "172.32.0.0",
            "192.167.255.255", "192.169.0.0",
        ] {
            assert!(!is_private_v4(ip(outside)), "{outside}");
        }
    }

    #[test]
    fn public_documentation_loopback_and_link_local_are_not_private() {
        for other in [
            "203.0.113.77", "198.51.100.9", "192.0.2.1", // public and documentation
            "127.0.0.1", "169.254.1.1", "0.0.0.0", "255.255.255.255", "100.64.0.1", "224.0.0.1",
        ] {
            assert!(!is_private_v4(ip(other)), "{other}");
        }
    }

    #[test]
    fn only_a_private_hop_is_an_upstream_router() {
        assert_eq!(upstream_hop(Some(ip("192.168.1.1"))), Some(ip("192.168.1.1")));
        assert_eq!(upstream_hop(Some(ip("10.0.0.138"))), Some(ip("10.0.0.138")));
        assert_eq!(upstream_hop(Some(ip("172.20.0.1"))), Some(ip("172.20.0.1")));
        // a public hop is the provider's network; the documentation address never counts
        assert_eq!(upstream_hop(Some(ip("203.0.113.1"))), None);
        assert_eq!(upstream_hop(Some(PROBE_TARGET)), None);
        assert_eq!(upstream_hop(Some(ip("127.0.0.1"))), None);
        assert_eq!(upstream_hop(Some(ip("169.254.0.1"))), None);
        assert_eq!(upstream_hop(None), None);
    }

    #[test]
    fn only_ttl_expired_in_transit_names_the_hop() {
        assert_eq!(IP_TTL_EXPIRED_TRANSIT, 11013);
        assert_eq!(hop_from_reply(11013, ip("192.168.1.1")), Some(ip("192.168.1.1")));
        assert_eq!(hop_from_reply(11013, ip("0.0.0.0")), None, "an untouched buffer");
        assert_eq!(hop_from_reply(0, ip("192.0.2.1")), None, "an echo reply is no hop");
        for status in [11010, 11003, 11014, 11002] {
            assert_eq!(hop_from_reply(status, ip("192.168.1.1")), None, "{status}");
        }
    }

    #[test]
    fn the_probe_runs_once_per_network_key_and_remembers_failures() {
        // One probe (at most two echoes) per primary network key; what it found is reused for
        // that key for the run, "nothing" (also a failure) for `PROBE_RETRY_SECS`.
        let key = "A8:00:00:00:00:01";
        // never probed in this run: probe
        assert_eq!(cached_probe(None, key, 1_000), None);
        // a found hop: never again on this network, however old
        let found = ProbeMemo { key: key.into(), hop: Some(ip("192.168.1.1")), at: 1_000 };
        assert_eq!(cached_probe(Some(&found), key, 1_000), Some(Some(ip("192.168.1.1"))));
        assert_eq!(cached_probe(Some(&found), &key.to_lowercase(), 1_000), Some(Some(ip("192.168.1.1"))));
        assert_eq!(cached_probe(Some(&found), key, 1_000 + 100_000), Some(Some(ip("192.168.1.1"))));
        let nothing = ProbeMemo { key: key.into(), hop: None, at: 1_000 };
        assert_eq!(cached_probe(Some(&nothing), key, 1_000), Some(None), "nothing / a failure is cached");
        // a new primary gateway: probe again
        assert_eq!(cached_probe(Some(&found), "A8:00:00:00:00:02", 1_000), None);
        assert_eq!(cached_probe(Some(&nothing), "A8:00:00:00:00:02", 1_000), None);
    }

    #[test]
    fn nothing_is_probed_again_after_ten_minutes() {
        assert_eq!(PROBE_RETRY_SECS, 600);
        let key = "A8:00:00:00:00:01";
        let nothing = ProbeMemo { key: key.into(), hop: None, at: 1_000 };
        assert_eq!(cached_probe(Some(&nothing), key, 1_000 + 599), Some(None));
        assert_eq!(cached_probe(Some(&nothing), key, 1_000 + 600), None, "due again");
        assert_eq!(cached_probe(Some(&nothing), key, 1_000 + 5_000), None);
        // a clock that went backwards is never fresh: due again (the new probe resets the time)
        assert_eq!(cached_probe(Some(&nothing), key, 900), None);
    }

    #[test]
    fn the_remembered_hop_is_read_without_any_age_rule() {
        let key = "A8:00:00:00:00:01";
        let found = ProbeMemo { key: key.into(), hop: Some(ip("192.168.1.1")), at: 1_000 };
        assert_eq!(remembered_hop(Some(&found), key), Some(ip("192.168.1.1")));
        assert_eq!(remembered_hop(Some(&found), &key.to_lowercase()), Some(ip("192.168.1.1")));
        assert_eq!(remembered_hop(Some(&found), "A8:00:00:00:00:02"), None, "another primary network");
        let nothing = ProbeMemo { key: key.into(), hop: None, at: 1_000 };
        assert_eq!(remembered_hop(Some(&nothing), key), None);
        assert_eq!(remembered_hop(None, key), None);
    }

    fn echo(status: u32, address: &str, call_error: Option<u32>) -> EchoReply {
        EchoReply { status, address: ip(address), call_error }
    }

    #[test]
    fn a_second_echo_only_when_the_first_named_no_hop() {
        assert!(!send_second_echo(&echo(11013, "192.168.1.1", None)), "the first one found the hop");
        assert!(!send_second_echo(&echo(11013, "203.0.113.1", None)), "a hop was named (classified later)");
        assert!(send_second_echo(&echo(11010, "0.0.0.0", Some(11010))), "timeout");
        assert!(send_second_echo(&echo(0, "0.0.0.0", Some(11050))), "call failed, untouched buffer");
        assert!(send_second_echo(&echo(0, "192.0.2.1", None)), "an echo reply names no hop");
        assert!(send_second_echo(&echo(11013, "0.0.0.0", None)), "TTL expired without an address");
        assert!(send_second_echo(&echo(11003, "192.168.1.1", None)), "another status");
    }

    #[test]
    fn the_hop_is_the_first_echo_that_names_one() {
        let timeout = echo(11010, "0.0.0.0", Some(11010));
        assert_eq!(hop_of(&[timeout, echo(11013, "192.168.1.1", None)]), Some(ip("192.168.1.1")));
        assert_eq!(hop_of(&[echo(11013, "192.168.1.1", None)]), Some(ip("192.168.1.1")));
        assert_eq!(hop_of(&[timeout, timeout]), None);
        assert_eq!(hop_of(&[]), None);
    }

    #[test]
    fn a_probe_that_found_nothing_says_why_without_addresses() {
        let echoes = Ok(vec![echo(11010, "0.0.0.0", Some(11010)), echo(11003, "192.168.1.1", None)]);
        assert_eq!(
            nothing_note(&echoes, None),
            "upstream probe found nothing: echo 1 status 11010 (call error 11010), echo 2 status 11003"
        );
        let public = Ok(vec![echo(11013, "203.0.113.1", None)]);
        assert_eq!(
            nothing_note(&public, Some(ip("203.0.113.1"))),
            "upstream probe found nothing: the second hop is not a private address"
        );
        assert_eq!(
            nothing_note(&Err("OS: IcmpCreateFile failed".into()), None),
            "upstream probe found nothing: OS: IcmpCreateFile failed"
        );
        assert_eq!(nothing_note(&Ok(vec![]), None), "upstream probe found nothing: no echo was sent");
    }

    /// Runs the upstream probe once (one echo with TTL 2 to 192.0.2.1 from this PC's primary
    /// adapter, a second one only if the first named no hop) and prints what came back, redacted.
    /// No sweep, no store.
    /// Run with `cargo test --offline --lib -- --ignored --nocapture runs_the_upstream_probe_once`.
    #[test]
    #[ignore]
    fn runs_the_upstream_probe_once() {
        let adapter = crate::adapter::active_adapter().expect("adapter");
        let kind = |a: Ipv4Addr| if is_private_v4(a) { "<private address>" } else { "<public address>" };
        let echoes = probe_echoes(adapter.local_ip).map_err(|e| e.to_string());
        if let Ok(list) = &echoes {
            for (i, e) in list.iter().enumerate() {
                let address = if e.address.is_unspecified() { "<nothing>" } else { kind(e.address) };
                println!("echo {}: status {}, call error {:?}, address {address}", i + 1, e.status, e.call_error);
            }
        }
        let heard = echoes.as_ref().ok().and_then(|l| hop_of(l));
        let hop = upstream_hop(heard);
        match hop {
            Some(a) => println!("upstream router: {}", kind(a)),
            None => println!("{}", nothing_note(&echoes, heard)),
        }
        println!("hop equals the primary gateway: {}", hop.is_some() && hop == adapter.gateway);
    }
}
