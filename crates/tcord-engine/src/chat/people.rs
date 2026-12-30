//! Finds whom to mention by a part of the name.

use std::collections::HashMap;

use icu_normalizer::DecomposingNormalizerBorrowed;

/// How well a name fits; less is better.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Fit {
    Start,
    WordStart,
    Inside,
}

/// Lower case without accents and decoration, so that `sao` finds `São`.
pub(super) fn fold(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    DecomposingNormalizerBorrowed::new_nfkd()
        .normalize(text)
        .chars()
        .filter(|char| !matches!(char, '\u{300}'..='\u{36f}'))
        .flat_map(char::to_lowercase)
        .collect()
}

/// `query` is folded already.
pub(super) fn fit(query: &str, name: &str) -> Option<Fit> {
    let name = fold(name);
    let at = name.find(query)?;
    if at == 0 {
        return Some(Fit::Start);
    }
    let starts_word = name
        .match_indices(query)
        .filter_map(|(at, _)| name.get(..at))
        .any(|before| !before.ends_with(char::is_alphanumeric));
    Some(if starts_word {
        Fit::WordStart
    } else {
        Fit::Inside
    })
}

/// The people of a channel by when they last wrote there, 0 for the last one.
pub(super) fn last_authors<'a>(
    newest_first: impl Iterator<Item = &'a str>,
) -> HashMap<&'a str, usize> {
    let mut authors = HashMap::new();
    for author in newest_first {
        let next = authors.len();
        authors.entry(author).or_insert(next);
    }
    authors
}
