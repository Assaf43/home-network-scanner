use std::net::Ipv4Addr;

use tokio::net::UdpSocket;

use crate::link::{network_for, ActionNet};
use crate::model::MacAddr;
use crate::ping::in_subnet;

const WOL_PORT: u16 = 9;
const SEND_COUNT: usize = 3;

/// The Wake-on-LAN magic packet: 6 bytes of 0xFF followed by the MAC repeated 16 times.
pub fn magic_packet(mac: &MacAddr) -> [u8; 102] {
    let mut p = [0xFFu8; 102];
    for i in 0..16 {
        p[6 + i * 6..12 + i * 6].copy_from_slice(&mac.0);
    }
    p
}

/// The broadcast address of the subnet holding `local`. A prefix above 32 is invalid and
/// gives `local` back unchanged, like /32.
pub fn subnet_broadcast(local: Ipv4Addr, prefix_len: u8) -> Ipv4Addr {
    if prefix_len > 32 {
        return local;
    }
    let host_mask = u32::MAX.checked_shr(u32::from(prefix_len)).unwrap_or(0);
    Ipv4Addr::from(u32::from(local) | host_mask)
}

/// Whether a device may be woken: never any of this PC's own adapters, never the gateway, and
/// only a device whose last known IP is inside the current subnet (`local_ip`/`prefix_len`).
/// A device with no known last IP, or one last seen on another network, is refused.
pub fn wake_allowed(
    target_mac: &MacAddr,
    this_pc_macs: &[MacAddr],
    target_last_ip: Option<Ipv4Addr>,
    gateway_ip: Option<Ipv4Addr>,
    local_ip: Ipv4Addr,
    prefix_len: u8,
) -> Result<(), &'static str> {
    let Some(last_ip) = target_last_ip else {
        return Err("NOT_ALLOWED");
    };
    let is_gateway = gateway_ip == Some(last_ip);
    if this_pc_macs.contains(target_mac) || is_gateway || !in_subnet(last_ip, local_ip, prefix_len) {
        Err("NOT_ALLOWED")
    } else {
        Ok(())
    }
}

/// The network a Wake-on-LAN packet for `target_mac` goes to: the scanned home network that holds
/// its stored last IP, then `wake_allowed` on that network (never this PC, never that network's
/// gateway, only inside its subnet). Never any of `router_macs` (the main router, the upstream
/// router) either. No last IP, or one in none of `nets` → `Err("NOT_ALLOWED")`.
pub fn wake_target<'a>(
    target_mac: &MacAddr,
    this_pc_macs: &[MacAddr],
    router_macs: &[MacAddr],
    target_last_ip: Option<Ipv4Addr>,
    nets: &'a [ActionNet],
) -> Result<&'a ActionNet, &'static str> {
    if router_macs.contains(target_mac) {
        return Err("NOT_ALLOWED");
    }
    let last_ip = target_last_ip.ok_or("NOT_ALLOWED")?;
    let net = network_for(last_ip, nets).ok_or("NOT_ALLOWED")?;
    wake_allowed(target_mac, this_pc_macs, Some(last_ip), net.gateway, net.local_ip, net.prefix_len)?;
    Ok(net)
}

