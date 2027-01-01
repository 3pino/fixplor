//! Makes the small copy of an image: no larger than asked on either edge, upright, as JPEG, or as PNG where it has
//! transparency. An animated image gives its first frame.

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::metadata::Orientation;
use image::{DynamicImage, GrayImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits, RgbImage};
use std::io::Cursor;

/// The decoded image and what is needed to show it like the original
struct Decoded {
    image: DynamicImage,
    orientation: Orientation,
    profile: Option<Vec<u8>>,
}

/// None for a format that is not made here, or an image that cannot be read
pub fn shrink(data: &[u8], side: u32) -> Option<Vec<u8>> {
    let format = image::guess_format(data).ok()?;
    let decoded = match format {
        ImageFormat::Jpeg if holds_too_much(data) => None,
        ImageFormat::Jpeg => jpeg(data, side).or_else(|| any(data)),
        ImageFormat::Png | ImageFormat::Gif | ImageFormat::WebP | ImageFormat::Bmp => any(data),
        _ => None,
    }?;
    let mut image = decoded.image;
    // a smaller image is not enlarged
    if image.width() > side || image.height() > side {
        image = image.thumbnail(side, side);
    }
    image.apply_orientation(decoded.orientation);
    encode(&image, decoded.profile)
}

/// A progressive or lossless JPEG is held whole while it is decoded, however small the copy asked for, and neither
/// decoder checks that against a limit: an allocation that fails ends the app. Also true of one whose header cannot be
/// read here, as its size is unknown
fn holds_too_much(data: &[u8]) -> bool {
    use jpeg_decoder::{CodingProcess, Decoder};
    let mut decoder = Decoder::new(data);
    let (Ok(()), Some(info), Some(max)) = (decoder.read_info(), decoder.info(), Limits::default().max_alloc) else { return true };
    // each sample is held as a 16-bit coefficient
    let held = u64::from(info.width) * u64::from(info.height) * info.pixel_format.pixel_bytes() as u64 * 2;
    info.coding_process != CodingProcess::DctSequential && held > max
}

/// A JPEG is decoded at an eighth, a quarter or half of its size where that is still large enough, which takes a
/// fraction of the time and memory
fn jpeg(data: &[u8], side: u32) -> Option<Decoded> {
    use jpeg_decoder::{Decoder, PixelFormat};
    let mut decoder = Decoder::new(data);
    decoder.set_max_decoding_buffer_size(usize::try_from(Limits::default().max_alloc?).ok()?);
    let side = u16::try_from(side).ok()?;
    decoder.scale(side, side).ok()?;
    let pixels = decoder.decode().ok()?;
    let info = decoder.info()?;
    let (width, height) = (info.width.into(), info.height.into());
    let image = match info.pixel_format {
        PixelFormat::L8 => DynamicImage::ImageLuma8(GrayImage::from_raw(width, height, pixels)?),
        PixelFormat::RGB24 => DynamicImage::ImageRgb8(RgbImage::from_raw(width, height, pixels)?),
        // 16-bit and CMYK are rare: left to the other decoder
        _ => return None,
    };
    let orientation = decoder.exif_data().and_then(Orientation::from_exif_chunk).unwrap_or(Orientation::NoTransforms);
    Some(Decoded { image, orientation, profile: decoder.icc_profile() })
}

fn any(data: &[u8]) -> Option<Decoded> {
    let mut decoder = ImageReader::new(Cursor::new(data)).with_guessed_format().ok()?.into_decoder().ok()?;
    Limits::default().reserve(decoder.total_bytes()).ok()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let profile = decoder.icc_profile().ok().flatten();
    Some(Decoded { image: DynamicImage::from_decoder(decoder).ok()?, orientation, profile })
}

/// A colour profile says which kind of pixels it is for (bytes 16 to 20). One for other pixels than those written
/// (a CMYK profile, after the decoder made RGB) would distort the colours
fn profile_for(profile: Option<Vec<u8>>, kind: &[u8; 4]) -> Option<Vec<u8>> {
    profile.filter(|p| p.get(16..20) == Some(kind.as_slice()))
}

