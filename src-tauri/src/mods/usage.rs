//! What each mod has cost since launch, for Send diagnostics: how long its script ran (on its
//! own thread, each message limited to 250 ms), how often it woke, the host calls it made (which
//! run on the async runtime the rest of Pheeme shares) and its network requests. One [`Usage`]
//! per mod id, kept across its restarts; in memory only.

use crate::lock::lock;
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

/// A message that ran this long is slow: past 250 ms the mod is stopped.
pub const SLOW: Duration = Duration::from_millis(100);
/// A host call (not HTTP or mail, which wait without blocking) that held the runtime this long.
pub const SLOW_HOST: Duration = Duration::from_millis(50);
/// At most one slow-message line per mod in this time, saying how many came since the last.
const LOG_EVERY: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Timed {
    count: AtomicU64,
    total_us: AtomicU64,
    slowest_us: AtomicU64,
}

impl Timed {
    fn add(&self, took: Duration) {
        let us = u64::try_from(took.as_micros()).unwrap_or(u64::MAX);
        self.count.fetch_add(1, Ordering::Relaxed);
        self.total_us.fetch_add(us, Ordering::Relaxed);
        self.slowest_us.fetch_max(us, Ordering::Relaxed);
    }
}

fn ms(us: &AtomicU64) -> u64 {
    us.load(Ordering::Relaxed) / 1000
}

pub struct Usage {
    id: String,
    starts: AtomicU64,
    /// Messages the script handled: its first run, replies, actions and ticks.
    script: Timed,
    /// Of those, the ticks it gets every 250 ms while it has nothing else to do.
    ticks: AtomicU64,
    slow_messages: AtomicU64,
    renders: AtomicU64,
    storage: AtomicU64,
    other_calls: AtomicU64,
    /// Every host call but HTTP and mail: time spent on the async runtime.
    host: Timed,
    slow_host: AtomicU64,
    http: Timed,
    http_failed: AtomicU64,
    stops: AtomicU64,
    /// When the last slow-message line was logged, and the slow messages since.
    logged: Mutex<(Option<Instant>, u64)>,
}

/// One mod's [`Usage`], as `summary.json` carries it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub starts: u64,
    pub messages: u64,
    pub ticks: u64,
    pub script_ms: u64,
    pub slowest_message_ms: u64,
    pub slow_messages: u64,
    pub renders: u64,
    pub storage_calls: u64,
    pub other_calls: u64,
    pub host_ms: u64,
    pub slowest_host_ms: u64,
    pub slow_host_calls: u64,
    pub http_requests: u64,
    pub http_failed: u64,
    pub http_ms: u64,
    pub slowest_http_ms: u64,
    /// Times Pheeme stopped it (a limit, a script error, too many calls).
    pub stops: u64,
}

