//! Native clipboard read for "Add picture".
//!
//! Linux: the Tauri/wry runtime already runs a GTK main loop, so the clipboard is read with
//! GTK on the GTK main thread (`AppHandle::run_on_main_thread`). A focused GTK app may read
//! the Wayland clipboard without extra protocols, and the same code works on X11.
//!
//! Main-thread safety: only the *asynchronous* GTK request API is used
//! (`request_image` → `request_uris` → `request_text`, each started from the previous
//! callback). The main thread is never blocked (no `wait_for_*`, which would spin a nested
//! main loop and could hang the UI if the clipboard owner never answers) and never waits on
//! the async runtime. The result travels back through a oneshot channel; the async command
//! waits with a timeout. The heavy work (PNG encoding, file decoding) runs on a blocking
//! worker thread, not on the main thread: the callback only copies the raw pixel buffer.
//!
//! Other platforms: not implemented yet (`clipboard_unavailable: not supported on this
//! platform yet`).

use std::io::Cursor;
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::time::Duration;
use tauri::{AppHandle, Runtime};

/// Refuse clipboard images above this many pixels (≈ 8K x 5K)
pub const MAX_IMAGE_PIXELS: u64 = 40_000_000;
/// Refuse PNG output above this size
pub const MAX_PNG_BYTES: usize = 25 * 1024 * 1024;
/// Refuse copied image files above this size before reading them
pub const MAX_SOURCE_FILE_BYTES: u64 = 100 * 1024 * 1024;
#[cfg(target_os = "linux")]
const CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(10);

/// What the clipboard held, ready to be stored.
#[derive(Debug)]
pub enum ClipboardContent {
    /// PNG-encoded image at original resolution
    Image { png: Vec<u8>, width: u32, height: u32 },
    /// Non-blank text
    Text(String),
    /// Nothing usable (empty clipboard, blank text or an unsupported type)
    Empty,
}

/// `clipboard_unavailable: <detail>` (the UI matches on the prefix)
pub fn unavailable(detail: impl std::fmt::Display) -> String {
    format!("clipboard_unavailable: {}", detail)
}

fn too_large() -> String {
    unavailable("image too large")
}

fn check_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err(unavailable("empty image"));
    }
    if width as u64 * height as u64 > MAX_IMAGE_PIXELS {
        return Err(too_large());
    }
    Ok(())
}

fn check_png_size(png: &[u8]) -> Result<(), String> {
    if png.len() > MAX_PNG_BYTES {
        return Err(too_large());
    }
    Ok(())
}

/// Encode an 8-bit RGB/RGBA pixel buffer with an arbitrary row stride (GdkPixbuf layout) as PNG.
pub fn encode_png_from_pixels(
    width: u32,
    height: u32,
    rowstride: usize,
    n_channels: usize,
    pixels: &[u8],
) -> Result<Vec<u8>, String> {
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

    check_dimensions(width, height)?;
    let color = match n_channels {
        3 => ExtendedColorType::Rgb8,
        4 => ExtendedColorType::Rgba8,
        n => return Err(unavailable(format!("unsupported pixel format ({} channels)", n))),
    };
    let row_bytes = width as usize * n_channels;
    // The last row of a GdkPixbuf may be shorter than rowstride
    let needed = rowstride * (height as usize - 1) + row_bytes;
    if rowstride < row_bytes || pixels.len() < needed {
        return Err(unavailable("malformed image data"));
    }
    let mut packed = Vec::with_capacity(row_bytes * height as usize);
    for row in 0..height as usize {
        let start = row * rowstride;
        packed.extend_from_slice(&pixels[start..start + row_bytes]);
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&packed, width, height, color)
        .map_err(|e| unavailable(format!("PNG encoding failed: {}", e)))?;
    check_png_size(&png)?;
    Ok(png)
}

/// Turn the bytes of an image file (PNG or JPEG) into PNG bytes at original resolution.
/// PNG input is stored as-is after validation; JPEG is decoded and re-encoded.
pub fn png_from_image_file_bytes(bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| unavailable(e))?;
    let format = reader.format();
    let (width, height) = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| unavailable(e))?
        .into_dimensions()
        .map_err(|e| unavailable(format!("unreadable image file: {}", e)))?;
    check_dimensions(width, height)?;
    match format {
        Some(image::ImageFormat::Png) => {
            check_png_size(bytes)?;
            Ok((bytes.to_vec(), width, height))
        }
        Some(image::ImageFormat::Jpeg) => {
            let decoded = reader
                .decode()
                .map_err(|e| unavailable(format!("unreadable image file: {}", e)))?;
            let mut png = Vec::new();
            decoded
                .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
                .map_err(|e| unavailable(format!("PNG encoding failed: {}", e)))?;
            check_png_size(&png)?;
            Ok((png, width, height))
        }
        _ => Err(unavailable("unsupported image file type")),
    }
}

