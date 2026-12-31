//! What leaves the engine is plain text: no control characters, and only web links.

use std::io::{self, Write};

use serde::Serialize;
use serde_json::ser::{CharEscape, CompactFormatter, Formatter, Serializer};
use url::Url;

use crate::error::{EngineError, Result};

/// Write `value` as JSON for the interface. Everything the interface receives passes through
/// here, so no string can skip the cleaning.
pub fn to_json<T: Serialize + ?Sized>(value: &T) -> Result<String> {
    let mut json = Vec::with_capacity(256);
    value
        .serialize(&mut Serializer::with_formatter(&mut json, PlainText))
        .map_err(|_| EngineError::Protocol("unwritable value".into()))?;
    String::from_utf8(json).map_err(|_| EngineError::Protocol("unwritable value".into()))
}

/// `text` the way [`to_json`] writes it.
pub(super) fn plain(text: &str) -> String {
    text.replace(is_unwanted, "")
}

/// The address when it is an http or https link, without anything a terminal could interpret.
pub fn link(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.into())
}

/// Compact JSON whose strings keep line breaks and tabs but no other control characters.
struct PlainText;

impl Formatter for PlainText {
    fn write_string_fragment<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> io::Result<()> {
        fragment
            .split(is_unwanted)
            .try_for_each(|part| writer.write_all(part.as_bytes()))
    }

    fn write_char_escape<W: Write + ?Sized>(
        &mut self,
        writer: &mut W,
        escape: CharEscape,
    ) -> io::Result<()> {
        match escape {
            CharEscape::Quote
            | CharEscape::ReverseSolidus
            | CharEscape::Solidus
            | CharEscape::LineFeed
            | CharEscape::Tab => CompactFormatter.write_char_escape(writer, escape),
            CharEscape::Backspace
            | CharEscape::FormFeed
            | CharEscape::CarriageReturn
            | CharEscape::AsciiControl(_) => Ok(()),
        }
    }
}

