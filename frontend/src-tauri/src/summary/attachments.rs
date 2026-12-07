//! Picture-note attachments for summary generation.
//!
//! The frontend-built transcript text marks picture notes with
//! `[MM:SS] [Image note: <image_file>] optional caption`. For providers that
//! accept images (see [`provider_supports_image_attachments`]) the matching
//! files under `<app_data_dir>/note_images/` are loaded, downscaled,
//! re-encoded and sent alongside the final-report prompt. Every other provider
//! (and every image that cannot be prepared) is represented only by its text
//! marker. Image problems never fail a summary.

use crate::summary::llm_client::LLMProvider;
use base64::Engine as _;
use image::{DynamicImage, GenericImageView, ImageFormat, RgbImage};
use log::{info, warn};
use once_cell::sync::Lazy;
use regex::Regex;
use sqlx::{Row, SqlitePool};
use std::collections::HashSet;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

/// Long-edge cap. 1,568 px is the "standard tier" native maximum, so the
/// image is not downscaled again server-side on any Claude model and stays
/// well below the 3,000 px safe limit for requests with more than 20 images.
pub(crate) const MAX_IMAGE_LONG_EDGE: u32 = 1568;
/// At most this many images per request (API maximum is 100 or 600 per request).
pub(crate) const MAX_IMAGES_PER_REQUEST: usize = 50;
/// Total base64 payload across all images (first-party request limit is far higher).
pub(crate) const MAX_TOTAL_BASE64_BYTES: usize = 24 * 1024 * 1024;
/// Per-image base64 payload cap (API maximum is 10 MB base64; stay well below).
pub(crate) const MAX_IMAGE_BASE64_BYTES: usize = 5 * 1024 * 1024;
/// PNG output above this size is re-encoded as JPEG.
pub(crate) const PNG_TO_JPEG_THRESHOLD_BYTES: usize = 1024 * 1024;
/// JPEG quality used when PNG output is too large.
pub(crate) const JPEG_QUALITY: u8 = 85;
/// Source files larger than this are not read at all.
const MAX_SOURCE_FILE_BYTES: u64 = 64 * 1024 * 1024;

static IMAGE_MARKER_REGEX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\[Image note: ([A-Za-z0-9_-]{1,64}\.(?:png|jpg|jpeg))\]").unwrap());
/// A `[Note]` or `[Image note: …]` marker at the start of a line, optionally
/// preceded by the `[MM:SS]` timestamp.
static NOTE_MARKER_LINE_REGEX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?m)^[ \t]*(?:\[[0-9:]+\][ \t]*)?\[(?:Note|Image note: [^\]\n]+)\]").unwrap()
});
/// Marker tokens anywhere in a text (for stripping before language detection).
static NOTE_MARKER_TOKEN_REGEX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\[(?:Note|Image note: [^\]\n]*)\]").unwrap());

/// Whether a provider receives image attachments. Only Claude for now.
///
/// To add OpenAI-style `image_url` blocks later, return true for that provider
/// here and add the provider's block shape next to the Claude one in
/// `llm_client::build_user_content`.
pub(crate) fn provider_supports_image_attachments(provider: &LLMProvider) -> bool {
    matches!(provider, LLMProvider::Claude)
}

/// `^[A-Za-z0-9_-]{1,64}\.(png|jpg|jpeg)$` — no directories, no traversal.
pub(crate) fn is_valid_image_file_name(name: &str) -> bool {
    crate::notes::images::is_valid_image_file_name(name)
}

/// True when the text contains `[Note]` or `[Image note: …]` marker lines.
pub(crate) fn text_has_note_markers(text: &str) -> bool {
    NOTE_MARKER_LINE_REGEX.is_match(text)
}

/// Removes marker tokens so they do not influence language detection.
pub(crate) fn strip_note_marker_tokens(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains('[') {
        return std::borrow::Cow::Borrowed(text);
    }
    NOTE_MARKER_TOKEN_REGEX.replace_all(text, " ")
}

/// Image file names referenced by `[Image note: <file>]` markers, in text order, deduplicated.
pub(crate) fn extract_image_markers(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    IMAGE_MARKER_REGEX
        .captures_iter(text)
        .filter_map(|captures| captures.get(1).map(|m| m.as_str().to_string()))
        .filter(|name| seen.insert(name.clone()))
        .collect()
}

