//! `note_*` Tauri commands (contract: LIVE_NOTES_PLAN.md, "Notes").
//!
//! Error strings are part of the contract: `not_recording`, `clipboard_empty`,
//! `clipboard_unavailable: <detail>`.
//!
//! ## Recording clock
//! Engine segments carry `audio_start_time = VAD start / 1000`, where the VAD counts the
//! samples of the *mixed* timeline it has been fed since the pipeline started
//! (`pipeline.rs::emit_mixed_window` → `vad.rs`, session-absolute). That timeline is fed with
//! capture timestamps derived from the recording clock minus pauses (Linux:
//! `stream.rs::linux_sample_timestamp` = stream-ready epoch + frames/48k − total pause;
//! audio is dropped while paused), and the saved recording is produced from the same mixed
//! windows, so engine times match playback position in meeting details.
//!
//! The closest clock available outside the pipeline is
//! `RecordingState::get_active_recording_duration()`: wall time since recording start minus
//! all pauses (frozen while paused, exactly like the audio timeline, which receives nothing
//! while paused). `get_recording_duration()` would drift by the total pause length. The
//! residual offset: the mixed timeline starts at the first captured sample rather than at
//! `recording_start` (stream startup, typically a few hundred ms), and audio reaches the
//! mixer with capture latency (≈150–330 ms on PipeWire). A note therefore lands up to about
//! half a second *later* than the speech heard at the moment of the click — harmless for
//! ordering and playback seeking.
//!
//! ## sequence_id
//! Allocated from the engine's own process-wide counter
//! (`transcription::worker::next_sequence_id`), which is never reset: unique within (and
//! across) recordings, small (far below 2^53), and it never collides with engine ids. The
//! engine's next id simply skips the note's id; the frontend buffer tolerates gaps (it
//! processes out-of-order ids immediately / after 100 ms).

use log::{info, warn};
use tauri::{AppHandle, Runtime};

use super::clipboard::{self, ClipboardContent};
use super::images;
use super::{LiveNote, NOTE_KIND_IMAGE, NOTE_KIND_NOTE};
use crate::audio::recording_commands::with_recording_manager;
use crate::audio::recording_saver::TranscriptSegment;
use crate::audio::transcription::worker::{current_timestamp_string, next_sequence_id};

pub const ERR_NOT_RECORDING: &str = "not_recording";
pub const ERR_CLIPBOARD_EMPTY: &str = "clipboard_empty";

/// Current position on the recording clock (see module docs), or `not_recording`.
fn current_recording_time() -> Result<f64, String> {
    with_recording_manager(true, |manager| manager.get_active_recording_duration())
        .flatten()
        .map(|t| t.max(0.0))
        .ok_or_else(|| ERR_NOT_RECORDING.to_string())
}

/// Build a note at `at` seconds on the recording clock.
pub(crate) fn build_live_note(
    kind: &str,
    text: String,
    image_file: Option<String>,
    at: f64,
    sequence_id: u64,
    timestamp: String,
) -> LiveNote {
    LiveNote {
        id: format!("note-{}", uuid::Uuid::new_v4()),
        text,
        timestamp,
        source: "note".to_string(),
        sequence_id,
        chunk_start_time: at,
        is_partial: false,
        confidence: 1.0,
        audio_start_time: at,
        audio_end_time: at,
        duration: 0.0,
        kind: kind.to_string(),
        image_file,
    }
}

/// The recording saver's segment for a note (→ transcripts.json, get_transcript_history).
pub(crate) fn saver_segment(note: &LiveNote) -> TranscriptSegment {
    TranscriptSegment {
        id: note.id.clone(),
        text: note.text.clone(),
        audio_start_time: note.audio_start_time,
        audio_end_time: note.audio_end_time,
        duration: note.duration,
        // Same as engine segments: the forwarding code stores the wall-clock timestamp here
        display_time: note.timestamp.clone(),
        confidence: note.confidence,
        sequence_id: note.sequence_id,
        kind: note.kind.clone(),
        image_file: note.image_file.clone(),
        edited: false,
    }
}

fn new_note(kind: &str, text: String, image_file: Option<String>, at: f64) -> LiveNote {
    build_live_note(kind, text, image_file, at, next_sequence_id(), current_timestamp_string())
}

/// Register the note in the live recording's saver; `not_recording` if the recording ended.
fn register_note(note: &LiveNote) -> Result<(), String> {
    let segment = saver_segment(note);
    with_recording_manager(true, move |manager| manager.add_note_segment(segment))
        .ok_or_else(|| ERR_NOT_RECORDING.to_string())
}

/// Create a text note at the current recording time (`text` may be empty).
#[tauri::command]
pub async fn note_add_text(text: String) -> Result<LiveNote, String> {
    let at = current_recording_time()?;
    let note = new_note(NOTE_KIND_NOTE, text, None, at);
    register_note(&note)?;
    info!("Added text note (seq {}) at {:.1}s", note.sequence_id, at);
    Ok(note)
}

