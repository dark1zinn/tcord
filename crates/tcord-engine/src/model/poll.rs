//! Polls: <https://docs.discord.food/resources/message#poll-object>

use serde::{Deserialize, Deserializer, Serialize};

use super::{Emoji, Timestamp, de};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct Poll {
    pub question: String,
    pub answers: Vec<PollAnswer>,
    #[serde(serialize_with = "de::write_optional_time")]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub ends: Option<Timestamp>,
    /// Whether people can choose several answers.
    pub multiple: bool,
    /// Whether the votes are known. Discord sometimes leaves them out.
    pub counted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct PollAnswer {
    pub id: u32,
    pub text: String,
    pub emoji: Option<Emoji>,
    pub votes: u32,
    /// Whether the signed-in user chose it.
    pub voted: bool,
}

impl Poll {
    /// Take over the votes from what was known before, when this poll came without them.
    pub(crate) fn keep_votes(&mut self, known: &Self) {
        if self.counted || !known.counted {
            return;
        }
        self.counted = true;
        for answer in &mut self.answers {
            if let Some(known) = known.answers.iter().find(|known| known.id == answer.id) {
                answer.votes = known.votes;
                answer.voted = known.voted;
            }
        }
    }

    /// Somebody chose an answer or took that back.
    pub(crate) fn vote(&mut self, answer_id: u32, added: bool, own: bool) {
        // Without the votes so far, one more means nothing.
        if !self.counted {
            return;
        }
        if let Some(answer) = self
            .answers
            .iter_mut()
            .find(|answer| answer.id == answer_id)
        {
            // Discord repeats what the user did here.
            if own && answer.voted == added {
                return;
            }
            answer.votes = if added {
                answer.votes.saturating_add(1)
            } else {
                answer.votes.saturating_sub(1)
            };
            if own {
                answer.voted = added;
            }
        }
    }
}

#[derive(Deserialize)]
struct Raw {
    question: RawMedia,
    #[serde(default, deserialize_with = "de::list")]
    answers: Vec<RawAnswer>,
    #[serde(default, deserialize_with = "de::optional_time")]
    expiry: Option<Timestamp>,
    #[serde(default, deserialize_with = "de::or_default")]
    allow_multiselect: bool,
    #[serde(default, deserialize_with = "de::optional")]
    results: Option<RawResults>,
}

#[derive(Default, Deserialize)]
struct RawMedia {
    #[serde(default, deserialize_with = "de::text_or_empty")]
    text: String,
    #[serde(default, deserialize_with = "de::optional")]
    emoji: Option<Emoji>,
}

#[derive(Deserialize)]
struct RawAnswer {
    answer_id: u32,
    #[serde(default, deserialize_with = "de::or_default")]
    poll_media: RawMedia,
}

#[derive(Deserialize)]
struct RawResults {
    #[serde(default, deserialize_with = "de::list")]
    answer_counts: Vec<RawCount>,
}

#[derive(Deserialize)]
struct RawCount {
    id: u32,
    #[serde(default, deserialize_with = "de::or_default")]
    count: u32,
    #[serde(default, deserialize_with = "de::or_default")]
    me_voted: bool,
}

impl<'de> Deserialize<'de> for Poll {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Raw::deserialize(deserializer)?;
        let counts = raw.results.as_ref().map(|results| &results.answer_counts);
        let answers = raw
            .answers
            .into_iter()
            .map(|answer| {
                // An answer nobody chose is missing in the counts.
                let count = counts
                    .into_iter()
                    .flatten()
                    .find(|count| count.id == answer.answer_id);
                PollAnswer {
                    id: answer.answer_id,
                    text: answer.poll_media.text,
                    emoji: answer.poll_media.emoji,
                    votes: count.map_or(0, |count| count.count),
                    voted: count.is_some_and(|count| count.me_voted),
                }
            })
            .collect();
        Ok(Self {
            question: raw.question.text,
            answers,
            ends: raw.expiry,
            multiple: raw.allow_multiselect,
            counted: counts.is_some(),
        })
    }
}