/// One picture-note row from SQLite.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NoteImageRow {
    pub image_file: String,
    pub audio_start_time: Option<f64>,
}

/// An image ready to be sent to a vision provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImageAttachment {
    pub image_file: String,
    /// `[MM:SS]`, or None when the row has no recording time.
    pub timestamp_label: Option<String>,
    pub media_type: &'static str,
    pub data_base64: String,
}

impl ImageAttachment {
    /// The text label sent right before the image block.
    pub(crate) fn label(&self) -> String {
        match &self.timestamp_label {
            Some(label) => format!("Image note {} (pasted at {}):", self.image_file, label),
            None => format!("Image note {}:", self.image_file),
        }
    }

    /// Identity used in the English-summary cache fingerprint.
    pub(crate) fn cache_identity(&self) -> String {
        format!(
            "{}:{}:{}",
            self.image_file,
            self.media_type,
            crate::summary::service::stable_text_fingerprint(&self.data_base64)
        )
    }
}

/// `[MM:SS]` with total minutes, matching the frontend's `formatRecordingTime`.
pub(crate) fn format_recording_time(seconds: f64) -> Option<String> {
    if !seconds.is_finite() {
        return None;
    }
    let total = seconds.max(0.0).floor() as u64;
    Some(format!("[{:02}:{:02}]", total / 60, total % 60))
}

/// Keeps only rows with a valid file name whose exact marker occurs in `text`,
/// in row order (rows come ordered by `audio_start_time`), without duplicates.
pub(crate) fn select_attachment_rows(rows: Vec<NoteImageRow>, text: &str) -> Vec<NoteImageRow> {
    let referenced: HashSet<String> = extract_image_markers(text).into_iter().collect();
    let mut seen = HashSet::new();
    rows.into_iter()
        .filter(|row| is_valid_image_file_name(&row.image_file))
        .filter(|row| referenced.contains(&row.image_file))
        .filter(|row| seen.insert(row.image_file.clone()))
        .collect()
}