/// Clipboard image → image note (PNG saved in note_images); else non-blank clipboard text →
/// text note; else `clipboard_empty`.
#[tauri::command]
pub async fn note_add_from_clipboard<R: Runtime>(app: AppHandle<R>) -> Result<LiveNote, String> {
    // The note belongs at the moment of the click, not after the clipboard round-trip.
    let at = current_recording_time()?;

    match clipboard::read_clipboard(&app).await? {
        ClipboardContent::Empty => Err(ERR_CLIPBOARD_EMPTY.to_string()),
        ClipboardContent::Text(text) => {
            let note = new_note(NOTE_KIND_NOTE, text.trim().to_string(), None, at);
            register_note(&note)?;
            info!("Added text note from clipboard (seq {}) at {:.1}s", note.sequence_id, at);
            Ok(note)
        }
        ClipboardContent::Image { png, width, height } => {
            let dir = images::note_images_dir(&app).map_err(clipboard::unavailable)?;
            let file_name = images::new_image_file_name();
            let write_dir = dir.clone();
            let write_name = file_name.clone();
            tokio::task::spawn_blocking(move || images::write_image_file_atomic(&write_dir, &write_name, &png))
                .await
                .map_err(clipboard::unavailable)?
                .map_err(|e| clipboard::unavailable(format!("cannot save image: {}", e)))?;

            let note = new_note(NOTE_KIND_IMAGE, String::new(), Some(file_name.clone()), at);
            if let Err(e) = register_note(&note) {
                // Recording stopped while we were reading the clipboard: drop the file again
                images::remove_image_files(&dir, &[file_name]);
                return Err(e);
            }
            info!(
                "Added image note (seq {}, {}x{}) at {:.1}s",
                note.sequence_id, width, height, at
            );
            Ok(note)
        }
    }
}

/// Best-effort mirror of a user edit into the recording saver. Ok when not recording or the
/// id is unknown.
#[tauri::command]
pub async fn note_update_text(sequence_id: u64, text: String) -> Result<(), String> {
    let _ = with_recording_manager(false, |manager| manager.update_segment_text(sequence_id, text));
    Ok(())
}

/// Best-effort removal of a segment (any kind) from the recording saver, tombstoning its id;
/// removes the note's image file (the given `image_file` if valid, and the one the saver
/// knew for that segment). Ok when not recording or the id is unknown.
#[tauri::command]
pub async fn note_delete<R: Runtime>(
    app: AppHandle<R>,
    sequence_id: u64,
    image_file: Option<String>,
) -> Result<(), String> {
    let removed = with_recording_manager(false, |manager| manager.delete_segment(sequence_id)).flatten();

    let mut files: Vec<String> = Vec::new();
    if let Some(name) = image_file {
        if images::is_valid_image_file_name(&name) {
            files.push(name);
        } else {
            warn!("note_delete: ignoring invalid image file name");
        }
    }
    if let Some(name) = removed.and_then(|segment| segment.image_file) {
        if images::is_valid_image_file_name(&name) && !files.contains(&name) {
            files.push(name);
        }
    }
    if !files.is_empty() {
        match images::note_images_dir(&app) {
            Ok(dir) => {
                tokio::task::spawn_blocking(move || images::remove_image_files(&dir, &files))
                    .await
                    .ok();
            }
            Err(e) => warn!("note_delete: {}", e),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_note_matches_contract() {
        let note = build_live_note(NOTE_KIND_IMAGE, String::new(), Some("a.png".into()), 75.2, 42, "10:11:12".into());
        assert!(note.id.starts_with("note-"));
        assert_eq!(note.source, "note");
        assert_eq!(note.chunk_start_time, 75.2);
        assert_eq!(note.audio_start_time, 75.2);
        assert_eq!(note.audio_end_time, 75.2);
        assert_eq!(note.duration, 0.0);
        assert!(!note.is_partial);
        assert_eq!(note.confidence, 1.0);
        assert_eq!(note.kind, "image");

        let seg = saver_segment(&note);
        assert_eq!(seg.sequence_id, 42);
        assert_eq!(seg.kind, "image");
        assert_eq!(seg.image_file.as_deref(), Some("a.png"));
        assert_eq!(seg.display_time, "10:11:12");
        assert_eq!(seg.id, note.id);
    }

    #[test]
    fn note_ids_come_from_engine_counter() {
        let a = new_note(NOTE_KIND_NOTE, "x".into(), None, 1.0);
        let b = next_sequence_id();
        let c = new_note(NOTE_KIND_NOTE, "y".into(), None, 1.0);
        assert!(a.sequence_id < b && b < c.sequence_id);
        assert_eq!(a.timestamp.len(), 8); // HH:MM:SS like transcript-update
    }

    #[tokio::test]
    async fn add_requires_recording_and_update_delete_are_best_effort() {
        // No recording manager exists in unit tests
        assert_eq!(note_add_text("hi".into()).await.unwrap_err(), ERR_NOT_RECORDING);
        assert!(note_update_text(1, "x".into()).await.is_ok());
    }
}
