use std::fmt;
use std::net::Ipv4Addr;
use std::str::FromStr;

use serde::Serialize;

/// A 48-bit MAC address. Displays and parses as `AA:BB:CC:DD:EE:FF`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct MacAddr(pub [u8; 6]);

/// Returned when a string is not a valid `AA:BB:CC:DD:EE:FF` MAC address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacParseError;

impl fmt::Display for MacParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid MAC address")
    }
}

impl std::error::Error for MacParseError {}

impl fmt::Display for MacAddr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let b = &self.0;
        write!(
            f,
            "{:02X}:{:02X}:{:02X}:{:02X}:{:02X}:{:02X}",
            b[0], b[1], b[2], b[3], b[4], b[5]
        )
    }
}

impl FromStr for MacAddr {
    type Err = MacParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let mut bytes = [0u8; 6];
        let mut parts = s.split(':');
        for byte in bytes.iter_mut() {
            let part = parts.next().ok_or(MacParseError)?;
            if part.len() != 2 || !part.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(MacParseError);
            }
            *byte = u8::from_str_radix(part, 16).map_err(|_| MacParseError)?;
        }
        if parts.next().is_some() {
            return Err(MacParseError);
        }
        Ok(MacAddr(bytes))
    }
}

/// One entry of the ARP/neighbor table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Neighbor {
    pub ip: Ipv4Addr,
    pub mac: MacAddr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionKind {
    Wired,
    Wifi,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub local_ip: String,
    pub prefix_len: u8,
    pub gateway_ip: Option<String>,
    pub dns_servers: Vec<String>,
    pub connection: ConnectionKind,
    pub link_speed_mbps: Option<u64>,
    pub ipv6_enabled: bool,
    /// The second adapter of this PC, set only when its network is part of home and was scanned
    /// with the primary one (card 4 and the details popover).
    pub second_adapter: Option<SecondAdapter>,
}

/// A second adapter of this PC whose network is scanned together with the primary one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecondAdapter {
    pub local_ip: String,
    pub prefix_len: u8,
    pub gateway_ip: Option<String>,
    pub connection: ConnectionKind,
    pub link_speed_mbps: Option<u64>,
}

/// How this PC sees a network: through a cable, Wi-Fi or another kind of adapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkVia {
    Cable,
    Wifi,
    Other,
}

impl NetworkVia {
    /// The way of an adapter of this connection kind.
    pub fn of(kind: ConnectionKind) -> NetworkVia {
        match kind {
            ConnectionKind::Wired => NetworkVia::Cable,
            ConnectionKind::Wifi => NetworkVia::Wifi,
            ConnectionKind::Other => NetworkVia::Other,
        }
    }
}

/// The part a scanned network plays: the primary adapter's network (behind the main router) or
/// the upstream network (the ISP router's, in front of the main router).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkRole {
    Primary,
    Upstream,
}

/// One network scanned by this scan. `id` 0 is the primary network, 1 the upstream one; a
/// device's `network` is this id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub id: u8,
    /// The network in CIDR form, for example `192.168.1.0/24`.
    pub subnet: String,
    pub gateway_ip: Option<String>,
    pub gateway_mac: Option<String>,
    /// From the OUI table; never for a randomized MAC.
    pub gateway_vendor: Option<String>,
    pub via: NetworkVia,
    pub role: NetworkRole,
}

/// The router in front of the main router, found by the upstream probe, when this PC has no
/// adapter on its network (its devices cannot be seen).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamRouter {
    pub ip: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub mac: String,
    pub ip: String,
    pub vendor: Option<String>,
    pub name: Option<String>,
    pub known: bool,
    pub randomized_mac: bool,
    pub is_gateway: bool,
    pub is_this_pc: bool,
    pub device_type: Option<String>,
    pub first_seen: i64,
    pub last_seen: i64,
    /// The id of the network (`NetworkInfo::id`) this device was seen on.
    pub network: u8,
    /// The main router only: its address on the upstream network, when it was seen there too.
    pub upstream_ip: Option<String>,
    /// True for the upstream network's router (the ISP router). `is_gateway` stays the main router.
    pub is_upstream_router: bool,
}