/// Reads the meeting's picture notes. Any failure (e.g. a database without the
/// `kind`/`image_file` columns) is logged and yields no rows.
pub(crate) async fn fetch_note_image_rows(pool: &SqlitePool, meeting_id: &str) -> Vec<NoteImageRow> {
    let result = sqlx::query(
        "SELECT image_file, audio_start_time, transcript FROM transcripts \
         WHERE meeting_id = ? AND kind = 'image' AND image_file IS NOT NULL \
         ORDER BY audio_start_time",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await;

    match result {
        Ok(rows) => rows
            .into_iter()
            .filter_map(|row| {
                let image_file: String = row.try_get("image_file").ok()?;
                let audio_start_time: Option<f64> = row.try_get("audio_start_time").ok().flatten();
                Some(NoteImageRow {
                    image_file,
                    audio_start_time,
                })
            })
            .collect(),
        Err(error) => {
            warn!(
                "Could not read picture notes for meeting_id={}; continuing without image attachments: {}",
                meeting_id, error
            );
            Vec::new()
        }
    }
}

/// Encoded image ready for base64.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedImage {
    pub media_type: &'static str,
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Decodes, downscales (long edge ≤ [`MAX_IMAGE_LONG_EDGE`], never upscales)
/// and re-encodes: PNG unless the PNG exceeds [`PNG_TO_JPEG_THRESHOLD_BYTES`],
/// then JPEG at [`JPEG_QUALITY`] (alpha composited onto white).
pub(crate) fn prepare_image_bytes(source: &[u8]) -> Result<PreparedImage, String> {
    let decoded = image::load_from_memory(source).map_err(|e| format!("decode failed: {e}"))?;
    let (width, height) = decoded.dimensions();
    if width == 0 || height == 0 {
        return Err("image has no pixels".to_string());
    }
    let resized = if width.max(height) > MAX_IMAGE_LONG_EDGE {
        // `resize` keeps the aspect ratio and fits within the bounds.
        decoded.resize(
            MAX_IMAGE_LONG_EDGE,
            MAX_IMAGE_LONG_EDGE,
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        decoded
    };
    let (width, height) = resized.dimensions();

    let mut png = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    if png.len() <= PNG_TO_JPEG_THRESHOLD_BYTES {
        return Ok(PreparedImage {
            media_type: "image/png",
            bytes: png,
            width,
            height,
        });
    }
    drop(png);

    let rgb = flatten_onto_white(&resized);
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode_image(&rgb)
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok(PreparedImage {
        media_type: "image/jpeg",
        bytes: jpeg,
        width,
        height,
    })
}

fn flatten_onto_white(image: &DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        return image.to_rgb8();
    }
    let rgba = image.to_rgba8();
    let mut rgb = RgbImage::new(rgba.width(), rgba.height());
    for (source, target) in rgba.pixels().zip(rgb.pixels_mut()) {
        let alpha = source[3] as u32;
        for channel in 0..3 {
            target[channel] =
                ((source[channel] as u32 * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
        }
    }
    rgb
}

/// Loads and prepares the selected rows from `images_dir`, applying the
/// per-request limits. Blocking: call through `spawn_blocking`.
pub(crate) fn prepare_attachments_blocking(
    images_dir: &Path,
    rows: &[NoteImageRow],
) -> Vec<ImageAttachment> {
    prepare_attachments_with_limits(images_dir, rows, AttachmentLimits::default())
}

#[derive(Debug, Clone, Copy)]
struct AttachmentLimits {
    max_images: usize,
    max_image_base64: usize,
    max_total_base64: usize,
}

impl Default for AttachmentLimits {
    fn default() -> Self {
        Self {
            max_images: MAX_IMAGES_PER_REQUEST,
            max_image_base64: MAX_IMAGE_BASE64_BYTES,
            max_total_base64: MAX_TOTAL_BASE64_BYTES,
        }
    }
}

fn prepare_attachments_with_limits(
    images_dir: &Path,
    rows: &[NoteImageRow],
    limits: AttachmentLimits,
) -> Vec<ImageAttachment> {
    let mut attachments = Vec::new();
    let mut total_base64 = 0_usize;

    for row in rows {
        if attachments.len() >= limits.max_images {
            warn!(
                "Image attachment limit ({}) reached; image_file={} stays a text marker",
                limits.max_images, row.image_file
            );
            continue;
        }
        let Some(path) = resolve_note_image_path(images_dir, &row.image_file) else {
            warn!("Skipping image attachment with invalid file name");
            continue;
        };
        let source = match read_source_file(&path) {
            Ok(bytes) => bytes,
            Err(reason) => {
                warn!("Skipping image attachment image_file={}: {}", row.image_file, reason);
                continue;
            }
        };
        let prepared = match prepare_image_bytes(&source) {
            Ok(prepared) => prepared,
            Err(reason) => {
                warn!("Skipping image attachment image_file={}: {}", row.image_file, reason);
                continue;
            }
        };
        drop(source);
        let base64_len = base64::encoded_len(prepared.bytes.len(), true).unwrap_or(usize::MAX);
        if base64_len > limits.max_image_base64 {
            warn!(
                "Skipping image attachment image_file={}: {} base64 bytes exceeds per-image limit",
                row.image_file, base64_len
            );
            continue;
        }
        if total_base64.saturating_add(base64_len) > limits.max_total_base64 {
            warn!(
                "Skipping image attachment image_file={}: total attachment size limit reached",
                row.image_file
            );
            continue;
        }
        total_base64 += base64_len;
        attachments.push(ImageAttachment {
            image_file: row.image_file.clone(),
            timestamp_label: row.audio_start_time.and_then(format_recording_time),
            media_type: prepared.media_type,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&prepared.bytes),
        });
    }
    attachments
}

fn read_source_file(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path).map_err(|e| format!("not readable ({})", e.kind()))?;
    if !metadata.is_file() {
        return Err("not a regular file".to_string());
    }
    if metadata.len() > MAX_SOURCE_FILE_BYTES {
        return Err(format!("source file too large ({} bytes)", metadata.len()));
    }
    std::fs::read(path).map_err(|e| format!("read failed ({})", e.kind()))
}

/// Same rule as `crate::notes::images::note_image_path`, but relative to an
/// explicit directory so it runs inside `spawn_blocking` without an AppHandle
/// and without creating the directory.
fn resolve_note_image_path(images_dir: &Path, file_name: &str) -> Option<PathBuf> {
    is_valid_image_file_name(file_name).then(|| images_dir.join(file_name))
}

/// `<app_data_dir>/note_images`.
pub(crate) fn note_images_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(crate::notes::images::NOTE_IMAGES_DIR_NAME)
}

