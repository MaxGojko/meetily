use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::Mutex as AsyncMutex;
use anyhow::Result;
use log::{info, warn, error};
use tauri::{AppHandle, Runtime, Emitter};
use tokio::sync::mpsc;
use serde::{Serialize, Deserialize};
use std::path::PathBuf;

use super::recording_state::AudioChunk;
use super::audio_processing::create_meeting_folder;
use super::incremental_saver::IncrementalAudioSaver;

/// Structured transcript segment for JSON export
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptSegment {
    pub id: String,
    pub text: String,
    pub audio_start_time: f64, // Seconds from recording start
    pub audio_end_time: f64,   // Seconds from recording start
    pub duration: f64,          // Segment duration in seconds
    pub display_time: String,   // Formatted time for display like "[02:15]"
    pub confidence: f32,
    pub sequence_id: u64,
    /// Live notes: 'transcript' | 'note' | 'image'. Defaulted so transcripts.json files
    /// written before this field existed still parse.
    #[serde(default = "default_segment_kind")]
    pub kind: String,
    /// Bare file name inside `<app_data_dir>/note_images/` (image notes only)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_file: Option<String>,
    /// The user edited the text (`note_update_text`): readers show it verbatim. Serialised
    /// only when true; missing in older files ⇒ false.
    #[serde(default, skip_serializing_if = "crate::notes::is_false")]
    pub edited: bool,
}

fn default_segment_kind() -> String {
    crate::notes::NOTE_KIND_TRANSCRIPT.to_string()
}

/// User edits/deletions of live segments, so a later engine upsert with the same
/// `sequence_id` can neither overwrite an edited text nor resurrect a deleted segment.
/// Kept in memory only (not serialised into transcripts.json): the file stores the
/// resulting segments, which is all its readers need.
#[derive(Debug, Default)]
struct SegmentMarks {
    /// sequence_id -> text set by the user (also applied if the engine segment arrives later)
    edited: HashMap<u64, String>,
    /// sequence_ids deleted by the user
    deleted: HashSet<u64>,
}

/// Meeting metadata structure
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingMetadata {
    pub version: String,
    pub meeting_id: Option<String>,
    pub meeting_name: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
    pub duration_seconds: Option<f64>,
    pub devices: DeviceInfo,
    pub audio_file: String,
    pub transcript_file: String,
    pub sample_rate: u32,
    pub status: String,  // "recording", "completed", "error"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceInfo {
    pub microphone: Option<String>,
    pub system_audio: Option<String>,
}

/// New recording saver using incremental saving strategy
pub struct RecordingSaver {
    incremental_saver: Option<Arc<AsyncMutex<IncrementalAudioSaver>>>,
    meeting_folder: Option<PathBuf>,
    meeting_name: Option<String>,
    metadata: Option<MeetingMetadata>,
    transcript_segments: Arc<Mutex<Vec<TranscriptSegment>>>,
    /// Lock order: always `transcript_segments` first, then `segment_marks`.
    segment_marks: Arc<Mutex<SegmentMarks>>,
    is_saving: Arc<Mutex<bool>>,
}

impl RecordingSaver {
    pub fn new() -> Self {
        Self {
            incremental_saver: None,
            meeting_folder: None,
            meeting_name: None,
            metadata: None,
            transcript_segments: Arc::new(Mutex::new(Vec::new())),
            segment_marks: Arc::new(Mutex::new(SegmentMarks::default())),
            is_saving: Arc::new(Mutex::new(false)),
        }
    }

    /// Set the meeting name for this recording session
    pub fn set_meeting_name(&mut self, name: Option<String>) {
        self.meeting_name = name;
    }

    /// Set device information in metadata
    pub fn set_device_info(&mut self, mic_name: Option<String>, sys_name: Option<String>) {
        if let Some(ref mut metadata) = self.metadata {
            metadata.devices.microphone = mic_name;
            metadata.devices.system_audio = sys_name;

            // Write updated metadata to disk if folder exists
            if let Some(folder) = &self.meeting_folder {
                let metadata_clone = metadata.clone();
                if let Err(_) = self.write_metadata(folder, &metadata_clone) {
                    warn!("Failed to update metadata with device info");
                }
            }
        }
    }