/// Sends the magic packet 3 times to the subnet broadcast address and to 255.255.255.255
/// (UDP port 9), from a socket bound to `local` (this PC's address on that network, so the packet
/// leaves through that network's adapter). Errors are ignored; nothing is read back.
pub async fn send_wake(mac: &MacAddr, local: Ipv4Addr, broadcast: Ipv4Addr) {
    let Ok(socket) = UdpSocket::bind((local, 0)).await else {
        return;
    };
    if socket.set_broadcast(true).is_err() {
        return;
    }
    let packet = magic_packet(mac);
    for _ in 0..SEND_COUNT {
        let _ = socket.send_to(&packet, (broadcast, WOL_PORT)).await;
        let _ = socket.send_to(&packet, (Ipv4Addr::BROADCAST, WOL_PORT)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn magic_packet_is_ff_x6_then_mac_x16() {
        let mac: MacAddr = "A4:5E:60:00:00:01".parse().unwrap();
        let p = magic_packet(&mac);
        assert_eq!(p.len(), 102);
        assert!(p[..6].iter().all(|&b| b == 0xFF));
        for i in 0..16 {
            assert_eq!(&p[6 + i * 6..12 + i * 6], &mac.0);
        }
    }

    fn mac(s: &str) -> MacAddr {
        s.parse().unwrap()
    }
    fn ip(s: &str) -> Ipv4Addr {
        s.parse().unwrap()
    }
    const LOCAL: &str = "192.168.50.20";

    #[test]
    fn wake_is_refused_for_this_pc_and_the_gateway() {
        let pc = mac("AA:AA:AA:00:00:20");
        let other = mac("A4:5E:60:00:00:01");
        let gw = Some(ip("192.168.50.1"));
        assert_eq!(wake_allowed(&pc, &[pc], Some(ip("192.168.50.20")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
        assert_eq!(wake_allowed(&other, &[pc], Some(ip("192.168.50.1")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
    }

    #[test]
    fn wake_is_refused_for_any_adapter_of_this_pc_not_only_the_active_one() {
        let wifi = mac("AA:AA:AA:00:00:20");
        let cable = mac("AA:AA:AA:00:00:21");
        let gw = Some(ip("192.168.50.1"));
        assert_eq!(wake_allowed(&wifi, &[cable, wifi], Some(ip("192.168.50.20")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
        assert_eq!(wake_allowed(&wifi, &[cable, wifi], Some(ip("192.168.50.30")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
    }

    #[test]
    fn wake_is_allowed_for_a_normal_device_in_the_subnet() {
        let pc = mac("AA:AA:AA:00:00:20");
        let other = mac("A4:5E:60:00:00:01");
        let gw = Some(ip("192.168.50.1"));
        assert_eq!(wake_allowed(&other, &[pc], Some(ip("192.168.50.9")), gw, ip(LOCAL), 24), Ok(()));
        assert_eq!(wake_allowed(&other, &[pc], Some(ip("192.168.50.9")), None, ip(LOCAL), 24), Ok(()));
    }

    #[test]
    fn wake_is_refused_outside_the_current_subnet_and_without_a_last_ip() {
        let pc = mac("AA:AA:AA:00:00:20");
        let other = mac("A4:5E:60:00:00:01");
        let gw = Some(ip("192.168.50.1"));
        assert_eq!(wake_allowed(&other, &[pc], Some(ip("192.168.51.9")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
        assert_eq!(wake_allowed(&other, &[pc], Some(ip("10.0.0.9")), gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
        assert_eq!(wake_allowed(&other, &[pc], None, gw, ip(LOCAL), 24), Err("NOT_ALLOWED"));
    }

    #[test]
    fn broadcast_for_common_prefixes() {
        let ip = |s: &str| s.parse::<Ipv4Addr>().unwrap();
        assert_eq!(subnet_broadcast(ip("192.168.50.20"), 24), ip("192.168.50.255"));
        assert_eq!(subnet_broadcast(ip("10.0.5.20"), 22), ip("10.0.7.255"));
        assert_eq!(subnet_broadcast(ip("192.168.50.20"), 32), ip("192.168.50.20"));
        assert_eq!(subnet_broadcast(ip("192.168.50.20"), 0), ip("255.255.255.255"));
    }

    #[test]
    fn broadcast_with_prefix_above_32_does_not_overflow() {
        let ip: Ipv4Addr = "192.168.50.20".parse().unwrap();
        assert_eq!(subnet_broadcast(ip, 33), ip);
        assert_eq!(subnet_broadcast(ip, 255), ip);
    }

    // ---- wake with two networks ----

    use crate::link::ActionNet;

    fn net(local: &str, prefix: u8, gateway: &str) -> ActionNet {
        ActionNet { local_ip: ip(local), prefix_len: prefix, gateway: Some(ip(gateway)) }
    }

    const MAIN: &str = "A8:00:00:00:00:01";
    const ISP: &str = "A8:00:00:00:01:01";

    fn two() -> Vec<ActionNet> {
        vec![net("192.168.50.20", 24, "192.168.50.1"), net("192.168.1.30", 24, "192.168.1.1")]
    }

    fn pcs() -> Vec<MacAddr> {
        vec![mac("A8:00:00:00:00:20"), mac("A8:00:00:00:01:30")]
    }

    fn routers() -> Vec<MacAddr> {
        vec![mac(MAIN), mac(ISP)]
    }

    #[test]
    fn a_device_on_the_upstream_network_is_woken_through_that_network() {
        let nets = two();
        let tv = mac("A8:00:00:00:01:09");
        assert_eq!(wake_target(&tv, &pcs(), &routers(), Some(ip("192.168.1.9")), &nets), Ok(&nets[1]));
        assert_eq!(subnet_broadcast(nets[1].local_ip, nets[1].prefix_len), ip("192.168.1.255"));
        let pc_at_home = mac("A8:00:00:00:00:07");
        assert_eq!(wake_target(&pc_at_home, &pcs(), &routers(), Some(ip("192.168.50.7")), &nets), Ok(&nets[0]));
    }

    #[test]
    fn a_device_in_neither_network_or_without_a_last_ip_is_refused() {
        let nets = two();
        let tv = mac("A8:00:00:00:01:09");
        assert_eq!(wake_target(&tv, &pcs(), &routers(), Some(ip("10.0.0.9")), &nets), Err("NOT_ALLOWED"));
        assert_eq!(wake_target(&tv, &pcs(), &routers(), None, &nets), Err("NOT_ALLOWED"));
        // with the primary network alone, an upstream address is refused as before
        assert_eq!(wake_target(&tv, &pcs(), &routers(), Some(ip("192.168.1.9")), &nets[..1]), Err("NOT_ALLOWED"));
    }

    #[test]
    fn never_this_pc_the_main_router_or_the_upstream_router() {
        let nets = two();
        for pc in pcs() {
            for last in ["192.168.50.20", "192.168.1.30"] {
                assert_eq!(wake_target(&pc, &pcs(), &routers(), Some(ip(last)), &nets), Err("NOT_ALLOWED"), "{pc} {last}");
            }
        }
        // by MAC, wherever its last address is
        assert_eq!(wake_target(&mac(MAIN), &pcs(), &routers(), Some(ip("192.168.50.1")), &nets), Err("NOT_ALLOWED"));
        assert_eq!(wake_target(&mac(MAIN), &pcs(), &routers(), Some(ip("192.168.1.20")), &nets), Err("NOT_ALLOWED"));
        assert_eq!(wake_target(&mac(ISP), &pcs(), &routers(), Some(ip("192.168.1.1")), &nets), Err("NOT_ALLOWED"));
        // and by address: each network's gateway, even under a MAC not known as a router
        let unknown = mac("A8:00:00:00:09:09");
        assert_eq!(wake_target(&unknown, &pcs(), &[], Some(ip("192.168.1.1")), &nets), Err("NOT_ALLOWED"));
        assert_eq!(wake_target(&unknown, &pcs(), &[], Some(ip("192.168.50.1")), &nets), Err("NOT_ALLOWED"));
    }
}