fn is_unwanted(character: char) -> bool {
    match character {
        '\n' | '\t' => false,
        // Would reorder the text around a message.
        '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => true,
        // Line and paragraph separators, which terminals treat differently.
        '\u{2028}' | '\u{2029}' => true,
        // Stands for a picture in terminals with the kitty graphics protocol.
        '\u{10eeee}' => true,
        other => other.is_control(),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use serde_json::{Value, json};

    use super::*;
    use crate::chat::ChatStore;
    use crate::gateway::{GatewayEvent, Preferences, Ready};
    use crate::model::{Channel, Guild, Message, User};

    /// Repeatable random numbers (xorshift).
    struct Random(u64);

    impl Random {
        fn below(&mut self, limit: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % limit
        }

        /// Text made mostly of characters that must not get out.
        fn text(&mut self) -> String {
            (0..self.below(24))
                .filter_map(|_| {
                    let code = match self.below(5) {
                        0 => self.below(0xa0),
                        1 => 0x2000 + self.below(0x70),
                        2 => 0x10_eee0 + self.below(0x20),
                        3 => self.below(0x11_0000),
                        _ => 0x20 + self.below(0x5f),
                    };
                    u32::try_from(code).ok().and_then(char::from_u32)
                })
                .collect()
        }

        fn address(&mut self) -> String {
            let scheme = ["https", "http", "file", "javascript", "HTTPS", ""];
            let index = self.below(scheme.len() as u64) as usize;
            format!("{}://example.test/{}", scheme[index], self.text())
        }
    }

    fn check(value: &Value) {
        match value {
            Value::String(text) => {
                assert!(!text.contains(is_unwanted), "{text:?}");
            }
            Value::Array(values) => values.iter().for_each(check),
            Value::Object(fields) => {
                for (name, value) in fields {
                    if let (true, Some(address)) =
                        (name.to_lowercase().ends_with("url"), value.as_str())
                    {
                        let web = ["http://", "https://", ""];
                        assert!(
                            address.is_empty()
                                || web[..2].iter().any(|web| address.starts_with(web)),
                            "{name}: {address:?}"
                        );
                    }
                    check(value);
                }
            }
            _ => {}
        }
    }

    fn user(random: &mut Random, id: &str) -> Value {
        json!({"id": id, "username": random.text(), "global_name": random.text(),
            "avatar": random.text()})
    }

    fn random_message(random: &mut Random) -> Value {
        json!({
            "id": "50", "channel_id": "10", "guild_id": "100", "nonce": random.text(),
            "author": user(random, "2"), "member": {"nick": random.text(), "roles": [random.text()]},
            "content": format!("<@2> <@&100> <#10> {}", random.text()),
            "timestamp": "2026-01-01T00:00:00+00:00",
            "mentions": [user(random, "2")], "mention_roles": [random.text()],
            "attachments": [{"filename": random.text(), "url": random.address(),
                "proxy_url": random.address(), "content_type": random.text()}],
            "embeds": [{"type": random.text(), "title": random.text(),
                "description": random.text(), "url": random.address(),
                "image": {"url": random.address(), "proxy_url": random.address()},
                "author": {"name": random.text(), "url": random.address()},
                "fields": [{"name": random.text(), "value": random.text()}],
                "footer": {"text": random.text()}, "provider": {"name": random.text()}}],
            "message_snapshots": [{"message": {"content": random.text(),
                "attachments": [{"filename": random.text(), "url": random.address(),
                    "description": random.text()}]}}],
            "sticker_items": [{"id": random.text(), "name": random.text()}],
            "reactions": [{"emoji": {"name": random.text()}, "count": 1}],
            "poll": {"question": {"text": random.text()},
                "answers": [{"answer_id": 1, "poll_media": {"text": random.text()}}]},
            "components": [{"type": 17, "components": [
                {"type": 10, "content": random.text()},
                {"type": 13, "file": {"url": random.address()}, "name": random.text()},
                {"type": 1, "components": [{"type": 2, "label": random.text(),
                    "url": random.address(), "emoji": {"name": random.text()}}]}]}],
            "thread": {"id": "51", "type": 11, "name": random.text(), "topic": random.text()},
        })
    }

    #[test]
    fn no_control_character_or_odd_link_leaves_the_engine() {
        for seed in 1..500 {
            let random = &mut Random(seed);
            let guild = json!({"id": "100", "name": random.text(), "icon": random.text(),
                "roles": [{"id": "100", "name": random.text(), "permissions": "1024"}],
                "channels": [{"id": "10", "type": 0, "name": random.text(),
                    "topic": random.text(), "last_message_id": random.text()}]});
            let private = json!({"id": "20", "type": 1, "recipients": [user(random, "2")]});
            let mut chat = ChatStore::default();
            chat.load_ready(Ready {
                user: User::from_value(&user(random, "1")).unwrap(),
                guilds: vec![Guild::from_value(&guild).unwrap()],
                private_channels: vec![Channel::from_value(&private, None, &[]).unwrap()],
                read_states: vec![],
                users: vec![],
                session_id: None,
                presences: Vec::new(),
                preferences: Preferences::default(),
            });
            chat.begin_history("10", &crate::chat::HistoryPage::Newest);
            let mut message = random_message(random);
            message["referenced_message"] = random_message(random);
            let message = Box::new(Message::from_value(&message).unwrap());
            let changes = chat.apply(GatewayEvent::MessageCreate(message), Instant::now());

            for json in [
                to_json(&changes),
                to_json(&chat.guilds()),
                to_json(&chat.guild_channels("100")),
                to_json(&chat.private_channels()),
                to_json(&chat.history("10")),
                to_json(&chat.me()),
            ] {
                check(&serde_json::from_str(&json.unwrap()).unwrap());
            }
        }
    }

    #[test]
    fn ordinary_text_is_unchanged() {
        let text = "Line\n\t\"quoted\" \\ / ünï 漢字 👩‍👩‍👧 שלום \u{200f}";
        let written: String = serde_json::from_str(&to_json(text).unwrap()).unwrap();
        assert_eq!(written, text);
        assert_eq!(plain("a\r\nb\u{1b}[31m\u{9b}c\u{7f}"), "a\nb[31mc");
        assert_eq!(
            to_json("a\r\nb\u{1b}[31m\u{9b}c\u{7f}").unwrap(),
            r#""a\nb[31mc""#
        );
    }

    #[test]
    fn only_web_links_pass() {
        assert_eq!(
            link("https://example.test/a?b=1#c").as_deref(),
            Some("https://example.test/a?b=1#c")
        );
        assert_eq!(
            link("HTTP://Example.test/\u{1b}]").as_deref(),
            Some("http://example.test/%1B]")
        );
        for refused in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ssh://host",
            "/etc/passwd",
            "",
            "https://",
        ] {
            assert_eq!(link(refused), None, "{refused}");
        }
    }
}