    /// Add or update a structured transcript segment (upserts based on sequence_id)
    /// Also saves incrementally to disk.
    ///
    /// Segments deleted by the user are ignored, and a user-edited text always wins over the
    /// engine's text for the same `sequence_id`.
    pub fn add_transcript_segment(&self, segment: TranscriptSegment) {
        if self.upsert_segment(segment) {
            self.persist_transcripts();
        }
    }

    /// Upsert into the in-memory list; returns true if the list changed.
    fn upsert_segment(&self, mut segment: TranscriptSegment) -> bool {
        let Ok(mut segments) = self.transcript_segments.lock() else {
            error!("Failed to lock transcript segments for adding segment {}", segment.id);
            return false;
        };
        if let Ok(marks) = self.segment_marks.lock() {
            if marks.deleted.contains(&segment.sequence_id) {
                info!("Ignoring transcript segment seq {} (deleted by the user)", segment.sequence_id);
                return false;
            }
            if let Some(text) = marks.edited.get(&segment.sequence_id) {
                segment.text = text.clone();
                segment.edited = true;
            }
        }

        // Check if segment with same sequence_id exists (update it)
        let seq = segment.sequence_id;
        if let Some(existing) = segments.iter_mut().find(|s| s.sequence_id == seq) {
            let moved = existing.audio_start_time != segment.audio_start_time;
            *existing = segment;
            if moved {
                sort_segments(&mut segments);
            }
            info!("Updated transcript segment (seq: {}) - total segments: {}",
                  seq, segments.len());
        } else {
            insert_sorted(&mut segments, segment);
            info!("Added new transcript segment (seq: {}) - total segments: {}",
                  seq, segments.len());
        }
        true
    }

    /// Register a user note (kind `note` / `image`) in the segment list and persist it.
    pub fn add_note_segment(&self, segment: TranscriptSegment) {
        // Same path as engine segments: the note's sequence_id is unique, so this inserts.
        self.add_transcript_segment(segment);
    }

    /// Set a segment's text on behalf of the user and remember the edit, so a later engine
    /// upsert with the same `sequence_id` keeps this text. Returns true if a segment with that
    /// id was present (the edit is remembered either way, in case the engine segment arrives
    /// after the edit).
    pub fn update_segment_text(&self, sequence_id: u64, text: String) -> bool {
        let found = {
            let Ok(mut segments) = self.transcript_segments.lock() else {
                error!("Failed to lock transcript segments for update");
                return false;
            };
            let Ok(mut marks) = self.segment_marks.lock() else {
                error!("Failed to lock segment marks for update");
                return false;
            };
            if marks.deleted.contains(&sequence_id) {
                return false;
            }
            marks.edited.insert(sequence_id, text.clone());
            match segments.iter_mut().find(|s| s.sequence_id == sequence_id) {
                Some(existing) => {
                    existing.text = text;
                    existing.edited = true;
                    true
                }
                None => false,
            }
        };
        if found {
            self.persist_transcripts();
        }
        found
    }

    /// Remove a segment on behalf of the user and tombstone its id, so a later engine upsert
    /// cannot resurrect it. Returns the removed segment, if it was present.
    pub fn delete_segment(&self, sequence_id: u64) -> Option<TranscriptSegment> {
        let removed = {
            let Ok(mut segments) = self.transcript_segments.lock() else {
                error!("Failed to lock transcript segments for delete");
                return None;
            };
            if let Ok(mut marks) = self.segment_marks.lock() {
                marks.deleted.insert(sequence_id);
                marks.edited.remove(&sequence_id);
            }
            segments
                .iter()
                .position(|s| s.sequence_id == sequence_id)
                .map(|index| segments.remove(index))
        };
        if removed.is_some() {
            self.persist_transcripts();
        }
        removed
    }

