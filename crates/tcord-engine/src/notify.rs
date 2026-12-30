//! Notifications of the desktop.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use notify_rust::Notification;
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::error::{EngineError, Result};

/// A desktop that does not answer must not hold anything up.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);

/// The desktop's number for the last notification of each key.
type Shown = HashMap<String, u32>;

#[derive(Default)]
pub struct Notifier {
    /// Held while the desktop is asked, so a silent one costs one thread and not many.
    shown: Arc<Mutex<Shown>>,
}

impl Notifier {
    /// Show a notification. It takes the place of the last one with the same `key`, where the
    /// desktop can do that.
    pub async fn show(&self, key: String, title: String, body: String) -> Result<()> {
        let shown = Arc::clone(&self.shown);
        let work = async {
            let mut shown = shown.lock_owned().await;
            tokio::task::spawn_blocking(move || deliver(&mut shown, key, &title, &body)).await
        };
        match timeout(ANSWER_WITHIN, work).await {
            Ok(Ok(result)) => result.map_err(|error| EngineError::Desktop(error.to_string())),
            Ok(Err(_)) => Err(EngineError::Desktop("the task failed".into())),
            Err(_) => Err(EngineError::Desktop("the desktop does not answer".into())),
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn deliver(
    shown: &mut Shown,
    key: String,
    title: &str,
    body: &str,
) -> notify_rust::error::Result<()> {
    // Some desktops read tags in the text, so what somebody wrote must not look like one.
    let reads_tags = notify_rust::get_capabilities()?
        .iter()
        .any(|capability| capability == "body-markup");
    let body = if reads_tags {
        escaped(body)
    } else {
        body.to_owned()
    };
    let mut notification = Notification::new();
    notification
        .appname("Tcord")
        .summary(title)
        .body(&body)
        .hint(notify_rust::Hint::Category("im.received".into()));
    if let Some(previous) = shown.get(&key) {
        notification.id(*previous);
    }
    shown.insert(key, notification.show()?.id());
    Ok(())
}

#[cfg(not(all(unix, not(target_os = "macos"))))]
fn deliver(_: &mut Shown, _: String, title: &str, body: &str) -> notify_rust::error::Result<()> {
    let mut notification = Notification::new();
    notification.summary(title).body(body).show().map(drop)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(all(test, unix, not(target_os = "macos")))]
mod tests {
    #[test]
    fn text_cannot_pass_for_tags() {
        let written = r#"<a href="https://a.test">&lt; </a>"#;
        let escaped = super::escaped(written);
        assert!(!escaped.contains(['<', '>']));
        assert!(escaped.contains("&amp;lt;"));
    }
}
