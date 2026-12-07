//! Live notes: user-typed notes and clipboard picture notes that share the transcript list,
//! clock and storage path with engine segments (contract: LIVE_NOTES_PLAN.md).
//!
//! - `commands`: the `note_*` Tauri commands
//! - `clipboard`: native clipboard read (GTK on Linux)
//! - `images`: `<app_data_dir>/note_images/` storage helpers (also used by the summary code)

pub mod clipboard;
pub mod commands;
pub mod images;

use serde::{Deserialize, Serialize};

/// Speech recognised by the engine (default for every row created before live notes)
pub const NOTE_KIND_TRANSCRIPT: &str = "transcript";
/// Text typed by the user
pub const NOTE_KIND_NOTE: &str = "note";
/// Picture pasted from the clipboard (image file + optional caption text)
pub const NOTE_KIND_IMAGE: &str = "image";

/// Map a stored/received kind to one of the three known kinds; missing or unknown values
/// become `transcript` (the pre-live-notes meaning of every row).
pub fn normalize_kind(kind: Option<&str>) -> &'static str {
    match kind.map(str::trim) {
        Some(k) if k == NOTE_KIND_NOTE => NOTE_KIND_NOTE,
        Some(k) if k == NOTE_KIND_IMAGE => NOTE_KIND_IMAGE,
        _ => NOTE_KIND_TRANSCRIPT,
    }
}

/// `skip_serializing_if` helper: the `edited` flag is serialised only when true.
pub fn is_false(value: &bool) -> bool {
    !*value
}

/// Returned by the note-creating commands: a superset of the `transcript-update` payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveNote {
    /// `note-<uuid>`
    pub id: String,
    /// Note text; caption for images (may be empty)
    pub text: String,
    /// Wall-clock `HH:MM:SS`, same format as `transcript-update.timestamp`
    pub timestamp: String,
    /// Always `"note"`
    pub source: String,
    /// Unique within the recording, allocated from the engine's sequence counter
    pub sequence_id: u64,
    /// Legacy field, = `audio_start_time`
    pub chunk_start_time: f64,
    pub is_partial: bool,
    pub confidence: f32,
    /// Recording-relative seconds, same clock as engine segments
    pub audio_start_time: f64,
    pub audio_end_time: f64,
    pub duration: f64,
    /// `note` | `image`
    pub kind: String,
    /// Bare file name in `note_images/` for image notes, `null` otherwise
    pub image_file: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_kind_maps_unknown_to_transcript() {
        assert_eq!(normalize_kind(None), NOTE_KIND_TRANSCRIPT);
        assert_eq!(normalize_kind(Some("transcript")), NOTE_KIND_TRANSCRIPT);
        assert_eq!(normalize_kind(Some("note")), NOTE_KIND_NOTE);
        assert_eq!(normalize_kind(Some("image")), NOTE_KIND_IMAGE);
        assert_eq!(normalize_kind(Some("IMAGE")), NOTE_KIND_TRANSCRIPT);
        assert_eq!(normalize_kind(Some("video")), NOTE_KIND_TRANSCRIPT);
        assert_eq!(normalize_kind(Some("")), NOTE_KIND_TRANSCRIPT);
    }

    #[test]
    fn live_note_json_shape() {
        let note = LiveNote {
            id: "note-x".into(),
            text: "".into(),
            timestamp: "12:00:00".into(),
            source: "note".into(),
            sequence_id: 7,
            chunk_start_time: 1.5,
            is_partial: false,
            confidence: 1.0,
            audio_start_time: 1.5,
            audio_end_time: 1.5,
            duration: 0.0,
            kind: "note".into(),
            image_file: None,
        };
        let v = serde_json::to_value(&note).unwrap();
        for key in [
            "id", "text", "timestamp", "source", "sequence_id", "chunk_start_time", "is_partial",
            "confidence", "audio_start_time", "audio_end_time", "duration", "kind", "image_file",
        ] {
            assert!(v.get(key).is_some(), "missing {key}");
        }
        assert!(v["image_file"].is_null());
        assert_eq!(v.as_object().unwrap().len(), 13);
    }
}