    /// Write transcripts.json if a meeting folder exists (incremental save)
    fn persist_transcripts(&self) {
        if let Some(folder) = &self.meeting_folder {
            if let Err(_) = self.write_transcripts_json(folder) {
                warn!("Failed to write incremental transcript update");
            }
        }
    }

    /// Clear the segment list and the edit/delete bookkeeping (end of a recording)
    fn clear_segments(&self) {
        if let Ok(mut segments) = self.transcript_segments.lock() {
            segments.clear();
            if let Ok(mut marks) = self.segment_marks.lock() {
                *marks = SegmentMarks::default();
            }
        }
    }

    /// Legacy method for backward compatibility - converts text to basic segment
    pub fn add_transcript_chunk(&self, text: String) {
        let segment = TranscriptSegment {
            id: format!("seg_{}", chrono::Utc::now().timestamp_millis()),
            text,
            audio_start_time: 0.0,
            audio_end_time: 0.0,
            duration: 0.0,
            display_time: "[00:00]".to_string(),
            confidence: 1.0,
            sequence_id: 0,
            kind: default_segment_kind(),
            image_file: None,
            edited: false,
        };
        self.add_transcript_segment(segment);
    }

    /// Start accumulation with optional incremental saving
    ///
    /// # Arguments
    /// * `auto_save` - If true, creates checkpoints and enables saving. If false, audio chunks are discarded.
    pub fn start_accumulation(
        &mut self,
        auto_save: bool,
        mut receiver: mpsc::UnboundedReceiver<AudioChunk>,
    ) {
        if auto_save {
            info!("Initializing incremental audio saver for recording (auto-save ENABLED)");
        } else {
            info!("Starting recording without audio saving (auto-save DISABLED - transcripts only)");
        }

        // Initialize meeting folder and incremental saver ONLY if auto_save is enabled
        if auto_save {
            if let Some(name) = self.meeting_name.clone() {
                match self.initialize_meeting_folder(&name, true) {
                    Ok(()) => info!("Successfully initialized meeting folder with checkpoints"),
                    Err(_) => {
                        error!("Failed to initialize recording storage");
                        // Continue anyway - will use fallback flat structure
                    }
                }
            }
        } else {
            // When auto_save is false, still create meeting folder for transcripts/metadata
            // but skip .checkpoints directory
            if let Some(name) = self.meeting_name.clone() {
                match self.initialize_meeting_folder(&name, false) {
                    Ok(()) => info!("Successfully initialized meeting folder (transcripts only)"),
                    Err(_) => {
                        error!("Failed to initialize recording storage");
                    }
                }
            }
        }

        // Start accumulation task
        let is_saving_clone = self.is_saving.clone();
        let incremental_saver_arc = self.incremental_saver.clone();
        let save_audio = auto_save;

        tokio::spawn(async move {
            info!("Recording saver accumulation task started (save_audio: {})", save_audio);

            while let Some(chunk) = receiver.recv().await {
                // Check if we should continue
                let should_continue = if let Ok(is_saving) = is_saving_clone.lock() {
                    *is_saving
                } else {
                    false
                };

                if !should_continue {
                    break;
                }

                // Only process audio chunks if auto_save is enabled
                if save_audio {
                    // Add chunk to incremental saver
                    if let Some(saver_arc) = &incremental_saver_arc {
                        let mut saver_guard = saver_arc.lock().await;
                        if saver_guard.add_chunk(chunk).is_err() {
                            error!("Failed to add chunk to incremental saver");
                        }
                    } else {
                        error!("Incremental saver not available while accumulating");
                    }
                } else {
                    // auto_save is false: discard audio chunk (no-op)
                    // Transcription already happened in the pipeline before this point
                }
            }

            info!("Recording saver accumulation task ended");
        });

        // Set saving flag
        if let Ok(mut is_saving) = self.is_saving.lock() {
            *is_saving = true;
        }
    }

