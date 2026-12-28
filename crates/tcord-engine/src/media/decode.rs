//! Turns PNG, JPEG, GIF and WebP files into small RGBA pictures.

use std::io::Cursor;
use std::time::Duration;

use image::codecs::gif::GifDecoder;
use image::codecs::jpeg::JpegDecoder;
use image::codecs::png::PngDecoder;
use image::codecs::webp::WebPDecoder;
use image::imageops::{self, FilterType};
use image::{
    AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageResult, Limits, RgbaImage,
};

use super::frames::{self, Frame};
use super::{Fit, unreadable};
use crate::error::{EngineError, Result};

/// Largest canvas decoded, in pixels. Checked before anything is decoded: a tiny file can claim
/// a huge canvas.
const MAX_CANVAS: u64 = 4096 * 4096;
/// Memory a decoder may use: a few canvases.
const MAX_DECODER_BYTES: u64 = 4 * 4 * MAX_CANVAS;

pub(super) struct Picture {
    /// Size of the original.
    pub(super) source: (u32, u32),
    /// At least one, all of the same size.
    pub(super) frames: Vec<Frame>,
}

/// Decode `bytes` and fit the frames into `width`×`height`. Only the first frame of an
/// animation is returned unless `animate` is set and the animation is of a reasonable size.
pub(super) fn decode(
    bytes: &[u8],
    animate: bool,
    fit: Fit,
    width: u32,
    height: u32,
) -> Result<Picture> {
    let format = image::guess_format(bytes).map_err(|_| unreadable())?;
    let fit = |pixels| scale(pixels, fit, width, height);
    if animate
        && let Ok(Some((source, moving))) = animation(bytes, format)
        && let Some(budget) = frames::budget(source, (width, height))
    {
        let frames = frames::collect(moving, budget, fit);
        if !frames.is_empty() {
            return Ok(Picture { source, frames });
        }
    }
    let input = Cursor::new(bytes);
    let still = match format {
        ImageFormat::Png => still(PngDecoder::with_limits(input, limits())),
        ImageFormat::Jpeg => still(JpegDecoder::new(input)),
        ImageFormat::Gif => still(GifDecoder::new(input)),
        ImageFormat::WebP => still(WebPDecoder::new(input)),
        _ => Err(unreadable()),
    }?;
    Ok(Picture {
        source: still.dimensions(),
        frames: vec![Frame {
            pixels: fit(still),
            duration: Duration::ZERO,
        }],
    })
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_DECODER_BYTES);
    limits
}

/// Make the decoder observe the limits, and check the canvas.
fn limit(decoder: &mut impl ImageDecoder) -> Result<(u32, u32)> {
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_CANVAS {
        return Err(EngineError::InvalidInput(format!(
            "image too large: {width}x{height}"
        )));
    }
    decoder.set_limits(limits()).map_err(|_| unreadable())?;
    Ok((width, height))
}

fn still(decoder: ImageResult<impl ImageDecoder>) -> Result<RgbaImage> {
    let mut decoder = decoder.map_err(|_| unreadable())?;
    limit(&mut decoder)?;
    let orientation = decoder.orientation();
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| unreadable())?;
    if let Ok(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    Ok(image.into_rgba8())
}

type Animation<'a> = ((u32, u32), image::Frames<'a>);

/// The canvas size and frames of an animated file, `None` for a still one.
fn animation(bytes: &[u8], format: ImageFormat) -> Result<Option<Animation<'_>>> {
    let input = Cursor::new(bytes);
    Ok(match format {
        ImageFormat::Gif => {
            let mut decoder = GifDecoder::new(input).map_err(|_| unreadable())?;
            Some((limit(&mut decoder)?, decoder.into_frames()))
        }
        ImageFormat::Png => {
            let decoder = PngDecoder::with_limits(input, limits());
            let mut decoder = decoder.map_err(|_| unreadable())?;
            let size = limit(&mut decoder)?;
            if !decoder.is_apng().map_err(|_| unreadable())? {
                return Ok(None);
            }
            Some((
                size,
                decoder.apng().map_err(|_| unreadable())?.into_frames(),
            ))
        }
        ImageFormat::WebP => {
            let mut decoder = WebPDecoder::new(input).map_err(|_| unreadable())?;
            let size = limit(&mut decoder)?;
            decoder
                .has_animation()
                .then(|| (size, decoder.into_frames()))
        }
        _ => None,
    })
}

