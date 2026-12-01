use std::net::Ipv4Addr;
use std::time::Duration;

use tokio::net::UdpSocket;

const DISCARD_PORT: u16 = 9;
const SETTLE: Duration = Duration::from_millis(1500);

/// Every host address of the local subnet except the network address, the broadcast
/// address and `local`, sorted ascending. Networks larger than /22 fall back to the /24
/// holding `local`; /31, /32 and anything above 32 give an empty list.
pub fn sweep_targets(local: Ipv4Addr, prefix_len: u8) -> Vec<Ipv4Addr> {
    if prefix_len > 30 {
        return Vec::new();
    }
    let prefix = if prefix_len < 22 { 24 } else { prefix_len };
    let mask: u32 = u32::MAX << (32 - prefix);
    let me = u32::from(local);
    let net = me & mask;
    let bcast = net | !mask;
    ((net + 1)..bcast)
        .filter(|&a| a != me)
        .map(Ipv4Addr::from)
        .collect()
}

/// Sweeps one or more networks: for each `(local, targets)` pair, one 1-byte UDP datagram to
/// port 9 of every target from a socket bound to `local` (this PC's address on that network, so
/// it leaves through that network's adapter), so Windows resolves their MAC addresses into the
/// neighbor table; then one wait of 1500 ms for the answers to land. Send errors are ignored (a
/// socket that cannot be bound sends nothing); nothing is read back.
pub async fn poke(sweeps: &[(Ipv4Addr, Vec<Ipv4Addr>)]) {
    if sweeps.iter().all(|(_, targets)| targets.is_empty()) {
        return;
    }
    for (local, targets) in sweeps.iter().filter(|(_, t)| !t.is_empty()) {
        let Ok(socket) = UdpSocket::bind((*local, 0)).await else {
            continue;
        };
        for ip in targets {
            let _ = socket.send_to(&[0u8], (*ip, DISCARD_PORT)).await;
        }
    }
    tokio::time::sleep(SETTLE).await;
}

/// Sends the sweep's 1-byte datagram to `ip` alone (port 9) from `local` (this PC's address on
/// that network; `0.0.0.0` lets Windows choose) and returns at once. Used to make Windows resolve
/// a gateway's MAC. One UDP send on a std socket does not wait, so it is also called from async
/// code. Send errors are ignored.
pub fn poke_one(local: Ipv4Addr, ip: Ipv4Addr) {
    if let Ok(socket) = std::net::UdpSocket::bind((local, 0)) {
        let _ = socket.send_to(&[0u8], (ip, DISCARD_PORT));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slash24_gives_253_targets_without_self_network_broadcast() {
        let t = sweep_targets("192.168.50.20".parse().unwrap(), 24);
        assert_eq!(t.len(), 253);
        assert!(!t.contains(&"192.168.50.20".parse().unwrap()));
        assert!(!t.contains(&"192.168.50.0".parse().unwrap()));
        assert!(!t.contains(&"192.168.50.255".parse().unwrap()));
    }
    #[test]
    fn slash22_is_swept_fully() {
        assert_eq!(sweep_targets("10.0.1.20".parse().unwrap(), 22).len(), 1021);
    }
    #[test]
    fn networks_larger_than_slash22_fall_back_to_local_slash24() {
        let t = sweep_targets("10.4.7.20".parse().unwrap(), 8);
        assert_eq!(t.len(), 253);
        assert!(t.iter().all(|ip| ip.octets()[..3] == [10, 4, 7]));
    }
    #[test]
    fn slash31_and_slash32_give_no_targets() {
        assert!(sweep_targets("192.168.50.20".parse().unwrap(), 32).is_empty());
    }
    #[test]
    fn slash31_gives_no_targets() {
        assert!(sweep_targets("192.168.50.20".parse().unwrap(), 31).is_empty());
    }
    #[test]
    fn slash25_gives_125_targets_in_the_local_half() {
        let t = sweep_targets("192.168.50.200".parse().unwrap(), 25);
        assert_eq!(t.len(), 125);
        assert!(t.iter().all(|ip| (129..=254).contains(&ip.octets()[3])));
        assert!(!t.contains(&"192.168.50.200".parse().unwrap()));
    }
    #[test]
    fn prefix_above_32_gives_no_targets_without_panic() {
        assert!(sweep_targets("192.168.50.20".parse().unwrap(), 33).is_empty());
        assert!(sweep_targets("192.168.50.20".parse().unwrap(), 255).is_empty());
    }
    #[test]
    fn targets_are_sorted_ascending() {
        let t = sweep_targets("10.0.1.20".parse().unwrap(), 22);
        assert!(t.windows(2).all(|w| w[0] < w[1]));
    }
}