    /// Initialize meeting folder structure and metadata
    ///
    /// # Arguments
    /// * `meeting_name` - Name of the meeting
    /// * `create_checkpoints` - Whether to create .checkpoints/ directory and IncrementalAudioSaver
    fn initialize_meeting_folder(&mut self, meeting_name: &str, create_checkpoints: bool) -> Result<()> {
        // Load preferences to get base recordings folder
        let base_folder = super::recording_preferences::get_default_recordings_folder();

        // Create meeting folder structure (with or without .checkpoints/ subdirectory)
        let meeting_folder = create_meeting_folder(&base_folder, meeting_name, create_checkpoints)?;

        // Only initialize incremental saver if checkpoints are needed (auto_save is true)
        if create_checkpoints {
            let incremental_saver = IncrementalAudioSaver::new(meeting_folder.clone(), 48000)?;
            self.incremental_saver = Some(Arc::new(AsyncMutex::new(incremental_saver)));
            info!("Incremental audio saver initialized");
        } else {
            info!("⚠️  Skipped incremental audio saver (auto-save disabled)");
        }

        // Create initial metadata
        let metadata = MeetingMetadata {
            version: "1.0".to_string(),
            meeting_id: None,  // Will be set by backend
            meeting_name: Some(meeting_name.to_string()),
            created_at: chrono::Utc::now().to_rfc3339(),
            completed_at: None,
            duration_seconds: None,
            devices: DeviceInfo {
                microphone: None,  // Could be enhanced to store actual device names
                system_audio: None,
            },
            audio_file: if create_checkpoints { "audio.mp4".to_string() } else { "".to_string() },
            transcript_file: "transcripts.json".to_string(),
            sample_rate: 48000,
            status: "recording".to_string(),
        };

        // Write initial metadata.json
        self.write_metadata(&meeting_folder, &metadata)?;

        self.meeting_folder = Some(meeting_folder);
        self.metadata = Some(metadata);

        Ok(())
    }

    /// Write metadata.json to disk (atomic write with temp file)
    fn write_metadata(&self, folder: &PathBuf, metadata: &MeetingMetadata) -> Result<()> {
        let metadata_path = folder.join("metadata.json");
        let temp_path = folder.join(".metadata.json.tmp");

        let json_string = serde_json::to_string_pretty(metadata)?;
        std::fs::write(&temp_path, json_string)?;
        std::fs::rename(&temp_path, &metadata_path)?;  // Atomic

        Ok(())
    }

    /// Write transcripts.json to disk (atomic write with temp file and validation)
    fn write_transcripts_json(&self, folder: &PathBuf) -> Result<()> {
        // Clone segments to avoid holding lock during I/O
        let segments_clone = if let Ok(segments) = self.transcript_segments.lock() {
            segments.clone()
        } else {
            error!("Failed to lock transcript segments for writing");
            return Err(anyhow::anyhow!("Failed to lock transcript segments"));
        };

        info!("Writing {} transcript segments to JSON", segments_clone.len());

        let transcript_path = folder.join("transcripts.json");
        let temp_path = folder.join(".transcripts.json.tmp");

        // Create JSON structure
        let json = serde_json::json!({
            "version": "1.0",
            "segments": segments_clone,
            "last_updated": chrono::Utc::now().to_rfc3339(),
            "total_segments": segments_clone.len()
        });

        // Serialize to pretty JSON string
        let json_string = serde_json::to_string_pretty(&json)
            .map_err(|e| {
                error!("Failed to serialize transcripts to JSON: {}", e);
                anyhow::anyhow!("JSON serialization failed: {}", e)
            })?;

        // Write to temp file with error handling
        std::fs::write(&temp_path, &json_string)
            .map_err(|e| {
                error!("Failed to write transcript temp file");
                anyhow::anyhow!("Failed to write temp file: {}", e)
            })?;

        // Verify temp file was written correctly
        if !temp_path.exists() {
            error!("Temp transcript file does not exist after write");
            return Err(anyhow::anyhow!("Temp file verification failed"));
        }

        // Atomic rename
        std::fs::rename(&temp_path, &transcript_path)
            .map_err(|e| {
                error!("Failed to replace transcript file");
                anyhow::anyhow!("Failed to rename transcript file: {}", e)
            })?;

        info!("✅ Successfully wrote transcripts.json with {} segments", segments_clone.len());
        Ok(())
    }

