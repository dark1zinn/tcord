//! What the desktop's clipboard holds. Text arrives through the terminal; this is for the rest.

use std::path::{Path, PathBuf};
use std::time::Duration;

use arboard::Error;
use image::{ExtendedColorType, ImageFormat};
use serde::Serialize;
use tokio::time::timeout;

use crate::error::{EngineError, Result};

/// The program that owns the clipboard may never answer.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(
    test,
    derive(ts_rs::TS),
    ts(export, tag = "kind", rename_all = "camelCase")
)]
pub enum Clipboard {
    /// Files copied in a file manager.
    Files {
        paths: Vec<String>,
    },
    /// A picture, now a file.
    Picture {
        path: String,
    },
    Text {
        text: String,
    },
    Empty,
}

/// Read the clipboard. A picture is written to `picture`, a file only the user can read.
pub async fn read_clipboard(picture: PathBuf) -> Result<Clipboard> {
    let work = tokio::task::spawn_blocking(move || read(&picture));
    match timeout(ANSWER_WITHIN, work).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(EngineError::Desktop("the task failed".into())),
        Err(_) => Err(EngineError::Desktop("the clipboard does not answer".into())),
    }
}

fn read(picture: &Path) -> Result<Clipboard> {
    let refused = |error: Error| EngineError::Desktop(error.to_string());
    let mut clipboard = arboard::Clipboard::new().map_err(refused)?;
    if let Ok(files) = clipboard.get().file_list()
        && !files.is_empty()
    {
        let paths = files.iter().filter_map(|path| path.to_str());
        return Ok(Clipboard::Files {
            paths: paths.map(str::to_owned).collect(),
        });
    }
    // A copied picture often has its address as text besides.
    if let Ok(image) = clipboard.get_image() {
        let (width, height) = (image.width as u32, image.height as u32);
        write_png(picture, &image.bytes, width, height)?;
        return Ok(Clipboard::Picture {
            path: picture.to_string_lossy().into_owned(),
        });
    }
    match clipboard.get_text() {
        Ok(text) if !text.is_empty() => Ok(Clipboard::Text { text }),
        Ok(_) | Err(Error::ContentNotAvailable) => Ok(Clipboard::Empty),
        Err(error) => Err(refused(error)),
    }
}

fn write_png(path: &Path, rgba: &[u8], width: u32, height: u32) -> Result<()> {
    let failed = |error: std::io::Error| EngineError::File(error.to_string());
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder).map_err(failed)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = std::io::BufWriter::new(options.open(path).map_err(failed)?);
    image::write_buffer_with_format(
        &mut file,
        rgba,
        width,
        height,
        ExtendedColorType::Rgba8,
        ImageFormat::Png,
    )
    .map_err(|error| EngineError::File(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_becomes_a_file_only_the_user_can_read() {
        let name = format!("tcord-clipboard-{}", crate::generate_nonce());
        let folder = std::env::temp_dir().join(name);
        let path = folder.join("picture.png");
        let pixels = [10, 20, 30, 255, 40, 50, 60, 128];
        write_png(&path, &pixels, 2, 1).unwrap();
        let read = image::open(&path).unwrap().to_rgba8();
        assert_eq!((read.width(), read.height()), (2, 1));
        assert_eq!(read.into_raw(), pixels);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // An existing file is never overwritten.
        assert!(write_png(&path, &pixels, 2, 1).is_err());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
