//! The engine's log file. Only Tcord's own events are written: they carry no message text, no
//! ids and no secrets.

use std::fs::{self, File};
use std::io;
use std::path::Path;
use std::sync::{Mutex, Once};

use tracing::level_filters::LevelFilter;
use tracing_subscriber::filter::Targets;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::{Layer, fmt, registry};

/// A larger file is set aside as `<name>.old` when the next run starts.
const MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Write events up to `level` to `path`. The first call in a process wins.
pub(crate) fn start(path: &Path, level: LevelFilter) -> io::Result<()> {
    let layer = fmt::layer()
        .with_ansi(false)
        .with_writer(Mutex::new(open(path)?))
        .with_filter(
            Targets::new()
                .with_target("tcord_engine", level)
                .with_target("tcord_node", level),
        );
    let _ = tracing::subscriber::set_global_default(registry().with(layer));
    Ok(())
}

fn open(path: &Path) -> io::Result<File> {
    if fs::metadata(path).is_ok_and(|metadata| metadata.len() > MAX_BYTES) {
        let mut old = path.as_os_str().to_owned();
        old.push(".old");
        fs::rename(path, old)?;
    }
    let mut options = File::options();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// Log where a panic happened instead of printing it over the interface. The message is left
/// out, because it could quote data.
pub(crate) fn catch_panics() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|panic| {
            let location = panic.location().map(ToString::to_string);
            tracing::error!(location, "panic");
        }));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_is_private_and_set_aside_when_large() {
        let dir = std::env::temp_dir().join(format!("tcord-log-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("engine.log");
        fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        let file = open(&path).unwrap();
        assert_eq!(file.metadata().unwrap().len(), 0);
        assert!(dir.join("engine.log.old").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
