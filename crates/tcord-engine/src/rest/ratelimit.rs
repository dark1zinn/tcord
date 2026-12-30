//! Rate-limit bookkeeping: per-route buckets, the global limit and an invalid-request budget.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use reqwest::Method;
use reqwest::header::HeaderMap;
use serde_json::Value;
use tokio::time::Instant;

use crate::error::{EngineError, Result};
use crate::limits::server_seconds;

/// Requests wait this long for a used-up limit to reset; longer waits are reported instead.
const MAX_CAPACITY_WAIT: Duration = Duration::from_secs(60);
/// Self-imposed invalid-request budget, far below Discord's 10,000 / 10 min ban threshold.
const INVALID_REQUEST_LIMIT: usize = 2_000;
const INVALID_REQUEST_WINDOW: Duration = Duration::from_secs(600);

#[derive(Default)]
pub(super) struct Limits {
    /// Route key -> (remaining requests, instant the bucket resets).
    buckets: HashMap<String, (u64, Instant)>,
    global_until: Option<Instant>,
    invalid: VecDeque<Instant>,
}

impl Limits {
    /// When `route` may be requested: now (`None`) or at an instant at most
    /// [`MAX_CAPACITY_WAIT`] away. Fails when it takes longer.
    pub(super) fn free_at(&mut self, route: &str) -> Result<Option<Instant>> {
        let now = Instant::now();
        while self
            .invalid
            .front()
            .is_some_and(|at| now.duration_since(*at) > INVALID_REQUEST_WINDOW)
        {
            self.invalid.pop_front();
        }
        if self.invalid.len() >= INVALID_REQUEST_LIMIT {
            let oldest = self.invalid[0];
            let retry_after = (INVALID_REQUEST_WINDOW - now.duration_since(oldest)).as_secs_f64();
            return Err(EngineError::RateLimited {
                retry_after,
                global: true,
            });
        }
        let global = self.global_until.filter(|until| *until > now);
        let bucket = self
            .buckets
            .get(route)
            .filter(|(remaining, reset)| *remaining == 0 && *reset > now)
            .map(|(_, reset)| *reset);
        let until = global.into_iter().chain(bucket).max();
        if let Some(wait) = until.map(|until| until - now)
            && wait > MAX_CAPACITY_WAIT
        {
            return Err(EngineError::RateLimited {
                retry_after: wait.as_secs_f64(),
                global: global.is_some(),
            });
        }
        Ok(until)
    }

    /// Learn from a response.
    pub(super) fn record(&mut self, route: &str, status: u16, headers: &HeaderMap, body: &Value) {
        let now = Instant::now();
        let number = |name: &str| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<f64>().ok())
        };
        if let (Some(remaining), Some(reset_after)) = (
            number("x-ratelimit-remaining"),
            number("x-ratelimit-reset-after").and_then(server_seconds),
        ) {
            self.buckets
                .insert(route.to_owned(), (remaining as u64, now + reset_after));
        }
        if status == 429 && body.get("global").and_then(Value::as_bool) == Some(true) {
            self.global_until = Some(now + retry_after(body));
        }
        let shared = headers
            .get("x-ratelimit-scope")
            .is_some_and(|scope| scope == "shared");
        if matches!(status, 401 | 403) || (status == 429 && !shared) {
            self.invalid.push_back(now);
        }
    }
}

/// How long a 429 response asks to wait (one second when it does not say).
pub(super) fn retry_after(body: &Value) -> Duration {
    body.get("retry_after")
        .and_then(Value::as_f64)
        .and_then(server_seconds)
        .unwrap_or(Duration::from_secs(1))
}

/// Rate-limit route: method plus path with every id except a leading channel/guild id replaced.
pub(super) fn route_key(method: &Method, path: &str) -> String {
    let mut key = method.as_str().to_owned();
    let mut previous = "";
    for (index, segment) in path.split('/').enumerate() {
        key.push('/');
        let major = index == 2 && matches!(previous, "channels" | "guilds");
        if !major && !segment.is_empty() && segment.bytes().all(|byte| byte.is_ascii_digit()) {
            key.push_str(":id");
        } else if previous == "reactions" {
            key.push_str(":emoji");
        } else {
            key.push_str(segment);
        }
        previous = segment;
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_keeps_major_parameter_only() {
        assert_eq!(
            route_key(&Method::GET, "/channels/123/messages/456"),
            "GET//channels/123/messages/:id"
        );
        assert_eq!(route_key(&Method::GET, "/users/@me"), "GET//users/@me");
        assert_eq!(
            route_key(&Method::PUT, "/channels/1/messages/2/reactions/a%3A3/@me"),
            "PUT//channels/1/messages/:id/reactions/:emoji/@me"
        );
    }
}
