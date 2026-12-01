use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::model::SpeedResult;

const DOWN_URL: &str = "https://speed.cloudflare.com/__down";
const UP_URL: &str = "https://speed.cloudflare.com/__up";

/// Parallel connections per direction.
const STREAMS: usize = 4;
const DOWNLOAD_SECS: u64 = 8;
const UPLOAD_SECS: u64 = 6;
const PING_SAMPLES: usize = 5;
/// Size of one download request (the endpoint refuses 100 MB and rate-limits big requests).
const DOWN_REQUEST_BYTES: u64 = 10_000_000;
/// Size of one upload request. All streams share the uplink, so the window only fits one request
/// per stream above `min_uplink_mbps` (about 1.4 Mbps with 256 KB, see the test).
const UP_REQUEST_BYTES: usize = 256_000;
/// Gives up on a single ping request, and on connecting.
const PING_TIMEOUT: Duration = Duration::from_secs(5);
/// Upper bound for one transfer request; the phase deadline normally ends it sooner.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(20);
/// A transfer worker stops after this many failed requests in a row.
const MAX_CONSECUTIVE_ERRORS: u32 = 3;

const FAILED: &str = "SPEED_TEST_FAILED";
const RATE_LIMITED: &str = "SPEED_TEST_RATE_LIMITED";

/// Lowest shared uplink (Mbps) at which every stream completes one request in the window.
pub fn min_uplink_mbps(request_bytes: usize, streams: usize, window_secs: u64) -> f64 {
    if window_secs == 0 {
        return f64::INFINITY;
    }
    (request_bytes * streams) as f64 * 8.0 / window_secs as f64 / 1_000_000.0
}

/// Ok when the phase moved data; otherwise the error to report.
pub fn phase_outcome(bytes: u64, rate_limited: bool) -> Result<(), String> {
    if bytes > 0 {
        Ok(())
    } else if rate_limited {
        Err(RATE_LIMITED.to_string())
    } else {
        Err(FAILED.to_string())
    }
}

/// Megabits per second for `bytes` transferred in `seconds`. Zero for a non-positive or NaN duration.
pub fn mbps(bytes: u64, seconds: f64) -> f64 {
    if seconds.is_nan() || seconds <= 0.0 {
        return 0.0;
    }
    bytes as f64 * 8.0 / seconds / 1_000_000.0
}

/// Median of the samples (sorts them in place); `None` when there are none.
pub fn median(samples: &mut [f64]) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_by(|a, b| a.total_cmp(b));
    let mid = samples.len() / 2;
    if samples.len() % 2 == 1 {
        Some(samples[mid])
    } else {
        Some((samples[mid - 1] + samples[mid]) / 2.0)
    }
}

fn make_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(PING_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FAILED.to_string())
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// What came back from one request.
enum Outcome {
    Done,
    Failed,
    /// HTTP 429: the service is limiting this client.
    Limited,
}

fn classify(status: reqwest::StatusCode) -> Outcome {
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        Outcome::Limited
    } else if status.is_success() {
        Outcome::Done
    } else {
        Outcome::Failed
    }
}

/// One small request, timed from send to the end of the response. `None` on any failure;
/// a 429 also sets `limited`.
async fn ping_once(client: &reqwest::Client, limited: &AtomicBool) -> Option<f64> {
    let start = Instant::now();
    let response = client.get(format!("{DOWN_URL}?bytes=0")).send().await.ok()?;
    match classify(response.status()) {
        Outcome::Done => {}
        Outcome::Limited => {
            limited.store(true, Ordering::Relaxed);
            return None;
        }
        Outcome::Failed => return None,
    }
    response.bytes().await.ok()?;
    Some(start.elapsed().as_secs_f64() * 1000.0)
}

/// The ping phase result: the median when there is one; with no samples at all, the same
/// decision as for the transfer phases (rate limited when a 429 was seen, else failed).
pub fn ping_outcome(median_ms: Option<f64>, rate_limited: bool) -> Result<f64, String> {
    match median_ms {
        Some(ms) => Ok(ms),
        None => Err(phase_outcome(0, rate_limited).err().unwrap_or_else(|| FAILED.to_string())),
    }
}

