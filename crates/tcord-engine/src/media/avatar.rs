//! Puts an avatar decoration over an avatar, laid out as in Discord.

use image::{RgbaImage, imageops};

use super::decode::Picture;
use super::frames::Frame;

/// Side of the avatar in a `width`×`height` picture: the decoration is 1.2 times as large.
pub(super) fn side(width: u32, height: u32) -> u32 {
    (width.min(height) * 5 / 6).max(1)
}

/// A round avatar with its decoration on a transparent `width`×`height` picture. One of the two
/// may be animated.
pub(super) fn decorate(
    mut avatar: Picture,
    decoration: Picture,
    width: u32,
    height: u32,
) -> Picture {
    for frame in &mut avatar.frames {
        cut_round(&mut frame.pixels);
    }
    let merge = |avatar: &Frame, decoration: &Frame| {
        let mut pixels = RgbaImage::new(width, height);
        for layer in [&avatar.pixels, &decoration.pixels] {
            let left = (i64::from(width) - i64::from(layer.width())) / 2;
            let top = (i64::from(height) - i64::from(layer.height())) / 2;
            imageops::overlay(&mut pixels, layer, left, top);
        }
        Frame {
            pixels,
            duration: avatar.duration.max(decoration.duration),
        }
    };
    let frames = match (avatar.frames.as_slice(), decoration.frames.as_slice()) {
        ([still], moving) => moving.iter().map(|frame| merge(still, frame)).collect(),
        (moving, [still, ..]) => moving.iter().map(|frame| merge(frame, still)).collect(),
        _ => Vec::new(),
    };
    Picture {
        source: avatar.source,
        frames,
    }
}

/// Make everything outside the inscribed circle transparent, with a soft edge.
fn cut_round(pixels: &mut RgbaImage) {
    let radius = pixels.width() as f32 / 2.0;
    for (x, y, pixel) in pixels.enumerate_pixels_mut() {
        let (dx, dy) = (x as f32 + 0.5 - radius, y as f32 + 0.5 - radius);
        let covered = (radius - dx.hypot(dy) + 0.5).clamp(0.0, 1.0);
        pixel.0[3] = (f32::from(pixel.0[3]) * covered) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::super::Fit;
    use super::super::decode::decode;
    use super::*;

    const AVATAR: &[u8] = include_bytes!("../../tests/fixtures/avatar.png");
    const DECORATION: &[u8] = include_bytes!("../../tests/fixtures/decoration.png");
    /// The two merged by another program (Pillow).
    const MERGED: &[u8] = include_bytes!("../../tests/fixtures/avatar-decorated.png");

    fn read(bytes: &[u8], size: u32) -> Picture {
        decode(bytes, false, Fit::Cover, size, size).unwrap()
    }

    #[test]
    fn a_merged_avatar_matches_the_reference_picture() {
        assert_eq!(side(120, 120), 100);
        let merged = decorate(read(AVATAR, 100), read(DECORATION, 120), 120, 120);
        let expected = read(MERGED, 120);
        let (merged, expected) = (&merged.frames[0].pixels, &expected.frames[0].pixels);
        // Compared as seen: the colour of a transparent pixel does not matter.
        let seen = |pixel: &image::Rgba<u8>| {
            let [red, green, blue, alpha] = pixel.0.map(f64::from);
            [
                red * alpha / 255.0,
                green * alpha / 255.0,
                blue * alpha / 255.0,
                alpha,
            ]
        };
        let differences: Vec<f64> = merged
            .pixels()
            .zip(expected.pixels())
            .flat_map(|(merged, expected)| {
                let (merged, expected) = (seen(merged), seen(expected));
                std::array::from_fn::<f64, 4, _>(|index| (merged[index] - expected[index]).abs())
            })
            .collect();
        let average = differences.iter().sum::<f64>() / differences.len() as f64;
        let largest = differences.iter().copied().fold(0.0, f64::max);
        assert!(average < 1.0, "average {average}, largest {largest}");
        assert!(largest < 40.0, "average {average}, largest {largest}");
    }
}
