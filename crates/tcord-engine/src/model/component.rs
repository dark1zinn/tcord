//! Message components: the layouts, buttons and menus of apps.
//! <https://docs.discord.food/resources/components>

use serde::{Deserialize, Deserializer, Serialize};

use super::{Attachment, Emoji, de};

/// One part of a layout. What people can only click is reduced to what it says.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(
    test,
    derive(ts_rs::TS),
    ts(
        export,
        tag = "type",
        rename_all = "camelCase",
        rename_all_fields = "camelCase"
    )
)]
pub enum Component {
    /// Buttons beside each other, or one menu.
    Row {
        components: Vec<Component>,
    },
    Button {
        label: Option<String>,
        emoji: Option<Emoji>,
        /// Where a link button leads.
        url: Option<String>,
        /// Names the button to its app. Buttons that lead somewhere or sell something have none.
        custom_id: Option<String>,
        disabled: bool,
    },
    Menu {
        placeholder: Option<String>,
        /// Names the menu to its app.
        custom_id: String,
        kind: MenuKind,
        /// Only of a menu with options.
        options: Vec<MenuOption>,
        /// How many have to be chosen, and how many can be.
        min: u8,
        max: u8,
        disabled: bool,
    },
    /// Texts with a picture or a button beside them.
    Section {
        components: Vec<Component>,
        accessory: Option<Box<Component>>,
    },
    Text {
        content: String,
    },
    /// Pictures and videos.
    Gallery {
        items: Vec<Attachment>,
    },
    File {
        file: Attachment,
    },
    Separator {
        /// Whether a line is drawn, not only a space left.
        divider: bool,
    },
    /// A box around other components.
    Container {
        components: Vec<Component>,
        /// RGB colour of the bar beside it.
        color: Option<u32>,
        spoiler: bool,
    },
    /// Something newer than this program.
    Unknown {
        kind: u32,
    },
}

/// What one chooses from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub enum MenuKind {
    Options,
    Users,
    Roles,
    /// People and roles.
    Mentionables,
    Channels,
}

impl MenuKind {
    /// Discord's number for this type of component.
    pub(crate) fn number(self) -> u32 {
        match self {
            Self::Options => 3,
            Self::Users => 5,
            Self::Roles => 6,
            Self::Mentionables => 7,
            Self::Channels => 8,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, rename_all = "camelCase"))]
pub struct MenuOption {
    #[serde(default, deserialize_with = "de::text_or_empty")]
    pub label: String,
    #[serde(deserialize_with = "de::id")]
    pub value: String,
    #[serde(default, deserialize_with = "de::text")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    pub emoji: Option<Emoji>,
    /// Chosen as long as nobody chose something else.
    #[serde(
        rename(deserialize = "default"),
        default,
        deserialize_with = "de::or_default"
    )]
    pub chosen: bool,
}

impl Component {
    /// Call `visit` for this component and everything in it.
    pub(crate) fn walk<'a>(&'a self, visit: &mut impl FnMut(&'a Self)) {
        visit(self);
        match self {
            Self::Row { components } | Self::Container { components, .. } => {
                components.iter().for_each(|child| child.walk(visit));
            }
            Self::Section {
                components,
                accessory,
            } => {
                components.iter().for_each(|child| child.walk(visit));
                if let Some(accessory) = accessory {
                    accessory.walk(visit);
                }
            }
            _ => {}
        }
    }
}

/// The fields of all components together.
#[derive(Deserialize)]
struct Raw {
    #[serde(rename = "type")]
    kind: u32,
    #[serde(default, deserialize_with = "de::list")]
    components: Vec<Component>,
    #[serde(default, deserialize_with = "de::optional")]
    accessory: Option<Box<Component>>,
    #[serde(default, deserialize_with = "de::text_or_empty")]
    content: String,
    #[serde(default, deserialize_with = "de::text")]
    label: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    emoji: Option<Emoji>,
    #[serde(default, deserialize_with = "de::link")]
    url: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    placeholder: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    custom_id: Option<String>,
    #[serde(default, deserialize_with = "de::list")]
    options: Vec<MenuOption>,
    #[serde(default, deserialize_with = "de::optional")]
    min_values: Option<u8>,
    #[serde(default, deserialize_with = "de::optional")]
    max_values: Option<u8>,
    #[serde(default, deserialize_with = "de::or_default")]
    disabled: bool,
    #[serde(default, deserialize_with = "de::list")]
    items: Vec<RawItem>,
    /// Of a thumbnail.
    #[serde(default, deserialize_with = "de::optional")]
    media: Option<RawMedia>,
    #[serde(default, deserialize_with = "de::optional")]
    file: Option<RawMedia>,
    #[serde(default, deserialize_with = "de::text")]
    name: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    size: u64,
    #[serde(default, deserialize_with = "de::text")]
    description: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    spoiler: bool,
    #[serde(default, deserialize_with = "de::optional")]
    divider: Option<bool>,
    #[serde(default, deserialize_with = "de::optional")]
    accent_color: Option<u32>,
}