/// Median round-trip time of small requests. The first request (connection set-up) is not counted.
async fn measure_ping(limited: &AtomicBool) -> Result<f64, String> {
    let client = make_client(PING_TIMEOUT)?;
    if ping_once(&client, limited).await.is_none() {
        return ping_outcome(None, limited.load(Ordering::Relaxed));
    }
    let mut samples = Vec::with_capacity(PING_SAMPLES);
    for _ in 0..PING_SAMPLES {
        if let Some(ms) = ping_once(&client, limited).await {
            samples.push(ms);
        }
    }
    ping_outcome(median(&mut samples), limited.load(Ordering::Relaxed))
}

/// Counters shared by the workers of one test phase.
struct Shared {
    bytes: AtomicU64,
    limited: Arc<AtomicBool>,
}

/// Requests big files and counts the bytes as they arrive, until the deadline.
async fn download_worker(client: reqwest::Client, deadline: tokio::time::Instant, shared: Arc<Shared>) {
    let url = format!("{DOWN_URL}?bytes={DOWN_REQUEST_BYTES}");
    let mut errors = 0;
    while tokio::time::Instant::now() < deadline && errors < MAX_CONSECUTIVE_ERRORS {
        let request = async {
            let mut response = match client.get(&url).send().await {
                Ok(r) => r,
                Err(_) => return Outcome::Failed,
            };
            let outcome = classify(response.status());
            if !matches!(outcome, Outcome::Done) {
                return outcome;
            }
            while let Ok(Some(chunk)) = response.chunk().await {
                shared.bytes.fetch_add(chunk.len() as u64, Ordering::Relaxed);
            }
            Outcome::Done
        };
        match tokio::time::timeout_at(deadline, request).await {
            Err(_) => break, // deadline: the bytes received so far already count
            Ok(Outcome::Done) => errors = 0,
            Ok(Outcome::Limited) => {
                shared.limited.store(true, Ordering::Relaxed);
                break;
            }
            Ok(Outcome::Failed) => {
                errors += 1;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Posts a fixed buffer again and again until the deadline; only finished requests are counted.
async fn upload_worker(
    client: reqwest::Client,
    deadline: tokio::time::Instant,
    shared: Arc<Shared>,
    payload: Arc<Vec<u8>>,
) {
    let mut errors = 0;
    while tokio::time::Instant::now() < deadline && errors < MAX_CONSECUTIVE_ERRORS {
        let request = async {
            match client.post(UP_URL).body(payload.to_vec()).send().await {
                Ok(response) => classify(response.status()),
                Err(_) => Outcome::Failed,
            }
        };
        match tokio::time::timeout_at(deadline, request).await {
            Err(_) => break,
            Ok(Outcome::Done) => {
                errors = 0;
                shared.bytes.fetch_add(payload.len() as u64, Ordering::Relaxed);
            }
            Ok(Outcome::Limited) => {
                shared.limited.store(true, Ordering::Relaxed);
                break;
            }
            Ok(Outcome::Failed) => {
                errors += 1;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Deterministic, incompressible-looking filler for the upload body.
fn make_payload(len: usize) -> Vec<u8> {
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut out = Vec::with_capacity(len);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.truncate(len);
    out
}

/// Runs `STREAMS` workers in parallel for `secs` and returns the average Mbps of the counted bytes.
async fn run_phase<F, Fut>(secs: u64, limited: &Arc<AtomicBool>, make_worker: F) -> Result<f64, String>
where
    F: Fn(reqwest::Client, tokio::time::Instant, Arc<Shared>) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let shared = Arc::new(Shared { bytes: AtomicU64::new(0), limited: Arc::clone(limited) });
    let start = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    let mut handles = Vec::with_capacity(STREAMS);
    // One client per stream so each gets its own TCP connection (no HTTP/2 multiplexing).
    for _ in 0..STREAMS {
        let client = make_client(TRANSFER_TIMEOUT)?;
        handles.push(tauri::async_runtime::spawn(make_worker(client, deadline, Arc::clone(&shared))));
    }
    for handle in handles {
        let _ = handle.await;
    }
    let bytes = shared.bytes.load(Ordering::Relaxed);
    phase_outcome(bytes, limited.load(Ordering::Relaxed))?;
    Ok(mbps(bytes, start.elapsed().as_secs_f64()))
}

/// Measures ping, download and upload against Cloudflare's speed endpoints (about 15 s plus set-up).
/// A phase without data gives `Err("SPEED_TEST_FAILED")`, or `Err("SPEED_TEST_RATE_LIMITED")` when
/// the service answered HTTP 429. Upload slightly under-counts: a request that has not finished at
/// the deadline is dropped.
pub async fn run_speed_test() -> Result<SpeedResult, String> {
    let limited = Arc::new(AtomicBool::new(false));
    let ping_ms = measure_ping(&limited).await?;
    let down_mbps = run_phase(DOWNLOAD_SECS, &limited, download_worker).await?;
    let payload = Arc::new(make_payload(UP_REQUEST_BYTES));
    let up_mbps = run_phase(UPLOAD_SECS, &limited, move |client, deadline, shared| {
        upload_worker(client, deadline, shared, Arc::clone(&payload))
    })
    .await?;
    Ok(SpeedResult { taken_at: unix_now(), down_mbps, up_mbps, ping_ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mbps_converts_bytes_and_seconds() {
        assert!((mbps(125_000_000, 1.0) - 1000.0).abs() < 1e-9);
    }
    #[test]
    fn mbps_is_zero_for_zero_duration() {
        assert_eq!(mbps(1000, 0.0), 0.0);
    }
    #[test]
    fn mbps_is_zero_for_negative_or_nan_duration() {
        assert_eq!(mbps(1000, -1.0), 0.0);
        assert_eq!(mbps(1000, f64::NAN), 0.0);
    }
    #[test]
    fn median_of_odd_and_even_and_empty() {
        assert_eq!(median(&mut [5.0, 1.0, 3.0]), Some(3.0));
        assert_eq!(median(&mut [4.0, 1.0, 3.0, 2.0]), Some(2.5));
        assert_eq!(median(&mut []), None);
    }
    #[test]
    fn median_of_a_single_sample() {
        assert_eq!(median(&mut [7.5]), Some(7.5));
    }
    #[test]
    fn median_handles_unsorted_input_with_duplicates() {
        assert_eq!(median(&mut [9.0, 1.0, 9.0, 2.0, 1.0]), Some(2.0));
    }
    #[test]
    fn upload_buffer_works_on_a_slow_uplink() {
        // 4 streams must each finish one request in the window: under 2 Mbps with 256 KB.
        assert!(min_uplink_mbps(UP_REQUEST_BYTES, STREAMS, UPLOAD_SECS) < 2.0);
        // The old 2 MB buffer needed about 11 Mbps, the failure this pins.
        assert!(min_uplink_mbps(2_000_000, 4, 6) > 10.0);
        assert_eq!(min_uplink_mbps(1000, 4, 0), f64::INFINITY);
    }
    #[test]
    fn phase_with_data_is_ok_even_when_limited() {
        assert_eq!(phase_outcome(1, false), Ok(()));
        assert_eq!(phase_outcome(1, true), Ok(()));
    }
    #[test]
    fn empty_phase_is_rate_limited_only_when_a_429_was_seen() {
        assert_eq!(phase_outcome(0, true), Err("SPEED_TEST_RATE_LIMITED".to_string()));
        assert_eq!(phase_outcome(0, false), Err("SPEED_TEST_FAILED".to_string()));
    }
    #[test]
    fn ping_phase_without_samples_follows_the_429_flag() {
        assert_eq!(ping_outcome(Some(12.5), false), Ok(12.5));
        assert_eq!(ping_outcome(Some(12.5), true), Ok(12.5));
        assert_eq!(ping_outcome(None, true), Err("SPEED_TEST_RATE_LIMITED".to_string()));
        assert_eq!(ping_outcome(None, false), Err("SPEED_TEST_FAILED".to_string()));
    }
    #[test]
    fn payload_has_the_requested_length() {
        assert_eq!(make_payload(10).len(), 10);
        assert_eq!(make_payload(UP_REQUEST_BYTES).len(), UP_REQUEST_BYTES);
    }
}
