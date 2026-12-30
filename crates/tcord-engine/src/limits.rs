//! Bounds for values a server controls: addresses, waits and sizes.

use std::time::Duration;

use reqwest::Url;

use crate::error::{EngineError, Result};

/// Longest wait taken from a server-sent number.
const MAX_WAIT: Duration = Duration::from_secs(3600);

/// A server-sent number of seconds as a duration: negative values become zero, huge ones an
/// hour. `None` when it is not a finite number.
pub(crate) fn server_seconds(seconds: f64) -> Option<Duration> {
    seconds
        .is_finite()
        .then(|| Duration::from_secs_f64(seconds.clamp(0.0, MAX_WAIT.as_secs_f64())))
}

/// A server-sent heartbeat interval, kept between 100 ms and an hour.
pub(crate) fn heartbeat_interval(millis: u64) -> Duration {
    Duration::from_millis(millis).clamp(Duration::from_millis(100), MAX_WAIT)
}

pub(crate) fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => host == "localhost",
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// Parse a configured address. Encryption is required except on this machine, where tests run
/// their fake servers.
pub(crate) fn checked_url(address: &str) -> Result<Url> {
    let url = Url::parse(address)
        .map_err(|error| EngineError::InvalidInput(format!("invalid address: {error}")))?;
    let allowed = match url.scheme() {
        "https" | "wss" => true,
        "http" | "ws" => is_loopback(&url),
        _ => false,
    };
    if allowed {
        Ok(url)
    } else {
        Err(EngineError::InvalidInput(
            "addresses must use https or wss".into(),
        ))
    }
}

/// Whether the token may be sent to `resume`, the address READY gave for resuming: Discord's
/// gateway hosts over TLS, or the host the gateway was configured with.
pub(crate) fn resume_allowed(resume: &str, configured: &str) -> bool {
    let (Ok(resume), Ok(configured)) = (checked_url(resume), checked_url(configured)) else {
        return false;
    };
    if !resume.username().is_empty() || resume.password().is_some() {
        return false;
    }
    if resume.scheme() == configured.scheme() && resume.host() == configured.host() {
        return true;
    }
    resume.scheme() == "wss"
        && resume.port().is_none()
        && resume
            .host_str()
            .is_some_and(|host| host.ends_with(".discord.gg"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostile_waits_are_bounded() {
        assert_eq!(server_seconds(1.5), Some(Duration::from_millis(1500)));
        assert_eq!(server_seconds(-3.0), Some(Duration::ZERO));
        assert_eq!(server_seconds(1e300), Some(MAX_WAIT));
        assert_eq!(server_seconds(f64::INFINITY), None);
        assert_eq!(server_seconds(f64::NAN), None);
        assert_eq!(heartbeat_interval(0), Duration::from_millis(100));
        assert_eq!(heartbeat_interval(u64::MAX), MAX_WAIT);
    }

    #[test]
    fn only_this_machine_may_be_contacted_without_tls() {
        for allowed in [
            "https://discord.com/api/v9",
            "wss://gateway.discord.gg/?v=9",
            "http://127.0.0.1:8080",
            "ws://[::1]:8080",
            "http://localhost:1",
        ] {
            assert!(checked_url(allowed).is_ok(), "{allowed}");
        }
        for refused in [
            "http://discord.com/api/v9",
            "ws://gateway.discord.gg",
            "http://localhost.evil.test",
            "file:///etc/passwd",
            "discord.com",
        ] {
            assert!(checked_url(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn the_token_resumes_only_on_discord() {
        let configured = "wss://gateway.discord.gg/?v=9";
        for allowed in [
            "wss://gateway-us-east1-b.discord.gg",
            "wss://gateway.discord.gg/",
        ] {
            assert!(resume_allowed(allowed, configured), "{allowed}");
        }
        for refused in [
            "ws://gateway-us-east1-b.discord.gg",
            "wss://evil.test",
            "wss://discord.gg.evil.test",
            "wss://evildiscord.gg",
            "wss://gateway-us-east1-b.discord.gg:8443",
            "wss://user@gateway-us-east1-b.discord.gg",
            "ws://127.0.0.1:9",
            "not a url",
        ] {
            assert!(!resume_allowed(refused, configured), "{refused}");
        }
        assert!(resume_allowed("ws://127.0.0.1:9", "ws://127.0.0.1:9/?v=9"));
    }
}