#[derive(Deserialize)]
struct RawItem {
    media: RawMedia,
    #[serde(default, deserialize_with = "de::text")]
    description: Option<String>,
    #[serde(default, deserialize_with = "de::or_default")]
    spoiler: bool,
}

#[derive(Default, Deserialize)]
struct RawMedia {
    #[serde(default, deserialize_with = "de::link_or_empty")]
    url: String,
    #[serde(default, deserialize_with = "de::link")]
    proxy_url: Option<String>,
    #[serde(default, deserialize_with = "de::text")]
    content_type: Option<String>,
    #[serde(default, deserialize_with = "de::optional")]
    width: Option<u32>,
    #[serde(default, deserialize_with = "de::optional")]
    height: Option<u32>,
}

impl RawMedia {
    /// As a file, so that it is drawn, named and hidden like one.
    fn into_file(
        self,
        name: Option<String>,
        description: Option<String>,
        spoiler: bool,
    ) -> Attachment {
        let from_url = || {
            let path = self.url.split(['?', '#']).next()?;
            path.rsplit('/').next().map(str::to_owned)
        };
        Attachment {
            filename: name.or_else(from_url).unwrap_or_default(),
            url: self.url,
            proxy_url: self.proxy_url,
            size: 0,
            content_type: self.content_type,
            width: self.width,
            height: self.height,
            description,
            seconds: None,
            spoiler,
        }
    }
}

impl From<Raw> for Component {
    fn from(raw: Raw) -> Self {
        match raw.kind {
            1 => Self::Row {
                components: raw.components,
            },
            2 => Self::Button {
                label: raw.label,
                emoji: raw.emoji,
                url: raw.url,
                custom_id: raw.custom_id,
                disabled: raw.disabled,
            },
            3 | 5..=8 => Self::Menu {
                placeholder: raw.placeholder,
                custom_id: raw.custom_id.unwrap_or_default(),
                kind: match raw.kind {
                    3 => MenuKind::Options,
                    5 => MenuKind::Users,
                    6 => MenuKind::Roles,
                    7 => MenuKind::Mentionables,
                    _ => MenuKind::Channels,
                },
                options: raw.options,
                min: raw.min_values.unwrap_or(1),
                max: raw.max_values.unwrap_or(1).max(1),
                disabled: raw.disabled,
            },
            9 => Self::Section {
                components: raw.components,
                accessory: raw.accessory,
            },
            10 => Self::Text {
                content: raw.content,
            },
            11 => Self::Gallery {
                items: raw
                    .media
                    .map(|media| media.into_file(None, raw.description, raw.spoiler))
                    .into_iter()
                    .collect(),
            },
            12 => Self::Gallery {
                items: raw
                    .items
                    .into_iter()
                    .map(|item| item.media.into_file(None, item.description, item.spoiler))
                    .collect(),
            },
            13 => {
                let media = raw.file.unwrap_or_default();
                let mut file = media.into_file(raw.name, None, raw.spoiler);
                file.size = raw.size;
                Self::File { file }
            }
            14 => Self::Separator {
                divider: raw.divider.unwrap_or(true),
            },
            17 => Self::Container {
                components: raw.components,
                color: raw.accent_color,
                spoiler: raw.spoiler,
            },
            kind => Self::Unknown { kind },
        }
    }
}

impl<'de> Deserialize<'de> for Component {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Raw::deserialize(deserializer).map(Self::from)
    }
}