/// A device the app remembers that is not in the current scan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineDevice {
    pub mac: String,
    pub last_ip: Option<String>,
    pub vendor: Option<String>,
    pub name: Option<String>,
    pub known: bool,
    pub randomized_mac: bool,
    pub device_type: Option<String>,
    pub first_seen: i64,
    pub last_seen: i64,
    /// The id of the scanned home network that contains `last_ip`.
    pub network: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicIpStatus {
    pub ip: Option<String>,
    pub changed_since_last: bool,
}

/// A device that was in the previous scan but not in the current one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftDevice {
    pub mac: String,
    pub name: Option<String>,
    pub vendor: Option<String>,
    pub last_seen: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub joined: Vec<String>,
    pub left: Vec<String>,
    pub left_devices: Vec<LeftDevice>,
    pub previous_taken_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub taken_at: i64,
    pub host: HostInfo,
    pub public_ip: PublicIpStatus,
    pub devices: Vec<Device>,
    pub offline_devices: Vec<OfflineDevice>,
    pub changes: Changes,
    /// `Home` (recorded in the store) or `Outside` (memory only); never `Unknown`.
    pub place: Place,
    /// What the app knows about the network this scan ran on (the primary one).
    pub network: NetworkFacts,
    /// Every network this scan covered: the primary one first (id 0), then the upstream one
    /// (id 1) when this PC has an adapter on it that is linked to home.
    pub networks: Vec<NetworkInfo>,
    /// The router found in front of the main router when none of `networks` has it as gateway.
    pub upstream: Option<UpstreamRouter>,
}

/// Result of one ping: `rtt_ms` is set only when the device answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub reachable: bool,
    pub rtt_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedResult {
    pub taken_at: i64,
    pub down_mbps: f64,
    pub up_mbps: f64,
    pub ping_ms: f64,
}

/// Where the PC is: on a network the owner called home, on one he chose to look at as
/// "Outside" during this run, or on one he has not answered for yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    Home,
    Outside,
    Unknown,
}

/// Wi-Fi protection: `Open` means no authentication and no cipher.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WifiSecurity {
    Open,
    Secured,
}

/// How Windows classifies the connection (Network List Manager category).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WindowsCategory {
    Public,
    Private,
    Domain,
}

/// What the app knows about the network the PC is on. Any fact that cannot be read is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkFacts {
    /// The Wi-Fi network name; `None` on a cable.
    pub name: Option<String>,
    pub connection: ConnectionKind,
    pub gateway_ip: Option<String>,
    pub gateway_mac: Option<String>,
    /// From the OUI table; never for a randomized MAC.
    pub gateway_vendor: Option<String>,
    pub wifi_security: Option<WifiSecurity>,
    /// Signal quality 0 to 100.
    pub wifi_signal: Option<u8>,
    /// "2.4 GHz", "5 GHz" or "6 GHz".
    pub wifi_band: Option<String>,
    pub windows_category: Option<WindowsCategory>,
}

/// Whether a network reaches the internet through the same line as home: its public IP compared
/// with the public IP of the newest home scan that has one; `Unknown` when either is missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InternetLine {
    Same,
    Different,
    Unknown,
}

/// Why an unknown network looks like home: the same internet line, or the remembered devices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LooksLikeHomeReason {
    Line,
    Devices,
}

/// The question asked on a network that is neither home nor chosen as Outside.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkQuestion {
    pub facts: NetworkFacts,
    /// Remembered devices that are in the OS neighbor table right now (nothing sent).
    pub known_here: u32,
    /// Remembered devices in total.
    pub known_total: u32,
    /// True when the internet line is the same as home's or the device-count rule holds.
    pub looks_like_home: bool,
    /// Which of the two made it look like home (the line first); `None` when it does not.
    pub looks_like_home_reason: Option<LooksLikeHomeReason>,
    /// This network's public IP compared with home's (the address itself is never reported).
    pub internet_line: InternetLine,
    /// False when the gateway MAC is unknown: then only "Outside" can be offered.
    pub can_remember: bool,
    /// True exactly when the gateway's MAC was read and is one the owner forgot
    /// (`link::router_forgotten`); false when it cannot be read.
    pub router_forgotten: bool,
}