impl Usage {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            starts: AtomicU64::default(),
            script: Timed::default(),
            ticks: AtomicU64::default(),
            slow_messages: AtomicU64::default(),
            renders: AtomicU64::default(),
            storage: AtomicU64::default(),
            other_calls: AtomicU64::default(),
            host: Timed::default(),
            slow_host: AtomicU64::default(),
            http: Timed::default(),
            http_failed: AtomicU64::default(),
            stops: AtomicU64::default(),
            logged: Mutex::new((None, 0)),
        }
    }

    pub fn started(&self) {
        self.starts.fetch_add(1, Ordering::Relaxed);
    }

    pub fn stopped(&self) {
        self.stops.fetch_add(1, Ordering::Relaxed);
    }

    /// The script ran `took` for one message (a tick when `tick`). A slow one is logged, at most
    /// once a minute per mod.
    pub fn message(&self, took: Duration, tick: bool) {
        self.script.add(took);
        if tick {
            self.ticks.fetch_add(1, Ordering::Relaxed);
        }
        if took < SLOW {
            return;
        }
        let total = self.slow_messages.fetch_add(1, Ordering::Relaxed) + 1;
        let now = Instant::now();
        let mut logged = lock(&self.logged);
        logged.1 += 1;
        if logged.0.is_some_and(|at| now - at < LOG_EVERY) {
            return;
        }
        tracing::warn!(
            mod_id = %self.id,
            ms = took.as_millis() as u64,
            since_last = logged.1,
            total,
            "mod script slow"
        );
        *logged = (Some(now), 0);
    }

    /// The mod's host call `method` took `took`; `ok` is whether it succeeded.
    pub fn call(&self, method: &str, took: Duration, ok: bool) {
        match method {
            "http" => {
                self.http.add(took);
                if !ok {
                    self.http_failed.fetch_add(1, Ordering::Relaxed);
                }
                return;
            }
            // Mail calls wait on SQLite and Gmail, not on the runtime: counted, not host time.
            m if m.starts_with("mail.") => {
                self.other_calls.fetch_add(1, Ordering::Relaxed);
                return;
            }
            "render" => &self.renders,
            "storage.get" | "storage.set" => &self.storage,
            _ => &self.other_calls,
        }
        .fetch_add(1, Ordering::Relaxed);
        self.host.add(took);
        if took >= SLOW_HOST {
            self.slow_host.fetch_add(1, Ordering::Relaxed);
            tracing::warn!(
                mod_id = %self.id,
                method,
                ms = took.as_millis() as u64,
                "mod host call slow"
            );
        }
    }

    pub fn report(&self) -> UsageReport {
        let n = |c: &AtomicU64| c.load(Ordering::Relaxed);
        UsageReport {
            starts: n(&self.starts),
            messages: n(&self.script.count),
            ticks: n(&self.ticks),
            script_ms: ms(&self.script.total_us),
            slowest_message_ms: ms(&self.script.slowest_us),
            slow_messages: n(&self.slow_messages),
            renders: n(&self.renders),
            storage_calls: n(&self.storage),
            other_calls: n(&self.other_calls),
            host_ms: ms(&self.host.total_us),
            slowest_host_ms: ms(&self.host.slowest_us),
            slow_host_calls: n(&self.slow_host),
            http_requests: n(&self.http.count),
            http_failed: n(&self.http_failed),
            http_ms: ms(&self.http.total_us),
            slowest_http_ms: ms(&self.http.slowest_us),
            stops: n(&self.stops),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_messages_ticks_and_the_slowest() {
        let usage = Usage::new("example.counter");
        usage.message(Duration::from_millis(3), false);
        usage.message(Duration::from_millis(1), true);
        usage.message(Duration::from_millis(120), true);
        usage.message(Duration::from_millis(150), false);
        let report = usage.report();
        assert_eq!(report.messages, 4);
        assert_eq!(report.ticks, 2);
        assert_eq!(report.script_ms, 274);
        assert_eq!(report.slowest_message_ms, 150);
        assert_eq!(report.slow_messages, 2);
    }

    #[test]
    fn slow_messages_are_logged_at_most_once_a_minute() {
        let (_guard, logs) = crate::test_logs::capture();
        let usage = Usage::new("example.counter");
        usage.message(Duration::from_millis(5), false);
        usage.message(Duration::from_millis(180), false);
        usage.message(Duration::from_millis(200), true);
        let lines = logs.lines("mod script slow");
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("mod_id=example.counter"), "{}", lines[0]);
        assert!(lines[0].contains("ms=180"), "{}", lines[0]);
        assert_eq!(usage.report().slow_messages, 2);
    }

    #[test]
    fn host_calls_are_bucketed_and_http_kept_apart() {
        let usage = Usage::new("example.counter");
        usage.call("render", Duration::from_millis(2), true);
        usage.call("storage.set", Duration::from_millis(60), true);
        usage.call("storage.get", Duration::from_millis(1), true);
        usage.call("connection.status", Duration::from_millis(1), true);
        usage.call("made.up", Duration::ZERO, false);
        usage.call("http", Duration::from_millis(800), true);
        usage.call("http", Duration::from_millis(300), false);
        // Waiting on Gmail isn't host work: counted, never slow.
        usage.call("mail.create_draft", Duration::from_millis(900), true);
        let report = usage.report();
        assert_eq!(report.renders, 1);
        assert_eq!(report.storage_calls, 2);
        assert_eq!(report.other_calls, 3);
        assert_eq!(report.host_ms, 64);
        assert_eq!(report.slowest_host_ms, 60);
        assert_eq!(report.slow_host_calls, 1);
        assert_eq!(report.http_requests, 2);
        assert_eq!(report.http_failed, 1);
        assert_eq!(report.http_ms, 1100);
        assert_eq!(report.slowest_http_ms, 800);
    }
}