    // in frontend/src-tauri/src/audio/recording_saver.rs
    pub fn get_stats(&self) -> (usize, u32) {
        if let Some(ref saver) = self.incremental_saver {
            if let Ok(guard) = saver.try_lock() {
                (guard.get_checkpoint_count() as usize, 48000)
            } else {
                (0, 48000)
            }
        } else {
            (0, 48000)
        }
    }

    /// Stop and save using incremental saving approach
    ///
    /// # Arguments
    /// * `app` - Tauri app handle for emitting events
    /// * `recording_duration` - Actual recording duration in seconds (from RecordingState)
    pub async fn stop_and_save<R: Runtime>(
        &mut self,
        app: &AppHandle<R>,
        recording_duration: Option<f64>
    ) -> Result<Option<String>, String> {
        info!("Stopping recording saver");

        // Stop accumulation
        if let Ok(mut is_saving) = self.is_saving.lock() {
            *is_saving = false;
        }

        // Give time for final chunks
        tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;

        // Check if incremental saver exists (indicates auto_save was enabled)
        let should_save_audio = self.incremental_saver.is_some();

        if !should_save_audio {
            info!("⚠️  No audio saver initialized (auto-save was disabled) - skipping audio finalization");
            info!("✅ Transcripts and metadata already saved incrementally");
            return Ok(None);
        }

        // Finalize incremental saver (merge checkpoints into final audio.mp4)
        let final_audio_path = if let Some(saver_arc) = &self.incremental_saver {
            let mut saver = saver_arc.lock().await;
            match saver.finalize().await {
                Ok(path) => {
                    info!("Successfully finalized audio");
                    path
                }
                Err(e) => {
                    error!("Failed to finalize incremental saver");
                    return Err(format!("Failed to finalize audio: {}", e));
                }
            }
        } else {
            error!("No incremental saver initialized - cannot save recording");
            return Err("No incremental saver initialized".to_string());
        };

        // Save final transcripts.json with validation
        if let Some(folder) = &self.meeting_folder {
            if let Err(e) = self.write_transcripts_json(folder) {
                error!("Failed to write final transcripts");
                return Err(format!("Failed to save transcripts: {}", e));
            }

            // Verify transcripts were written correctly
            let transcript_path = folder.join("transcripts.json");
            if !transcript_path.exists() {
                error!("Transcript file was not created");
                return Err("Transcript file verification failed".to_string());
            }
            info!("Transcripts saved and verified");
        }

        // Update metadata to completed status with actual recording duration
        if let (Some(folder), Some(mut metadata)) = (&self.meeting_folder, self.metadata.clone()) {
            metadata.status = "completed".to_string();
            metadata.completed_at = Some(chrono::Utc::now().to_rfc3339());

            // Use actual recording duration from RecordingState (more accurate than transcript segments)
            // Falls back to last transcript segment if duration not provided
            metadata.duration_seconds = recording_duration.or_else(|| {
                if let Ok(segments) = self.transcript_segments.lock() {
                    segments.last().map(|seg| seg.audio_end_time)
                } else {
                    None
                }
            });

            if let Err(e) = self.write_metadata(folder, &metadata) {
                error!("Failed to update metadata to completed");
                return Err(format!("Failed to update metadata: {}", e));
            }

            info!("✅ Metadata updated with duration: {:?}s", metadata.duration_seconds);
        }

        // Emit save event with audio and transcript paths
        let save_event = serde_json::json!({
            "audio_file": final_audio_path.to_string_lossy(),
            "transcript_file": self.meeting_folder.as_ref()
                .map(|f| f.join("transcripts.json").to_string_lossy().to_string()),
            "meeting_name": self.meeting_name,
            "meeting_folder": self.meeting_folder.as_ref()
                .map(|f| f.to_string_lossy().to_string())
        });

        if let Err(e) = app.emit("recording-saved", &save_event) {
            warn!("Failed to emit recording-saved event: {}", e);
        }

        // Clean up transcript segments (and the edit/delete bookkeeping)
        self.clear_segments();

        Ok(Some(final_audio_path.to_string_lossy().to_string()))
    }