/// The question asked at home about a second adapter's network whose gateway is the router the
/// upstream probe found in front of the main router, but on which the main router's MAC is not
/// seen (no proof that it is the home's own upstream network); or whose router the owner forgot
/// (asked whatever the hop and the proof: a forgotten router comes back only by his yes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecondNetworkQuestion {
    /// The Wi-Fi network name of the second adapter; `None` on a cable or when unreadable.
    pub name: Option<String>,
    /// How this PC is connected to that network (the same kind as `NetworkFacts.connection`).
    pub connection: ConnectionKind,
    pub gateway_ip: Option<String>,
    /// Uppercase `AA:BB:CC:DD:EE:FF`; the answer must name it.
    pub gateway_mac: String,
    /// From the OUI table; never for a randomized MAC.
    pub gateway_vendor: Option<String>,
    /// That network's public IP (one lookup through that adapter) compared with home's.
    pub internet_line: InternetLine,
    /// True when the current main router's MAC is in that adapter's neighbor table (the passive
    /// read the proof uses). It can be true only for a router the owner forgot; any other network
    /// where the main router is seen is linked without asking.
    pub main_router_seen: bool,
    /// True exactly when that gateway's MAC is one the owner forgot (`link::router_forgotten`).
    pub router_forgotten: bool,
}