fn encode(image: &DynamicImage, profile: Option<Vec<u8>>) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let grey = !image.color().has_color();
    if image.color().has_alpha() {
        let rgba = image.to_rgba8();
        if rgba.pixels().any(|p| p[3] < u8::MAX) {
            let mut encoder = PngEncoder::new(&mut out);
            if let Some(profile) = profile_for(profile, b"RGB ") {
                let _ = encoder.set_icc_profile(profile);
            }
            DynamicImage::ImageRgba8(rgba).write_with_encoder(encoder).ok()?;
            return Some(out);
        }
    }
    let mut encoder = JpegEncoder::new(&mut out);
    if let Some(profile) = profile_for(profile, if grey { b"GRAY" } else { b"RGB " }) {
        let _ = encoder.set_icc_profile(profile);
    }
    // JPEG holds 8-bit grey or colour
    let flat = if grey { DynamicImage::ImageLuma8(image.to_luma8()) } else { DynamicImage::ImageRgb8(image.to_rgb8()) };
    flat.write_with_encoder(encoder).ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, Rgba, RgbaImage};

    fn written(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        image.write_to(&mut out, format).unwrap();
        out.into_inner()
    }

    /// Red on the left half, blue on the right
    fn halves(width: u32, height: u32) -> DynamicImage {
        DynamicImage::ImageRgb8(RgbImage::from_fn(width, height, |x, _| if x < width / 2 { Rgb([230, 20, 20]) } else { Rgb([20, 20, 230]) }))
    }

    fn red(pixel: Rgba<u8>) -> bool {
        pixel[0] > 150 && pixel[2] < 100
    }

    #[test]
    fn every_format_made_here_gives_a_copy_that_fits() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::Gif, ImageFormat::WebP, ImageFormat::Bmp] {
            let made = shrink(&written(&halves(800, 400), format), 128).unwrap_or_else(|| panic!("{format:?}"));
            let shown = image::load_from_memory(&made).unwrap();
            assert_eq!((shown.width(), shown.height()), (128, 64), "{format:?}");
            assert!(red(shown.to_rgba8()[(10, 10)]), "{format:?}");
        }
    }

    #[test]
    fn a_small_image_keeps_its_size() {
        let shown = image::load_from_memory(&shrink(&written(&halves(40, 20), ImageFormat::Png), 128).unwrap()).unwrap();
        assert_eq!((shown.width(), shown.height()), (40, 20));
    }

    #[test]
    fn transparency_is_kept_as_png_and_an_opaque_image_becomes_jpeg() {
        let clear = DynamicImage::ImageRgba8(RgbaImage::from_fn(300, 300, |x, _| if x < 150 { Rgba([0, 0, 0, 0]) } else { Rgba([9, 9, 9, 255]) }));
        let made = shrink(&written(&clear, ImageFormat::Png), 128).unwrap();
        assert_eq!(image::guess_format(&made).unwrap(), ImageFormat::Png);
        assert_eq!(image::load_from_memory(&made).unwrap().to_rgba8()[(5, 5)][3], 0);
        let opaque = DynamicImage::ImageRgba8(RgbaImage::from_pixel(300, 300, Rgba([9, 9, 9, 255])));
        assert_eq!(image::guess_format(&shrink(&written(&opaque, ImageFormat::Png), 128).unwrap()).unwrap(), ImageFormat::Jpeg);
    }

    /// A JPEG that says it is to be turned a quarter clockwise (EXIF orientation 6), as a phone held upright writes
    #[test]
    fn a_photo_is_turned_as_its_exif_says() {
        let mut jpeg = written(&halves(400, 200), ImageFormat::Jpeg);
        let exif: &[u8] = &[
            b'E', b'x', b'i', b'f', 0, 0, b'I', b'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
        ];
        let mut segment = vec![0xFF, 0xE1];
        segment.extend_from_slice(&u16::try_from(exif.len() + 2).unwrap().to_be_bytes());
        segment.extend_from_slice(exif);
        jpeg.splice(2..2, segment);
        let shown = image::load_from_memory(&shrink(&jpeg, 128).unwrap()).unwrap().to_rgba8();
        assert_eq!((shown.width(), shown.height()), (64, 128));
        // what was on the left is now on top
        assert!(red(shown[(32, 10)]) && !red(shown[(32, 118)]));
    }

    /// The start of a JPEG up to where its size is said (`marker`: 0xC0 baseline, 0xC2 progressive)
    fn header(marker: u8, side: u16) -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8, 0xFF, marker, 0, 17, 8];
        out.extend_from_slice(&side.to_be_bytes());
        out.extend_from_slice(&side.to_be_bytes());
        out.extend_from_slice(&[3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
        out
    }

    #[test]
    fn a_jpeg_that_would_be_held_whole_beyond_the_limit_is_not_decoded() {
        assert!(holds_too_much(&header(0xC2, 65535)));
        assert!(shrink(&header(0xC2, 65535), 128).is_none());
        assert!(!holds_too_much(&header(0xC2, 4000)));
        // read a part at a time
        assert!(!holds_too_much(&header(0xC0, 65535)));
        assert!(!holds_too_much(&written(&halves(800, 400), ImageFormat::Jpeg)));
    }

    #[test]
    fn what_cannot_be_made_gives_nothing() {
        assert!(shrink(b"<svg xmlns='http://www.w3.org/2000/svg'/>", 128).is_none());
        assert!(shrink(b"not an image", 128).is_none());
        let mut cut = written(&halves(100, 100), ImageFormat::Png);
        cut.truncate(40);
        assert!(shrink(&cut, 128).is_none());
    }
}
