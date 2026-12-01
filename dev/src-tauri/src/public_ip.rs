use std::net::Ipv4Addr;
use std::time::Duration;

const URL: &str = "https://api.ipify.org";
const TIMEOUT: Duration = Duration::from_secs(5);

fn parse_public_ip(body: &str) -> Option<Ipv4Addr> {
    body.trim().parse().ok()
}

/// The router's public IPv4 address, or `None` on any failure (timeout, non-200,
/// unparsable body). Never panics, never errors.
pub async fn fetch_public_ip() -> Option<Ipv4Addr> {
    fetch_with(None).await
}

/// The public IPv4 address seen through the adapter whose address is `local` (the request leaves
/// from that address, so it takes that adapter's network to the internet), or `None` on any
/// failure. The same service and rules as `fetch_public_ip`.
pub async fn fetch_public_ip_from(local: Ipv4Addr) -> Option<Ipv4Addr> {
    fetch_with(Some(local)).await
}

async fn fetch_with(local: Option<Ipv4Addr>) -> Option<Ipv4Addr> {
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .local_address(local.map(std::net::IpAddr::V4))
        .build()
        .ok()?;
    let response = client.get(URL).send().await.ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    parse_public_ip(&response.text().await.ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_address_parses() {
        assert_eq!(parse_public_ip("203.0.113.77"), Some("203.0.113.77".parse().unwrap()));
    }
    #[test]
    fn trailing_newline_parses() {
        assert_eq!(parse_public_ip("203.0.113.77\n"), Some("203.0.113.77".parse().unwrap()));
    }
    #[test]
    fn empty_html_ipv6_and_garbage_give_none() {
        assert_eq!(parse_public_ip(""), None);
        assert_eq!(parse_public_ip("<html><body>blocked</body></html>"), None);
        assert_eq!(parse_public_ip("2001:db8::1"), None);
        assert_eq!(parse_public_ip("not an ip"), None);
    }
}