/// The answer of `network_place`: the question is present only for `Unknown`; the second-network
/// question only at a home proven by the router's MAC; `router_silent` is true exactly when the
/// place is `Home` kept only by the grace period (the router's MAC was not read).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceReport {
    pub place: Place,
    pub question: Option<NetworkQuestion>,
    pub second_network: Option<SecondNetworkQuestion>,
    pub router_silent: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn place_report_serializes_lowercase_place_and_camel_case_question() {
        let facts = NetworkFacts {
            name: Some("קפה".into()),
            connection: ConnectionKind::Wifi,
            gateway_ip: Some("10.0.0.1".into()),
            gateway_mac: Some("AA:AA:AA:00:00:01".into()),
            gateway_vendor: None,
            wifi_security: Some(WifiSecurity::Open),
            wifi_signal: Some(80),
            wifi_band: Some("5 GHz".into()),
            windows_category: Some(WindowsCategory::Public),
        };
        let report = PlaceReport {
            place: Place::Unknown,
            question: Some(NetworkQuestion {
                facts,
                known_here: 1,
                known_total: 4,
                looks_like_home: true,
                looks_like_home_reason: Some(LooksLikeHomeReason::Line),
                internet_line: InternetLine::Same,
                can_remember: true,
                router_forgotten: true,
            }),
            second_network: None,
            router_silent: false,
        };
        let v = serde_json::to_value(&report).unwrap();
        assert_eq!(v["place"], "unknown");
        let q = &v["question"];
        assert_eq!(q["knownHere"], 1);
        assert_eq!(q["knownTotal"], 4);
        assert_eq!(q["looksLikeHome"], true);
        assert_eq!(q["looksLikeHomeReason"], "line");
        assert_eq!(q["internetLine"], "same");
        assert_eq!(q["canRemember"], true);
        assert_eq!(q["routerForgotten"], true);
        assert!(v["secondNetwork"].is_null());
        assert_eq!(v["routerSilent"], false);
        let f = &q["facts"];
        assert_eq!(f["name"], "קפה");
        assert_eq!(f["connection"], "wifi");
        assert_eq!(f["gatewayIp"], "10.0.0.1");
        assert_eq!(f["gatewayMac"], "AA:AA:AA:00:00:01");
        assert!(f["gatewayVendor"].is_null());
        assert_eq!(f["wifiSecurity"], "open");
        assert_eq!(f["wifiSignal"], 80);
        assert_eq!(f["wifiBand"], "5 GHz");
        assert_eq!(f["windowsCategory"], "public");
        assert_eq!(serde_json::to_value(Place::Home).unwrap(), "home");
        assert_eq!(serde_json::to_value(Place::Outside).unwrap(), "outside");
        assert_eq!(serde_json::to_value(WifiSecurity::Secured).unwrap(), "secured");
        assert_eq!(serde_json::to_value(WindowsCategory::Private).unwrap(), "private");
        assert_eq!(serde_json::to_value(WindowsCategory::Domain).unwrap(), "domain");
        let home = serde_json::to_value(PlaceReport { place: Place::Home, question: None, second_network: None, router_silent: true })
            .unwrap();
        assert!(home["question"].is_null());
        assert_eq!(home["routerSilent"], true);
        assert_eq!(serde_json::to_value(InternetLine::Different).unwrap(), "different");
        assert_eq!(serde_json::to_value(InternetLine::Unknown).unwrap(), "unknown");
        assert_eq!(serde_json::to_value(LooksLikeHomeReason::Devices).unwrap(), "devices");
        assert!(serde_json::to_value(None::<LooksLikeHomeReason>).unwrap().is_null());
    }

    #[test]
    fn the_second_network_question_serializes_camel_case() {
        let report = PlaceReport {
            place: Place::Home,
            question: None,
            second_network: Some(SecondNetworkQuestion {
                name: Some("רשת למעלה".into()),
                connection: ConnectionKind::Wifi,
                gateway_ip: Some("192.168.1.1".into()),
                gateway_mac: "A8:00:00:00:01:01".into(),
                gateway_vendor: Some("Example Routers Ltd.".into()),
                internet_line: InternetLine::Different,
                main_router_seen: false,
                router_forgotten: false,
            }),
            router_silent: false,
        };
        let v = serde_json::to_value(&report).unwrap();
        let s = &v["secondNetwork"];
        assert_eq!(s["routerForgotten"], false);
        assert_eq!(s["name"], "רשת למעלה");
        assert_eq!(s["gatewayIp"], "192.168.1.1");
        assert_eq!(s["gatewayMac"], "A8:00:00:00:01:01");
        assert_eq!(s["gatewayVendor"], "Example Routers Ltd.");
        assert_eq!(s["internetLine"], "different");
        assert_eq!(s["mainRouterSeen"], false);
        assert_eq!(s["connection"], "wifi");
        assert_eq!(s.as_object().unwrap().len(), 8);
        assert_eq!(v["place"], "home");
        assert!(v["question"].is_null());
    }

    #[test]
    fn mac_round_trips() {
        let m: MacAddr = "a4:5e:60:01:02:03".parse().unwrap();
        assert_eq!(m.to_string(), "A4:5E:60:01:02:03");
    }

    #[test]
    fn mac_rejects_malformed_input() {
        for bad in [
            "",
            "A4:5E:60:01:02",
            "A4:5E:60:01:02:03:04",
            "A4-5E-60-01-02-03",
            "A4:5E:60:01:02:0G",
            "A4:5E:60:01:02:3",
            "+4:5E:60:01:02:03",
        ] {
            assert!(bad.parse::<MacAddr>().is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn serializes_camel_case_and_lowercase_kind() {
        assert_eq!(serde_json::to_string(&ConnectionKind::Wifi).unwrap(), "\"wifi\"");
        let c = Changes {
            joined: vec![],
            left: vec![],
            left_devices: vec![],
            previous_taken_at: Some(5),
        };
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(v["leftDevices"], serde_json::json!([]));
        assert_eq!(v["previousTakenAt"], 5);
    }

    #[test]
    fn snapshot_serializes_offline_devices_in_camel_case() {
        let snap = Snapshot {
            taken_at: 1,
            host: HostInfo {
                local_ip: "192.168.50.20".into(),
                prefix_len: 24,
                gateway_ip: None,
                dns_servers: vec![],
                connection: ConnectionKind::Wired,
                link_speed_mbps: None,
                ipv6_enabled: false,
                second_adapter: None,
            },
            public_ip: PublicIpStatus { ip: None, changed_since_last: false },
            devices: vec![],
            offline_devices: vec![OfflineDevice {
                mac: "AA:AA:AA:00:00:01".into(),
                last_ip: Some("192.168.50.7".into()),
                vendor: None,
                name: Some("Attic".into()),
                known: true,
                randomized_mac: false,
                device_type: Some("tv".into()),
                first_seen: 10,
                last_seen: 20,
                network: 0,
            }],
            changes: Changes { joined: vec![], left: vec![], left_devices: vec![], previous_taken_at: None },
            place: Place::Outside,
            network: NetworkFacts {
                name: Some("קפה".into()),
                connection: ConnectionKind::Wifi,
                gateway_ip: Some("10.0.0.1".into()),
                gateway_mac: Some("AA:AA:AA:00:00:01".into()),
                gateway_vendor: None,
                wifi_security: Some(WifiSecurity::Open),
                wifi_signal: Some(70),
                wifi_band: Some("2.4 GHz".into()),
                windows_category: Some(WindowsCategory::Public),
            },
            networks: vec![],
            upstream: None,
        };
        let v = serde_json::to_value(&snap).unwrap();
        assert_eq!(v["place"], "outside");
        assert_eq!(v["network"]["gatewayMac"], "AA:AA:AA:00:00:01");
        assert_eq!(v["network"]["wifiSecurity"], "open");
        assert_eq!(v["network"]["name"], "קפה");
        let o = &v["offlineDevices"][0];
        assert_eq!(o["lastIp"], "192.168.50.7");
        assert_eq!(o["randomizedMac"], false);
        assert_eq!(o["deviceType"], "tv");
        assert_eq!(o["firstSeen"], 10);
        assert_eq!(o["lastSeen"], 20);
        assert!(o["vendor"].is_null());
    }

    fn device(mac: &str, ip: &str, network: u8) -> Device {
        Device {
            mac: mac.into(),
            ip: ip.into(),
            vendor: None,
            name: None,
            known: true,
            randomized_mac: false,
            is_gateway: false,
            is_this_pc: false,
            device_type: None,
            first_seen: 1,
            last_seen: 2,
            network,
            upstream_ip: None,
            is_upstream_router: false,
        }
    }

    /// A made-up two-network home snapshot (the ISP router's network with the main router behind it).
    fn two_network_snapshot() -> Snapshot {
        let mut main_router = device("A8:00:00:00:00:01", "192.168.50.1", 0);
        main_router.is_gateway = true;
        main_router.upstream_ip = Some("192.168.1.20".into());
        let mut isp_router = device("A8:00:00:00:01:01", "192.168.1.1", 1);
        isp_router.is_upstream_router = true;
        Snapshot {
            taken_at: 1_700_000_000,
            host: HostInfo {
                local_ip: "192.168.50.20".into(),
                prefix_len: 24,
                gateway_ip: Some("192.168.50.1".into()),
                dns_servers: vec!["192.168.50.1".into()],
                connection: ConnectionKind::Wired,
                link_speed_mbps: Some(1000),
                ipv6_enabled: false,
                second_adapter: Some(SecondAdapter {
                    local_ip: "192.168.1.30".into(),
                    prefix_len: 24,
                    gateway_ip: Some("192.168.1.1".into()),
                    connection: ConnectionKind::Wifi,
                    link_speed_mbps: Some(433),
                }),
            },
            public_ip: PublicIpStatus { ip: Some("203.0.113.77".into()), changed_since_last: false },
            devices: vec![
                isp_router,
                device("A8:00:00:00:01:09", "192.168.1.9", 1),
                main_router,
                device("A8:00:00:00:00:07", "192.168.50.7", 0),
            ],
            offline_devices: vec![OfflineDevice {
                mac: "A8:00:00:00:01:0B".into(),
                last_ip: Some("192.168.1.11".into()),
                vendor: None,
                name: None,
                known: true,
                randomized_mac: false,
                device_type: Some("extender".into()),
                first_seen: 1,
                last_seen: 2,
                network: 1,
            }],
            changes: Changes { joined: vec![], left: vec![], left_devices: vec![], previous_taken_at: None },
            place: Place::Home,
            network: NetworkFacts {
                name: None,
                connection: ConnectionKind::Wired,
                gateway_ip: Some("192.168.50.1".into()),
                gateway_mac: Some("A8:00:00:00:00:01".into()),
                gateway_vendor: Some("Example Routers Ltd.".into()),
                wifi_security: None,
                wifi_signal: None,
                wifi_band: None,
                windows_category: Some(WindowsCategory::Private),
            },
            networks: vec![
                NetworkInfo {
                    id: 0,
                    subnet: "192.168.50.0/24".into(),
                    gateway_ip: Some("192.168.50.1".into()),
                    gateway_mac: Some("A8:00:00:00:00:01".into()),
                    gateway_vendor: Some("Example Routers Ltd.".into()),
                    via: NetworkVia::Cable,
                    role: NetworkRole::Primary,
                },
                NetworkInfo {
                    id: 1,
                    subnet: "192.168.1.0/24".into(),
                    gateway_ip: Some("192.168.1.1".into()),
                    gateway_mac: Some("A8:00:00:00:01:01".into()),
                    gateway_vendor: None,
                    via: NetworkVia::Wifi,
                    role: NetworkRole::Upstream,
                },
            ],
            upstream: None,
        }
    }

    #[test]
    fn two_network_snapshot_serializes_every_new_field() {
        let v = serde_json::to_value(two_network_snapshot()).unwrap();
        let n0 = &v["networks"][0];
        assert_eq!(n0["id"], 0);
        assert_eq!(n0["subnet"], "192.168.50.0/24");
        assert_eq!(n0["gatewayIp"], "192.168.50.1");
        assert_eq!(n0["gatewayMac"], "A8:00:00:00:00:01");
        assert_eq!(n0["gatewayVendor"], "Example Routers Ltd.");
        assert_eq!(n0["via"], "cable");
        assert_eq!(n0["role"], "primary");
        let n1 = &v["networks"][1];
        assert_eq!(n1["id"], 1);
        assert_eq!(n1["subnet"], "192.168.1.0/24");
        assert_eq!(n1["via"], "wifi");
        assert_eq!(n1["role"], "upstream");
        assert!(n1["gatewayVendor"].is_null());
        assert_eq!(v["networks"].as_array().unwrap().len(), 2);
        assert!(v["upstream"].is_null());

        let isp = &v["devices"][0];
        assert_eq!(isp["network"], 1);
        assert_eq!(isp["isUpstreamRouter"], true);
        assert_eq!(isp["isGateway"], false);
        assert!(isp["upstreamIp"].is_null());
        let main = &v["devices"][2];
        assert_eq!(main["network"], 0);
        assert_eq!(main["isGateway"], true);
        assert_eq!(main["isUpstreamRouter"], false);
        assert_eq!(main["upstreamIp"], "192.168.1.20");
        assert_eq!(v["offlineDevices"][0]["network"], 1);

        let second = &v["host"]["secondAdapter"];
        assert_eq!(second["localIp"], "192.168.1.30");
        assert_eq!(second["prefixLen"], 24);
        assert_eq!(second["gatewayIp"], "192.168.1.1");
        assert_eq!(second["connection"], "wifi");
        assert_eq!(second["linkSpeedMbps"], 433);
        // the existing fields keep their names
        assert_eq!(v["host"]["localIp"], "192.168.50.20");
        assert_eq!(v["network"]["gatewayMac"], "A8:00:00:00:00:01");

        // a one-network home with an upstream router found by the probe
        let mut one = two_network_snapshot();
        one.networks.truncate(1);
        one.host.second_adapter = None;
        one.upstream = Some(UpstreamRouter { ip: "192.168.1.1".into() });
        let v = serde_json::to_value(one).unwrap();
        assert_eq!(v["upstream"], serde_json::json!({ "ip": "192.168.1.1" }));
        assert!(v["host"]["secondAdapter"].is_null());
        assert_eq!(serde_json::to_value(NetworkVia::Other).unwrap(), "other");
        assert_eq!(NetworkVia::of(ConnectionKind::Wired), NetworkVia::Cable);
        assert_eq!(NetworkVia::of(ConnectionKind::Wifi), NetworkVia::Wifi);
        assert_eq!(NetworkVia::of(ConnectionKind::Other), NetworkVia::Other);
    }

    /// Prints the JSON of the made-up two-network snapshot (for the report).
    /// Run with `cargo test --offline --lib -- --ignored --nocapture prints_a_two_network_snapshot`.
    #[test]
    #[ignore]
    fn prints_a_two_network_snapshot() {
        println!("{}", serde_json::to_string_pretty(&two_network_snapshot()).unwrap());
    }
}