    /// Get the meeting folder path (for passing to backend)
    pub fn get_meeting_folder(&self) -> Option<&PathBuf> {
        self.meeting_folder.as_ref()
    }

    /// Get accumulated transcript segments (for reload sync)
    pub fn get_transcript_segments(&self) -> Vec<TranscriptSegment> {
        if let Ok(segments) = self.transcript_segments.lock() {
            segments.clone()
        } else {
            Vec::new()
        }
    }

    /// Get meeting name (for reload sync)
    pub fn get_meeting_name(&self) -> Option<String> {
        self.meeting_name.clone()
    }
}

/// Keep segments in recording order: by `audio_start_time`, stable (ties keep arrival order).
fn sort_segments(segments: &mut [TranscriptSegment]) {
    segments.sort_by(|a, b| a.audio_start_time.total_cmp(&b.audio_start_time));
}

/// Insert after every segment that starts at or before `segment` (O(log n) search; engine
/// segments normally arrive in order and are appended).
fn insert_sorted(segments: &mut Vec<TranscriptSegment>, segment: TranscriptSegment) {
    let index = segments.partition_point(|s| s.audio_start_time <= segment.audio_start_time);
    segments.insert(index, segment);
}

impl Default for RecordingSaver {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod live_notes_tests {
    use super::*;

    fn engine(seq: u64, start: f64, text: &str) -> TranscriptSegment {
        TranscriptSegment {
            id: format!("seg_{seq}"),
            text: text.to_string(),
            audio_start_time: start,
            audio_end_time: start + 1.0,
            duration: 1.0,
            display_time: "10:00:00".to_string(),
            confidence: 0.9,
            sequence_id: seq,
            kind: "transcript".to_string(),
            image_file: None,
            edited: false,
        }
    }

    fn note(seq: u64, start: f64, kind: &str, image: Option<&str>) -> TranscriptSegment {
        TranscriptSegment {
            id: format!("note-{seq}"),
            kind: kind.to_string(),
            image_file: image.map(str::to_string),
            duration: 0.0,
            audio_end_time: start,
            confidence: 1.0,
            ..engine(seq, start, "")
        }
    }

    fn saver_with_folder() -> (RecordingSaver, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let mut saver = RecordingSaver::new();
        saver.meeting_folder = Some(dir.path().to_path_buf());
        (saver, dir)
    }

