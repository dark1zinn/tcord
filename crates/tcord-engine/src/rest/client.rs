//! The HTTP client shared by every endpoint.

use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Response, redirect};
use secrecy::{ExposeSecret, SecretString};
use serde_json::Value;
use tokio::time::{Instant, sleep, sleep_until};

use super::ratelimit::{Limits, retry_after, route_key};
use crate::error::{EngineError, Result};
use crate::identity;
use crate::limits::checked_url;
use crate::tls;

pub const DEFAULT_API_BASE: &str = "https://discord.com/api/v9";

/// 429 waits up to this long are retried transparently (once); longer ones are reported.
const MAX_TRANSPARENT_RETRY: Duration = Duration::from_secs(5);
/// Largest response body accepted, after decompression.
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const GATEWAY_ERRORS: [u16; 5] = [502, 504, 522, 523, 524];
const GATEWAY_RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(500), Duration::from_secs(1)];

/// Raw Discord response: status code plus parsed JSON body (`Null` when empty).
pub struct RawResponse {
    pub status: u16,
    pub body: Value,
}

/// Discord REST client with the web-client identity, bucket-aware rate limiting and an
/// invalid-request budget.
pub struct DiscordHttp {
    client: Client,
    base: String,
    limits: Mutex<Limits>,
}

impl DiscordHttp {
    pub fn new(base: Option<String>) -> Result<Self> {
        Self::with_locale(base, "en-US")
    }

    pub fn with_locale(base: Option<String>, locale: &str) -> Result<Self> {
        let base = base.unwrap_or_else(|| DEFAULT_API_BASE.into());
        let https_only = checked_url(&base)?.scheme() == "https";
        let mut headers = HeaderMap::new();
        let header = |value: String| {
            HeaderValue::from_str(&value)
                .map_err(|error| EngineError::InvalidInput(error.to_string()))
        };
        headers.insert(
            HeaderName::from_static("x-super-properties"),
            header(identity::encoded_super_properties(locale))?,
        );
        headers.insert(
            HeaderName::from_static("x-discord-locale"),
            header(locale.into())?,
        );
        headers.insert(reqwest::header::ACCEPT_LANGUAGE, header(locale.into())?);
        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(10))
            .user_agent(identity::user_agent())
            .default_headers(headers)
            .gzip(true)
            // Discord's API never redirects. Following one would send the token or password to
            // an address the response chose.
            .redirect(redirect::Policy::none())
            .https_only(https_only)
            .tls_backend_preconfigured(tls::config()?)
            .build()
            .map_err(|error| EngineError::Network(error.to_string()))?;
        Ok(Self {
            client,
            base: base.trim_end_matches('/').to_owned(),
            limits: Mutex::new(Limits::default()),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn limits(&self) -> std::sync::MutexGuard<'_, Limits> {
        self.limits.lock().expect("rate limit state poisoned")
    }

    /// Perform a request and return the status and body without interpreting the status.
    pub async fn send_raw(
        &self,
        method: Method,
        path: &str,
        token: Option<&SecretString>,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<RawResponse> {
        let route = route_key(&method, path);
        let mut retried_429 = false;
        let mut gateway_retries = 0;
        loop {
            self.wait_for_capacity(&route).await?;
            let started = Instant::now();
            let response = self.perform(&method, path, token, query, body).await;
            let milliseconds = started.elapsed().as_millis() as u64;
            let endpoint = without_ids(path);
            let response = response.inspect_err(|error| {
                tracing::warn!(%method, endpoint, milliseconds, %error, "request failed");
            })?;
            let status = response.status().as_u16();
            tracing::debug!(%method, endpoint, milliseconds, status, "request");
            let headers = response.headers().clone();
            let body = read_body(response).await?;
            self.limits().record(&route, status, &headers, &body);

            if status == 429 && !retried_429 {
                let retry_after = retry_after(&body);
                if retry_after <= MAX_TRANSPARENT_RETRY {
                    retried_429 = true;
                    sleep(retry_after).await;
                    continue;
                }
            }
            if method == Method::GET
                && GATEWAY_ERRORS.contains(&status)
                && gateway_retries < GATEWAY_RETRY_DELAYS.len()
            {
                sleep(GATEWAY_RETRY_DELAYS[gateway_retries]).await;
                gateway_retries += 1;
                continue;
            }
            return Ok(RawResponse { status, body });
        }
    }

    /// Perform a request and map non-2xx statuses to [`EngineError`].
    pub async fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&SecretString>,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        let response = self.send_raw(method, path, token, query, body).await?;
        if (200..300).contains(&response.status) {
            Ok(response.body)
        } else {
            Err(EngineError::from_response(response.status, &response.body))
        }
    }

    async fn perform(
        &self,
        method: &Method,
        path: &str,
        token: Option<&SecretString>,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Response> {
        let mut request = self
            .client
            .request(method.clone(), format!("{}{}", self.base, path))
            .query(query);
        if let Some(token) = token {
            let mut value = HeaderValue::from_str(token.expose_secret())
                .map_err(|_| EngineError::InvalidInput("malformed token".into()))?;
            value.set_sensitive(true);
            request = request.header(reqwest::header::AUTHORIZATION, value);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        request
            .send()
            .await
            .map_err(|error| EngineError::Network(error.without_url().to_string()))
    }

    /// Block until neither the global limit nor the route's bucket forbids a request.
    async fn wait_for_capacity(&self, route: &str) -> Result<()> {
        loop {
            let free_at = self.limits().free_at(route)?;
            match free_at {
                Some(until) => sleep_until(until).await,
                None => return Ok(()),
            }
        }
    }
}

/// The path as it may appear in the log: ids would say whom the user talks to.
fn without_ids(path: &str) -> String {
    let parts = path.split('/').map(|part| {
        let is_id = part.bytes().any(|byte| byte.is_ascii_digit());
        if is_id { ":id" } else { part }
    });
    parts.collect::<Vec<_>>().join("/")
}

async fn read_body(mut response: Response) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| EngineError::Network(error.without_url().to_string()))?
    {
        if bytes.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(EngineError::Protocol("response too large".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn logged_paths_have_no_ids() {
        let path = super::without_ids("/channels/123/messages/456/ack");
        assert_eq!(path, "/channels/:id/messages/:id/ack");
    }
}