/// Read the system clipboard, preferring an image over text.
pub async fn read_clipboard<R: Runtime>(app: &AppHandle<R>) -> Result<ClipboardContent, String> {
    #[cfg(target_os = "linux")]
    {
        linux::read_clipboard(app).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        Err(unavailable("not supported on this platform yet"))
    }
}

/// The single local PNG/JPEG file named by a clipboard URI list (file manager "Copy" of an
/// image file), if that is exactly what the list holds.
#[cfg(target_os = "linux")]
fn single_image_file(paths: &[PathBuf]) -> Option<PathBuf> {
    match paths {
        [path] if has_image_extension(path) => Some(path.clone()),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn has_image_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg"))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn load_image_file(path: &Path) -> Result<(Vec<u8>, u32, u32), String> {
    let size = std::fs::metadata(path)
        .map_err(|e| unavailable(format!("cannot read copied file: {}", e)))?
        .len();
    if size > MAX_SOURCE_FILE_BYTES {
        return Err(too_large());
    }
    let bytes = std::fs::read(path).map_err(|e| unavailable(format!("cannot read copied file: {}", e)))?;
    png_from_image_file_bytes(&bytes)
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use gtk::gdk_pixbuf::Pixbuf;
    use gtk::glib;

    /// Copied out of a GdkPixbuf on the main thread; encoded elsewhere.
    pub(super) struct RawPixels {
        width: u32,
        height: u32,
        rowstride: usize,
        n_channels: usize,
        bytes: glib::Bytes,
    }

    pub(super) enum RawClipboard {
        Pixels(RawPixels),
        ImageFile(PathBuf),
        Text(String),
        Empty,
    }

    /// Runs on the GTK main thread: cheap checks + a copy of the pixel buffer only.
    fn raw_from_pixbuf(pixbuf: &Pixbuf) -> Result<RawClipboard, String> {
        let (width, height) = (pixbuf.width().max(0) as u32, pixbuf.height().max(0) as u32);
        check_dimensions(width, height)?;
        if pixbuf.bits_per_sample() != 8 {
            return Err(unavailable("unsupported pixel format"));
        }
        Ok(RawClipboard::Pixels(RawPixels {
            width,
            height,
            rowstride: pixbuf.rowstride().max(0) as usize,
            n_channels: pixbuf.n_channels().max(0) as usize,
            bytes: pixbuf.read_pixel_bytes(),
        }))
    }

    pub(super) async fn read_clipboard<R: Runtime>(app: &AppHandle<R>) -> Result<ClipboardContent, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<RawClipboard, String>>();

        app.run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
            // 1. image data (any format gdk-pixbuf can convert)
            clipboard.request_image(move |clipboard, pixbuf| {
                if let Some(pixbuf) = pixbuf {
                    let _ = tx.send(raw_from_pixbuf(pixbuf));
                    return;
                }
                // 2. a single copied PNG/JPEG file (file managers put URIs, not image data)
                clipboard.request_uris(move |clipboard, uris| {
                    let paths: Vec<PathBuf> = uris
                        .iter()
                        .filter_map(|uri| glib::filename_from_uri(uri.as_str()).ok().map(|(p, _)| p))
                        .collect();
                    if uris.len() == paths.len() {
                        if let Some(path) = single_image_file(&paths) {
                            let _ = tx.send(Ok(RawClipboard::ImageFile(path)));
                            return;
                        }
                    }
                    // 3. text
                    clipboard.request_text(move |_, text| {
                        let content = match text {
                            Some(t) if !t.trim().is_empty() => RawClipboard::Text(t.to_string()),
                            _ => RawClipboard::Empty,
                        };
                        let _ = tx.send(Ok(content));
                    });
                });
            });
        })
        .map_err(|e| unavailable(format!("main thread unavailable: {}", e)))?;

        let raw = match tokio::time::timeout(CLIPBOARD_TIMEOUT, rx).await {
            Ok(Ok(result)) => result?,
            Ok(Err(_)) => return Err(unavailable("clipboard request was dropped")),
            Err(_) => return Err(unavailable("timed out reading the clipboard")),
        };

        match raw {
            RawClipboard::Empty => Ok(ClipboardContent::Empty),
            RawClipboard::Text(text) => Ok(ClipboardContent::Text(text)),
            RawClipboard::Pixels(p) => tokio::task::spawn_blocking(move || {
                let png = encode_png_from_pixels(p.width, p.height, p.rowstride, p.n_channels, &p.bytes)?;
                Ok(ClipboardContent::Image { png, width: p.width, height: p.height })
            })
            .await
            .map_err(|e| unavailable(e))?,
            RawClipboard::ImageFile(path) => tokio::task::spawn_blocking(move || {
                let (png, width, height) = load_image_file(&path)?;
                Ok(ClipboardContent::Image { png, width, height })
            })
            .await
            .map_err(|e| unavailable(e))?,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(png: &[u8]) -> image::DynamicImage {
        image::load_from_memory_with_format(png, image::ImageFormat::Png).unwrap()
    }

    #[test]
    fn encodes_rgba_with_row_padding() {
        // 2x2 RGBA, rowstride 12 (4 bytes padding), last row unpadded
        let mut pixels = vec![0u8; 12 + 8];
        pixels[0..4].copy_from_slice(&[255, 0, 0, 255]);
        pixels[4..8].copy_from_slice(&[0, 255, 0, 255]);
        pixels[12..16].copy_from_slice(&[0, 0, 255, 255]);
        pixels[16..20].copy_from_slice(&[9, 9, 9, 128]);
        let png = encode_png_from_pixels(2, 2, 12, 4, &pixels).unwrap();
        let img = decode(&png).to_rgba8();
        assert_eq!(img.dimensions(), (2, 2));
        assert_eq!(img.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(img.get_pixel(1, 0).0, [0, 255, 0, 255]);
        assert_eq!(img.get_pixel(0, 1).0, [0, 0, 255, 255]);
        assert_eq!(img.get_pixel(1, 1).0, [9, 9, 9, 128]);
    }

    #[test]
    fn encodes_rgb() {
        let pixels = vec![10u8; 3 * 3 * 2];
        let png = encode_png_from_pixels(3, 2, 9, 3, &pixels).unwrap();
        assert_eq!(decode(&png).to_rgb8().dimensions(), (3, 2));
    }

    #[test]
    fn rejects_bad_buffers_and_huge_images() {
        assert!(encode_png_from_pixels(2, 2, 8, 4, &[0u8; 10]).unwrap_err().starts_with("clipboard_unavailable: "));
        assert!(encode_png_from_pixels(2, 2, 8, 2, &[0u8; 16]).is_err());
        assert!(encode_png_from_pixels(0, 2, 8, 4, &[]).is_err());
        assert_eq!(
            encode_png_from_pixels(8000, 6000, 32000, 4, &[]).unwrap_err(),
            "clipboard_unavailable: image too large"
        );
    }

    #[test]
    fn image_file_bytes_png_kept_jpeg_converted() {
        let png = encode_png_from_pixels(4, 3, 12, 3, &[200u8; 36]).unwrap();
        let (out, w, h) = png_from_image_file_bytes(&png).unwrap();
        assert_eq!((w, h), (4, 3));
        assert_eq!(out, png);

        let mut jpeg = Vec::new();
        image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(5, 4, image::Rgb([1, 2, 3])))
            .write_to(&mut Cursor::new(&mut jpeg), image::ImageFormat::Jpeg)
            .unwrap();
        let (out, w, h) = png_from_image_file_bytes(&jpeg).unwrap();
        assert_eq!((w, h), (5, 4));
        assert_eq!(decode(&out).to_rgb8().dimensions(), (5, 4));

        assert!(png_from_image_file_bytes(b"not an image").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn single_image_file_rules() {
        let p = |s: &str| PathBuf::from(s);
        assert_eq!(single_image_file(&[p("/tmp/a.PNG")]), Some(p("/tmp/a.PNG")));
        assert_eq!(single_image_file(&[p("/tmp/a.jpeg")]), Some(p("/tmp/a.jpeg")));
        assert_eq!(single_image_file(&[p("/tmp/a.gif")]), None);
        assert_eq!(single_image_file(&[p("/tmp/a.png"), p("/tmp/b.png")]), None);
        assert_eq!(single_image_file(&[]), None);
    }
}