/// Fit a picture into a box, in good quality.
fn scale(mut pixels: RgbaImage, fit: Fit, width: u32, height: u32) -> RgbaImage {
    let (from_width, from_height) = pixels.dimensions();
    // `side` changed like `numerator` / `denominator`, at least 1.
    let by = |side: u32, numerator: u32, denominator: u32| {
        let product = u64::from(side) * u64::from(numerator);
        let rounded = (product + u64::from(denominator) / 2) / u64::from(denominator);
        u32::try_from(rounded).unwrap_or(u32::MAX).max(1)
    };
    let (to_width, to_height) = match fit {
        Fit::Contain if from_width <= width && from_height <= height => (from_width, from_height),
        Fit::Contain => {
            let filled = by(from_height, width, from_width);
            if filled <= height {
                (width, filled)
            } else {
                (by(from_width, height, from_height).min(width), height)
            }
        }
        Fit::Cover => {
            // Cut to the shape of the box first, so that nothing huge is scaled up.
            let kept_width = by(from_height, width, height).min(from_width);
            let kept_height = by(from_width, height, width).min(from_height);
            if (kept_width, kept_height) != (from_width, from_height) {
                let left = (from_width - kept_width) / 2;
                let top = (from_height - kept_height) / 2;
                pixels = imageops::crop_imm(&pixels, left, top, kept_width, kept_height).to_image();
            }
            (width, height)
        }
    };
    if pixels.dimensions() == (to_width, to_height) {
        return pixels;
    }
    // Transparent pixels have a colour too; it must not bleed into the visible ones.
    for pixel in pixels.pixels_mut() {
        let [red, green, blue, alpha] = pixel.0;
        if alpha != 255 {
            let weigh = |color: u8| (u16::from(color) * u16::from(alpha) / 255) as u8;
            pixel.0 = [weigh(red), weigh(green), weigh(blue), alpha];
        }
    }
    // Averaging first is much faster for large pictures and looks the same.
    let near = (to_width.saturating_mul(3), to_height.saturating_mul(3));
    if pixels.width() > near.0 && pixels.height() > near.1 {
        pixels = imageops::thumbnail(&pixels, near.0, near.1);
    }
    pixels = imageops::resize(&pixels, to_width, to_height, FilterType::Lanczos3);
    for pixel in pixels.pixels_mut() {
        let [red, green, blue, alpha] = pixel.0;
        if alpha != 255 && alpha != 0 {
            let restore = |color: u8| (u16::from(color) * 255 / u16::from(alpha)).min(255) as u8;
            pixel.0 = [restore(red), restore(green), restore(blue), alpha];
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use image::codecs::gif::GifEncoder;
    use image::{Delay, Rgba};

    use super::*;

    fn picture(width: u32, height: u32) -> RgbaImage {
        RgbaImage::from_fn(width, height, |x, _| {
            if x < width / 2 {
                Rgba([200, 0, 0, 255])
            } else {
                Rgba([0, 0, 200, 255])
            }
        })
    }

    fn encoded(picture: &RgbaImage, format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        let picture = DynamicImage::from(picture.clone());
        let picture = if format == ImageFormat::Jpeg {
            picture.into_rgb8().into()
        } else {
            picture
        };
        picture.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    /// A GIF with one encoded frame repeated `times` times.
    fn gif(picture: &RgbaImage, times: usize, milliseconds: u32) -> Vec<u8> {
        let mut once = Vec::new();
        let delay = Delay::from_numer_denom_ms(milliseconds, 1);
        GifEncoder::new(&mut once)
            .encode_frame(image::Frame::from_parts(picture.clone(), 0, 0, delay))
            .unwrap();
        // The low bits of the flags give the size of the colour table after the 13 bytes.
        let table = match once[10] {
            flags if flags & 0x80 != 0 => 3 * (2 << (flags & 7)),
            _ => 0,
        };
        let (header, rest) = once.split_at(13 + table);
        let (frame, trailer) = rest.split_at(rest.len() - 1);
        [header, &frame.repeat(times), trailer].concat()
    }

    fn near(actual: &Rgba<u8>, expected: [u8; 4]) -> bool {
        actual
            .0
            .iter()
            .zip(expected)
            .all(|(actual, expected)| actual.abs_diff(expected) < 12)
    }

    #[test]
    fn reads_four_formats() {
        for format in [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::Gif,
            ImageFormat::WebP,
        ] {
            let bytes = encoded(&picture(64, 32), format);
            let decoded = decode(&bytes, true, Fit::Contain, 32, 32).unwrap();
            assert_eq!(decoded.source, (64, 32), "{format:?}");
            let [frame] = decoded.frames.as_slice() else {
                panic!("{format:?} is not animated");
            };
            assert_eq!(frame.pixels.dimensions(), (32, 16), "{format:?}");
            assert_eq!(frame.duration, Duration::ZERO);
            let colors = [frame.pixels.get_pixel(4, 8), frame.pixels.get_pixel(28, 8)];
            assert!(near(colors[0], [200, 0, 0, 255]), "{format:?} {colors:?}");
            assert!(near(colors[1], [0, 0, 200, 255]), "{format:?} {colors:?}");
        }
        assert!(decode(b"<svg></svg>", false, Fit::Contain, 8, 8).is_err());
        assert!(decode(b"\x89PNG\r\n\x1a\n", true, Fit::Contain, 8, 8).is_err());
        assert!(decode(b"", false, Fit::Contain, 8, 8).is_err());
    }

    #[test]
    fn fits_or_covers_the_box() {
        let size = |from: (u32, u32), fit, (width, height): (u32, u32)| {
            scale(RgbaImage::new(from.0, from.1), fit, width, height).dimensions()
        };
        assert_eq!(size((300, 100), Fit::Contain, (30, 30)), (30, 10));
        assert_eq!(size((100, 300), Fit::Contain, (30, 30)), (10, 30));
        assert_eq!(size((10, 5), Fit::Contain, (30, 30)), (10, 5));
        assert_eq!(size((5000, 1), Fit::Contain, (30, 30)), (30, 1));
        assert_eq!(size((300, 100), Fit::Cover, (30, 30)), (30, 30));
        assert_eq!(size((10, 5), Fit::Cover, (30, 40)), (30, 40));
        assert_eq!(size((1, 100_000), Fit::Cover, (2048, 1)), (2048, 1));
        // The middle is kept: both colours of a wide picture.
        let covered = scale(picture(90, 30), Fit::Cover, 10, 10);
        assert!(near(covered.get_pixel(1, 5), [200, 0, 0, 255]));
        assert!(near(covered.get_pixel(8, 5), [0, 0, 200, 255]));
    }

    #[test]
    fn the_colour_of_transparent_pixels_does_not_bleed() {
        let half = RgbaImage::from_fn(64, 64, |x, _| {
            if x < 32 {
                Rgba([0, 255, 0, 0])
            } else {
                Rgba([255, 0, 0, 255])
            }
        });
        let small = scale(half, Fit::Contain, 9, 9);
        let visible = small.pixels().filter(|pixel| pixel.0[3] > 30);
        assert!(visible.clone().count() > 0);
        assert!(visible.into_iter().all(|pixel| pixel.0[1] < 12));
    }

    #[test]
    fn fast_animations_keep_their_length() {
        // 20 frames of 50 ms take one second.
        let bytes = gif(&picture(16, 16), 20, 50);
        let frames = decode(&bytes, true, Fit::Contain, 16, 16).unwrap().frames;
        assert!((2..=8).contains(&frames.len()), "{}", frames.len());
        let total: Duration = frames.iter().map(|frame| frame.duration).sum();
        assert_eq!(total, Duration::from_secs(1));
        let still = decode(&bytes, false, Fit::Contain, 16, 16).unwrap();
        assert_eq!(still.frames.len(), 1);
        // Long ones end early.
        let bytes = gif(&picture(16, 16), 500, 200);
        let frames = decode(&bytes, true, Fit::Contain, 16, 16).unwrap().frames;
        assert_eq!(frames.len(), 48);
    }

    #[test]
    fn a_hostile_gif_is_refused_quickly() {
        let plain = RgbaImage::from_pixel(4096, 4096, Rgba([1, 2, 3, 255]));
        let bytes = gif(&plain, 60, 20);
        assert!(bytes.len() < 4 * 1024 * 1024, "{}", bytes.len());
        let started = Instant::now();
        // Not played: one frame instead of a gigapixel of them.
        let decoded = decode(&bytes, true, Fit::Contain, 40, 40).unwrap();
        assert_eq!(decoded.frames.len(), 1);
        assert!(started.elapsed() < Duration::from_secs(5));

        // Refused before anything is decoded.
        let mut huge = gif(&picture(4, 4), 60, 20);
        huge[6..10].fill(0xff); // the canvas claims 65535x65535
        let started = Instant::now();
        assert!(decode(&huge, true, Fit::Contain, 40, 40).is_err());
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn a_broken_animation_shows_what_is_readable() {
        let bytes = gif(&picture(64, 64), 10, 200);
        let cut = &bytes[..bytes.len() * 55 / 100];
        let frames = decode(cut, true, Fit::Contain, 64, 64).unwrap().frames;
        assert!((4..=6).contains(&frames.len()), "{}", frames.len());
    }
}
