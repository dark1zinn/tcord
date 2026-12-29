//! Reads animations within limits on the total work, at a pace a terminal can follow.

use std::time::Duration;

use image::RgbaImage;

/// Pixels decoded for one animation, over all its frames.
const MAX_DECODED: u64 = 32 * 1024 * 1024;
/// Pixels kept for one animation after scaling, over all its frames.
const MAX_KEPT: u64 = 12 * 1024 * 1024;
/// Most frames read from a file, however small they are.
const MOST_READ: u64 = 600;
/// Most frames returned.
const MOST_KEPT: u64 = 48;
/// Shortest time a frame stays on screen (8 per second). Frames in between are left out.
const SHORTEST: Duration = Duration::from_millis(125);
/// Files that ask for less get [`UNSPECIFIED`], as in web browsers.
const TOO_SHORT: Duration = Duration::from_millis(11);
const UNSPECIFIED: Duration = Duration::from_millis(100);

pub(super) struct Frame {
    pub(super) pixels: RgbaImage,
    pub(super) duration: Duration,
}

/// How many frames may be read and kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Budget {
    read: u64,
    keep: u64,
}

/// `None` when the canvas is so large that not even two frames fit; the picture is then shown
/// as a still one.
pub(super) fn budget(canvas: (u32, u32), shown: (u32, u32)) -> Option<Budget> {
    let pixels = |(width, height): (u32, u32)| (u64::from(width) * u64::from(height)).max(1);
    let budget = Budget {
        read: (MAX_DECODED / pixels(canvas)).min(MOST_READ),
        keep: (MAX_KEPT / pixels(shown)).min(MOST_KEPT),
    };
    (budget.read > 2 && budget.keep > 1).then_some(budget)
}

/// The frames of an animation, each made smaller by `fit` before the next one is decoded. A
/// broken frame ends it.
pub(super) fn collect(
    moving: image::Frames<'_>,
    budget: Budget,
    fit: impl Fn(RgbaImage) -> RgbaImage,
) -> Vec<Frame> {
    let mut kept: Vec<Frame> = Vec::new();
    let read = usize::try_from(budget.read).unwrap_or(usize::MAX);
    for frame in moving.take(read).map_while(Result::ok) {
        let mut duration = Duration::from(frame.delay());
        if duration < TOO_SHORT {
            duration = UNSPECIFIED;
        }
        if let Some(last) = kept.last_mut()
            && last.duration < SHORTEST
        {
            last.duration += duration;
            continue;
        }
        if kept.len() as u64 == budget.keep {
            break;
        }
        kept.push(Frame {
            pixels: fit(frame.into_buffer()),
            duration,
        });
    }
    if let [only] = kept.as_mut_slice() {
        only.duration = Duration::ZERO;
    }
    kept
}