/// Full collection step for the background summary task: provider gating,
/// marker check, DB lookup, selection, and off-runtime preparation.
/// Returns no attachments on any problem or on cancellation.
pub(crate) async fn collect_image_attachments(
    provider: &LLMProvider,
    pool: &SqlitePool,
    meeting_id: &str,
    text: &str,
    app_data_dir: Option<&Path>,
    cancellation_token: &CancellationToken,
) -> Vec<ImageAttachment> {
    if !provider_supports_image_attachments(provider) || extract_image_markers(text).is_empty() {
        return Vec::new();
    }
    let Some(app_data_dir) = app_data_dir else {
        warn!("App data directory unavailable; picture notes stay text markers");
        return Vec::new();
    };

    let rows = tokio::select! {
        biased;
        _ = cancellation_token.cancelled() => return Vec::new(),
        rows = fetch_note_image_rows(pool, meeting_id) => rows,
    };
    let selected = select_attachment_rows(rows, text);
    if selected.is_empty() {
        return Vec::new();
    }

    let images_dir = note_images_dir(app_data_dir);
    let selected_count = selected.len();
    let task = tokio::task::spawn_blocking(move || prepare_attachments_blocking(&images_dir, &selected));
    let attachments = tokio::select! {
        biased;
        _ = cancellation_token.cancelled() => return Vec::new(),
        joined = task => match joined {
            Ok(attachments) => attachments,
            Err(error) => {
                warn!("Image attachment preparation task failed: {}", error);
                Vec::new()
            }
        },
    };
    info!(
        "Prepared {}/{} picture-note attachments for meeting_id={}",
        attachments.len(),
        selected_count,
        meeting_id
    );
    attachments
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb, Rgba};

    fn row(file: &str, at: Option<f64>) -> NoteImageRow {
        NoteImageRow {
            image_file: file.to_string(),
            audio_start_time: at,
        }
    }

    fn png_bytes(image: DynamicImage) -> Vec<u8> {
        let mut out = Vec::new();
        image.write_to(&mut Cursor::new(&mut out), ImageFormat::Png).unwrap();
        out
    }

    fn noisy_rgb(width: u32, height: u32) -> DynamicImage {
        // Deterministic pseudo-random pixels: compress poorly as PNG.
        let mut state = 0x1234_5678_u32;
        DynamicImage::ImageRgb8(ImageBuffer::from_fn(width, height, |_, _| {
            let mut next = || {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (state & 0xff) as u8
            };
            Rgb([next(), next(), next()])
        }))
    }

    #[test]
    fn file_name_validation_rejects_traversal_and_other_types() {
        for ok in ["abc.png", "A-b_9.jpg", "x.jpeg", &format!("{}.png", "a".repeat(64))] {
            assert!(is_valid_image_file_name(ok), "{ok}");
        }
        for bad in [
            "../x.png",
            "a/b.png",
            "a\\b.png",
            ".png",
            "x.gif",
            "x.PNG",
            "x.png ",
            &format!("{}.png", "a".repeat(65)),
            "",
        ] {
            assert!(!is_valid_image_file_name(bad), "{bad}");
        }
    }

    #[test]
    fn marker_extraction_is_ordered_and_deduplicated() {
        let text = "[00:01] hello\n[00:05] [Image note: b.png] whiteboard\n[00:09] [Note] typed\n\
                    [00:10] [Image note: a.jpg]\n[00:11] [Image note: b.png] again\n\
                    [00:12] [Image note: ../evil.png]\n[00:13] [Image note: c.gif]";
        assert_eq!(extract_image_markers(text), vec!["b.png", "a.jpg"]);
        assert!(extract_image_markers("[00:01] nothing here").is_empty());
    }

    #[test]
    fn note_marker_detection() {
        assert!(text_has_note_markers("[00:01] hi\n[00:02] [Note] typed"));
        assert!(text_has_note_markers("[00:02] [Image note: a.png] cap"));
        assert!(text_has_note_markers("[61:02] [Image note: a.png]"));
        assert!(!text_has_note_markers("[00:01] we took a note of that\n[00:02] Note: fine"));
        assert!(!text_has_note_markers(""));
    }

    #[test]
    fn marker_tokens_are_stripped_for_language_detection() {
        assert_eq!(
            strip_note_marker_tokens("[00:01] [Note] hola [Image note: abc.png] mundo"),
            "[00:01]   hola   mundo"
        );
        assert!(matches!(
            strip_note_marker_tokens("no brackets"),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    #[test]
    fn selection_keeps_only_referenced_rows_in_row_order() {
        let rows = vec![
            row("first.png", Some(1.0)),
            row("unreferenced.png", Some(2.0)),
            row("second.jpg", Some(3.0)),
            row("first.png", Some(4.0)),
            row("../bad.png", Some(5.0)),
        ];
        let text = "[00:03] [Image note: second.jpg]\n[00:01] [Image note: first.png] cap\n\
                    [00:05] [Image note: ../bad.png]";
        let selected = select_attachment_rows(rows, text);
        assert_eq!(
            selected.iter().map(|r| r.image_file.as_str()).collect::<Vec<_>>(),
            vec!["first.png", "second.jpg"]
        );
        // Exact marker required: a mention of the bare name is not enough.
        assert!(select_attachment_rows(vec![row("a.png", None)], "see a.png").is_empty());
    }

    #[test]
    fn recording_time_label_matches_frontend_format() {
        assert_eq!(format_recording_time(75.9).as_deref(), Some("[01:15]"));
        assert_eq!(format_recording_time(3725.0).as_deref(), Some("[62:05]"));
        assert_eq!(format_recording_time(-3.0).as_deref(), Some("[00:00]"));
        assert_eq!(format_recording_time(f64::NAN), None);
    }

    #[test]
    fn attachment_label_format() {
        let mut attachment = ImageAttachment {
            image_file: "a.png".into(),
            timestamp_label: Some("[01:15]".into()),
            media_type: "image/png",
            data_base64: String::new(),
        };
        assert_eq!(attachment.label(), "Image note a.png (pasted at [01:15]):");
        attachment.timestamp_label = None;
        assert_eq!(attachment.label(), "Image note a.png:");
    }

    #[test]
    fn large_image_is_downscaled_to_long_edge() {
        let source = png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(
            3136,
            1000,
            Rgb([10, 20, 30]),
        )));
        let prepared = prepare_image_bytes(&source).unwrap();
        assert_eq!(prepared.width, MAX_IMAGE_LONG_EDGE);
        assert_eq!(prepared.height, 500);
        assert_eq!(prepared.media_type, "image/png");
        let decoded = image::load_from_memory(&prepared.bytes).unwrap();
        assert_eq!(decoded.dimensions(), (1568, 500));

        let tall = png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(
            400,
            2000,
            Rgb([0, 0, 0]),
        )));
        let prepared = prepare_image_bytes(&tall).unwrap();
        assert_eq!(prepared.height, MAX_IMAGE_LONG_EDGE);
        assert!(prepared.width.max(prepared.height) <= MAX_IMAGE_LONG_EDGE);
    }

    #[test]
    fn small_image_is_not_upscaled_and_stays_png() {
        let source = png_bytes(DynamicImage::ImageRgba8(ImageBuffer::from_pixel(
            40,
            30,
            Rgba([255, 0, 0, 128]),
        )));
        let prepared = prepare_image_bytes(&source).unwrap();
        assert_eq!((prepared.width, prepared.height), (40, 30));
        assert_eq!(prepared.media_type, "image/png");
        assert_eq!(&prepared.bytes[..8], b"\x89PNG\r\n\x1a\n");
    }

    #[test]
    fn noisy_large_image_switches_to_jpeg() {
        let source = png_bytes(noisy_rgb(1200, 900));
        assert!(source.len() > PNG_TO_JPEG_THRESHOLD_BYTES);
        let prepared = prepare_image_bytes(&source).unwrap();
        assert_eq!(prepared.media_type, "image/jpeg");
        assert_eq!(&prepared.bytes[..3], b"\xff\xd8\xff");
        assert_eq!((prepared.width, prepared.height), (1200, 900));
    }

    #[test]
    fn jpeg_source_is_accepted() {
        let mut jpeg = Vec::new();
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, Rgb([1, 2, 3])))
            .write_to(&mut Cursor::new(&mut jpeg), ImageFormat::Jpeg)
            .unwrap();
        let prepared = prepare_image_bytes(&jpeg).unwrap();
        assert_eq!(prepared.media_type, "image/png");
        assert_eq!((prepared.width, prepared.height), (64, 64));
    }

    #[test]
    fn corrupt_bytes_fail_preparation() {
        assert!(prepare_image_bytes(b"definitely not an image").is_err());
        let mut truncated = png_bytes(noisy_rgb(32, 32));
        truncated.truncate(40);
        assert!(prepare_image_bytes(&truncated).is_err());
    }

    #[test]
    fn alpha_is_flattened_onto_white_for_jpeg() {
        let transparent = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(2, 2, Rgba([0, 0, 0, 0])));
        assert!(flatten_onto_white(&transparent).pixels().all(|p| p.0 == [255, 255, 255]));
        let opaque = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(1, 1, Rgba([9, 8, 7, 255])));
        assert_eq!(flatten_onto_white(&opaque).get_pixel(0, 0).0, [9, 8, 7]);
    }

    #[test]
    fn preparation_skips_missing_and_corrupt_files_and_keeps_order() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("b.png"),
            png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(8, 8, Rgb([0, 0, 0])))),
        )
        .unwrap();
        std::fs::write(dir.path().join("corrupt.png"), b"nope").unwrap();
        std::fs::write(
            dir.path().join("a.png"),
            png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(4, 4, Rgb([1, 1, 1])))),
        )
        .unwrap();

        let rows = vec![
            row("b.png", Some(65.0)),
            row("missing.png", Some(70.0)),
            row("corrupt.png", Some(80.0)),
            row("a.png", None),
        ];
        let attachments = prepare_attachments_blocking(dir.path(), &rows);
        assert_eq!(
            attachments.iter().map(|a| a.image_file.as_str()).collect::<Vec<_>>(),
            vec!["b.png", "a.png"]
        );
        assert_eq!(attachments[0].timestamp_label.as_deref(), Some("[01:05]"));
        assert_eq!(attachments[1].timestamp_label, None);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&attachments[0].data_base64)
            .unwrap();
        assert!(image::load_from_memory(&decoded).is_ok());
    }

    #[test]
    fn preparation_enforces_image_count_limit() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(2, 2, Rgb([5, 5, 5]))));
        let rows: Vec<NoteImageRow> = (0..MAX_IMAGES_PER_REQUEST + 3)
            .map(|i| {
                let name = format!("img{i}.png");
                std::fs::write(dir.path().join(&name), &bytes).unwrap();
                row(&name, Some(i as f64))
            })
            .collect();
        let attachments = prepare_attachments_blocking(dir.path(), &rows);
        assert_eq!(attachments.len(), MAX_IMAGES_PER_REQUEST);
        assert_eq!(attachments.last().unwrap().image_file, format!("img{}.png", MAX_IMAGES_PER_REQUEST - 1));
    }

    #[test]
    fn preparation_enforces_per_image_and_total_size_limits() {
        let dir = tempfile::tempdir().unwrap();
        let small = png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(4, 4, Rgb([5, 5, 5]))));
        let big = png_bytes(noisy_rgb(64, 64));
        std::fs::write(dir.path().join("big.png"), &big).unwrap();
        let rows: Vec<NoteImageRow> = std::iter::once(row("big.png", None))
            .chain((0..6).map(|i| {
                let name = format!("s{i}.png");
                std::fs::write(dir.path().join(&name), &small).unwrap();
                row(&name, None)
            }))
            .collect();
        let one_small = prepare_attachments_blocking(dir.path(), &rows[1..2])[0].data_base64.len();
        let limits = AttachmentLimits {
            max_images: 50,
            max_image_base64: one_small * 2, // the noisy 64x64 image is far larger
            max_total_base64: one_small * 3, // room for exactly three small images
        };
        let attachments = prepare_attachments_with_limits(dir.path(), &rows, limits);
        assert_eq!(
            attachments.iter().map(|a| a.image_file.as_str()).collect::<Vec<_>>(),
            vec!["s0.png", "s1.png", "s2.png"]
        );
        assert!(attachments.iter().map(|a| a.data_base64.len()).sum::<usize>() <= limits.max_total_base64);
    }

    #[test]
    fn default_limits_respect_documented_api_limits() {
        // Claude API: ≤100 images per request (200k-context models), ≤10 MB base64
        // per image, 128 MB per request; >20 images requires ≤3000 px per side.
        assert!(MAX_IMAGES_PER_REQUEST <= 100);
        assert!(MAX_IMAGE_BASE64_BYTES < 10 * 1024 * 1024);
        assert!(MAX_TOTAL_BASE64_BYTES < 128 * 1024 * 1024);
        assert!(MAX_IMAGE_LONG_EDGE <= 3000);
    }

    #[test]
    fn only_claude_gets_image_attachments() {
        assert!(provider_supports_image_attachments(&LLMProvider::Claude));
        for provider in [
            LLMProvider::OpenAI,
            LLMProvider::Groq,
            LLMProvider::Ollama,
            LLMProvider::OpenRouter,
            LLMProvider::BuiltInAI,
            LLMProvider::CustomOpenAI,
        ] {
            assert!(!provider_supports_image_attachments(&provider));
        }
    }

    async fn memory_pool(with_note_columns: bool) -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        let extra = if with_note_columns {
            ", kind TEXT NOT NULL DEFAULT 'transcript', image_file TEXT"
        } else {
            ""
        };
        sqlx::query(&format!(
            "CREATE TABLE transcripts (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, \
             transcript TEXT NOT NULL, timestamp TEXT NOT NULL, audio_start_time REAL{extra})"
        ))
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn db_rows_are_filtered_by_meeting_and_kind_and_ordered() {
        let pool = memory_pool(true).await;
        for (id, meeting, kind, file, at) in [
            ("1", "m1", "image", Some("late.png"), 90.0),
            ("2", "m1", "image", Some("early.png"), 10.0),
            ("3", "m1", "note", None, 20.0),
            ("4", "m2", "image", Some("other.png"), 5.0),
            ("5", "m1", "image", None, 30.0),
        ] {
            sqlx::query(
                "INSERT INTO transcripts (id, meeting_id, transcript, timestamp, audio_start_time, kind, image_file) \
                 VALUES (?, ?, '', '', ?, ?, ?)",
            )
            .bind(id)
            .bind(meeting)
            .bind(at)
            .bind(kind)
            .bind(file)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert_eq!(
            fetch_note_image_rows(&pool, "m1").await,
            vec![row("early.png", Some(10.0)), row("late.png", Some(90.0))]
        );
    }

    #[tokio::test]
    async fn db_without_note_columns_yields_no_rows() {
        let pool = memory_pool(false).await;
        assert!(fetch_note_image_rows(&pool, "m1").await.is_empty());
    }

    #[tokio::test]
    async fn collection_is_gated_by_provider_markers_and_cancellation() {
        let pool = memory_pool(true).await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(note_images_dir(dir.path())).unwrap();
        std::fs::write(
            note_images_dir(dir.path()).join("a.png"),
            png_bytes(DynamicImage::ImageRgb8(ImageBuffer::from_pixel(3, 3, Rgb([0, 0, 0])))),
        )
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, transcript, timestamp, audio_start_time, kind, image_file) \
             VALUES ('1', 'm', '', '', 1.0, 'image', 'a.png')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let text = "[00:01] [Image note: a.png] cap";
        let token = CancellationToken::new();

        let got = collect_image_attachments(&LLMProvider::Claude, &pool, "m", text, Some(dir.path()), &token).await;
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].media_type, "image/png");

        assert!(collect_image_attachments(&LLMProvider::OpenAI, &pool, "m", text, Some(dir.path()), &token)
            .await
            .is_empty());
        assert!(collect_image_attachments(&LLMProvider::Claude, &pool, "m", "[00:01] no markers", Some(dir.path()), &token)
            .await
            .is_empty());

        token.cancel();
        assert!(collect_image_attachments(&LLMProvider::Claude, &pool, "m", text, Some(dir.path()), &token)
            .await
            .is_empty());
    }
}
