//! Finds the ids mentioned in a message text.

use super::view::NameKind;

/// Every distinct `<@1>`, `<@!1>`, `<@&1>` and `<#1>` in `text`.
pub(super) fn mentioned(text: &str) -> Vec<(NameKind, &str)> {
    let mut found = Vec::new();
    for part in text.split('<').skip(1) {
        let Some((inside, _)) = part.split_once('>') else {
            continue;
        };
        let (kind, id) = if let Some(id) = inside.strip_prefix("@&") {
            (NameKind::Role, id)
        } else if let Some(id) = inside.strip_prefix("@!") {
            (NameKind::User, id)
        } else if let Some(id) = inside.strip_prefix('@') {
            (NameKind::User, id)
        } else if let Some(id) = inside.strip_prefix('#') {
            (NameKind::Channel, id)
        } else {
            continue;
        };
        let is_id = !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit());
        if is_id && !found.contains(&(kind, id)) {
            found.push((kind, id));
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_each_mention_once() {
        let text = "<@1> <@!2> <@&3> <#4> <@1> <@x> <@> a < b <:blob:5> <@6 <@7>";
        assert_eq!(
            mentioned(text),
            [
                (NameKind::User, "1"),
                (NameKind::User, "2"),
                (NameKind::Role, "3"),
                (NameKind::Channel, "4"),
                (NameKind::User, "7"),
            ]
        );
    }
}