    fn file_segments(dir: &tempfile::TempDir) -> Vec<TranscriptSegment> {
        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.path().join("transcripts.json")).unwrap()).unwrap();
        serde_json::from_value(json["segments"].clone()).unwrap()
    }

    fn seqs(segments: &[TranscriptSegment]) -> Vec<u64> {
        segments.iter().map(|s| s.sequence_id).collect()
    }

    #[test]
    fn notes_are_inserted_in_time_order_and_persisted() {
        let (saver, dir) = saver_with_folder();
        saver.add_transcript_segment(engine(0, 0.0, "a"));
        saver.add_transcript_segment(engine(1, 5.0, "b"));
        saver.add_note_segment(note(100, 3.0, "note", None));
        saver.add_note_segment(note(101, 5.0, "image", Some("p.png"))); // tie: after engine 1
        saver.add_transcript_segment(engine(2, 7.0, "c"));
        assert_eq!(seqs(&saver.get_transcript_segments()), vec![0, 100, 1, 101, 2]);

        let on_disk = file_segments(&dir);
        assert_eq!(seqs(&on_disk), vec![0, 100, 1, 101, 2]);
        assert_eq!(on_disk[3].kind, "image");
        assert_eq!(on_disk[3].image_file.as_deref(), Some("p.png"));
    }

    #[test]
    fn edited_text_survives_engine_upserts() {
        let (saver, dir) = saver_with_folder();
        saver.add_transcript_segment(engine(3, 1.0, "partial"));
        assert!(saver.update_segment_text(3, "user text".into()));
        saver.add_transcript_segment(engine(3, 1.0, "final engine text"));
        let segs = saver.get_transcript_segments();
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].text, "user text");
        assert!(segs[0].edited, "user-edited segments are flagged");
        assert_eq!(file_segments(&dir)[0].text, "user text");
        assert!(file_segments(&dir)[0].edited);

        // Edit before the engine segment reached the saver
        assert!(!saver.update_segment_text(4, "early edit".into()));
        saver.add_transcript_segment(engine(4, 2.0, "engine"));
        assert_eq!(saver.get_transcript_segments()[1].text, "early edit");
        assert!(saver.get_transcript_segments()[1].edited);

        // Unknown id: no panic, nothing added
        assert!(!saver.update_segment_text(999, "x".into()));
        assert_eq!(saver.get_transcript_segments().len(), 2);
    }

    #[test]
    fn deleted_segments_are_not_resurrected() {
        let (saver, dir) = saver_with_folder();
        saver.add_transcript_segment(engine(5, 1.0, "a"));
        saver.add_note_segment(note(6, 2.0, "image", Some("q.png")));
        let removed = saver.delete_segment(6).unwrap();
        assert_eq!(removed.image_file.as_deref(), Some("q.png"));
        assert!(saver.delete_segment(5).is_some());
        assert!(saver.delete_segment(5).is_none());
        saver.add_transcript_segment(engine(5, 1.0, "a again"));
        assert!(saver.get_transcript_segments().is_empty());
        assert!(file_segments(&dir).is_empty());
        // Edits of deleted ids are ignored
        assert!(!saver.update_segment_text(5, "x".into()));
        saver.add_transcript_segment(engine(7, 3.0, "new"));
        assert_eq!(seqs(&saver.get_transcript_segments()), vec![7]);
    }

    #[test]
    fn clearing_resets_bookkeeping() {
        let saver = RecordingSaver::new(); // no folder: nothing written, still works
        saver.add_transcript_segment(engine(1, 1.0, "a"));
        saver.update_segment_text(1, "edited".into());
        saver.delete_segment(2);
        saver.clear_segments();
        assert!(saver.get_transcript_segments().is_empty());
        saver.add_transcript_segment(engine(1, 1.0, "fresh"));
        saver.add_transcript_segment(engine(2, 2.0, "back"));
        let segs = saver.get_transcript_segments();
        assert_eq!(segs[0].text, "fresh");
        assert!(!segs[0].edited, "edit marks are cleared with the segments");
        assert_eq!(segs.len(), 2);
    }

    #[test]
    fn old_transcripts_json_segments_still_parse() {
        let old = serde_json::json!({
            "id": "seg_1", "text": "hello", "audio_start_time": 1.0, "audio_end_time": 2.0,
            "duration": 1.0, "display_time": "10:00:00", "confidence": 0.8, "sequence_id": 1
        });
        let seg: TranscriptSegment = serde_json::from_value(old).unwrap();
        assert_eq!(seg.kind, "transcript");
        assert_eq!(seg.image_file, None);
        assert!(!seg.edited);

        // Serialised form: kind always, image_file / edited only when set
        let v = serde_json::to_value(&seg).unwrap();
        assert_eq!(v["kind"], "transcript");
        assert!(v.get("image_file").is_none());
        assert!(v.get("edited").is_none());
        let v = serde_json::to_value(TranscriptSegment { edited: true, ..seg }).unwrap();
        assert_eq!(v["edited"], true);
    }
}
