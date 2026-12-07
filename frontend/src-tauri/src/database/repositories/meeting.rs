use crate::api::{MeetingDetails, MeetingTranscript};
use crate::database::models::{MeetingModel, Transcript};
use chrono::Utc;
use sqlx::{Connection, Error as SqlxError, SqliteConnection, SqlitePool};
use log::{error, info};

pub struct MeetingsRepository;

/// Recording order for a meeting's transcript rows. `audio_start_time` first (NULLs, i.e.
/// legacy rows without timing, sort first as before), then insertion order (`rowid`) as a
/// stable tie-break: a note added at the same second as an engine segment keeps the order in
/// which the frontend saved it, and LIMIT/OFFSET pages never overlap or skip rows.
pub(crate) const TRANSCRIPT_ORDER_BY: &str = "audio_start_time ASC, rowid ASC";

impl MeetingsRepository {
    pub async fn get_meetings(pool: &SqlitePool) -> Result<Vec<MeetingModel>, sqlx::Error> {
        let meetings =
            sqlx::query_as::<_, MeetingModel>("SELECT * FROM meetings ORDER BY created_at DESC")
                .fetch_all(pool)
                .await?;
        Ok(meetings)
    }

    pub async fn delete_meeting(pool: &SqlitePool, meeting_id: &str) -> Result<bool, SqlxError> {
        Ok(Self::delete_meeting_returning_images(pool, meeting_id)
            .await?
            .is_some())
    }

    /// Delete a meeting and all associated rows. Returns `None` when the meeting does not
    /// exist, otherwise the (validated) note image file names that were referenced by the
    /// deleted transcript rows and are no longer referenced by any remaining row (the same
    /// recording can be saved twice, e.g. via crash recovery, so meetings may share a file),
    /// determined inside the same transaction. The caller removes the files after this
    /// returns, i.e. after the commit (see `notes::images`).
    pub async fn delete_meeting_returning_images(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<Vec<String>>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        let image_files = match Self::image_files_for_meeting(&mut transaction, meeting_id).await {
            Ok(files) => files,
            Err(e) => {
                let _ = transaction.rollback().await;
                error!("Failed to list note images of meeting {}: {}", meeting_id, e);
                return Err(e);
            }
        };

        match delete_meeting_with_transaction(&mut transaction, meeting_id).await {
            Ok(success) => {
                if success {
                    let image_files =
                        match Self::unreferenced_image_files(&mut transaction, image_files).await {
                            Ok(files) => files,
                            Err(e) => {
                                let _ = transaction.rollback().await;
                                error!("Failed to check note image references: {}", e);
                                return Err(e);
                            }
                        };
                    transaction.commit().await?;
                    info!(
                        "Successfully deleted meeting {} and all associated data",
                        meeting_id
                    );
                    Ok(Some(image_files))
                } else {
                    transaction.rollback().await?;
                    Ok(None)
                }
            }
            Err(e) => {
                let _ = transaction.rollback().await;
                error!("Failed to delete meeting {}: {}", meeting_id, e);
                Err(e)
            }
        }
    }

    /// Validated image file names referenced by a meeting's transcript rows.
    pub async fn image_files_for_meeting(
        conn: &mut SqliteConnection,
        meeting_id: &str,
    ) -> Result<Vec<String>, SqlxError> {
        let rows: Vec<(String,)> = sqlx::query_as(
            "SELECT image_file FROM transcripts WHERE meeting_id = ? AND image_file IS NOT NULL",
        )
        .bind(meeting_id)
        .fetch_all(&mut *conn)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(f,)| f)
            .filter(|f| crate::notes::images::is_valid_image_file_name(f))
            .collect())
    }

    /// The subset of `files` that no transcript row references any more.
    async fn unreferenced_image_files(
        conn: &mut SqliteConnection,
        files: Vec<String>,
    ) -> Result<Vec<String>, SqlxError> {
        let mut unreferenced = Vec::with_capacity(files.len());
        for file in files {
            let (count,): (i64,) =
                sqlx::query_as("SELECT COUNT(*) FROM transcripts WHERE image_file = ?")
                    .bind(&file)
                    .fetch_one(&mut *conn)
                    .await?;
            if count == 0 && !unreferenced.contains(&file) {
                unreferenced.push(file);
            }
        }
        Ok(unreferenced)
    }

    pub async fn get_meeting(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<MeetingDetails>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        // Get meeting details
        let meeting: Option<MeetingModel> =
            sqlx::query_as("SELECT id, title, created_at, updated_at, folder_path FROM meetings WHERE id = ?")
                .bind(meeting_id)
                .fetch_optional(&mut *transaction)
                .await?;

        if meeting.is_none() {
            transaction.rollback().await?;
            return Err(SqlxError::RowNotFound);
        }

        if let Some(meeting) = meeting {
            // Get all transcripts for this meeting, in recording order (same order as the
            // paginated query; previously unordered, i.e. effectively insertion order).
            let transcripts = sqlx::query_as::<_, Transcript>(&format!(
                "SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY {}",
                TRANSCRIPT_ORDER_BY
            ))
            .bind(meeting_id)
            .fetch_all(&mut *transaction)
            .await?;

            transaction.commit().await?;

            // Convert Transcript to MeetingTranscript
            let meeting_transcripts = transcripts
                .into_iter()
                .map(MeetingTranscript::from)
                .collect::<Vec<_>>();

            Ok(Some(MeetingDetails {
                id: meeting.id,
                title: meeting.title,
                created_at: meeting.created_at.0.to_rfc3339(),
                updated_at: meeting.updated_at.0.to_rfc3339(),
                transcripts: meeting_transcripts,
            }))
        } else {
            transaction.rollback().await?;
            Ok(None)
        }
    }

    /// Get meeting metadata without transcripts (for pagination)
    pub async fn get_meeting_metadata(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Result<Option<MeetingModel>, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let meeting: Option<MeetingModel> =
            sqlx::query_as("SELECT id, title, created_at, updated_at, folder_path FROM meetings WHERE id = ?")
                .bind(meeting_id)
                .fetch_optional(pool)
                .await?;

        Ok(meeting)
    }

    /// Get meeting transcripts with pagination support
    pub async fn get_meeting_transcripts_paginated(
        pool: &SqlitePool,
        meeting_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<(Vec<Transcript>, i64), SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        // Get total count of transcripts for this meeting
        let total: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM transcripts WHERE meeting_id = ?"
        )
        .bind(meeting_id)
        .fetch_one(pool)
        .await?;

        // Get paginated transcripts ordered by audio_start_time (stable tie-break, see
        // TRANSCRIPT_ORDER_BY, so notes interleave deterministically across pages)
        let transcripts = sqlx::query_as::<_, Transcript>(&format!(
            "SELECT * FROM transcripts
             WHERE meeting_id = ?
             ORDER BY {}
             LIMIT ? OFFSET ?",
            TRANSCRIPT_ORDER_BY
        ))
        .bind(meeting_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(pool)
        .await?;

        Ok((transcripts, total.0))
    }

    pub async fn update_meeting_title(
        pool: &SqlitePool,
        meeting_id: &str,
        new_title: &str,
    ) -> Result<bool, SqlxError> {
        if meeting_id.trim().is_empty() {
            return Err(SqlxError::Protocol(
                "meeting_id cannot be empty".to_string(),
            ));
        }

        let mut conn = pool.acquire().await?;
        let mut transaction = conn.begin().await?;

        let now = Utc::now().naive_utc();

        let rows_affected =
            sqlx::query("UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?")
                .bind(new_title)
                .bind(now)
                .bind(meeting_id)
                .execute(&mut *transaction)
                .await?;
        if rows_affected.rows_affected() == 0 {
            transaction.rollback().await?;
            return Ok(false);
        }
        transaction.commit().await?;
        Ok(true)
    }

    pub async fn update_meeting_name(
        pool: &SqlitePool,
        meeting_id: &str,
        new_title: &str,
    ) -> Result<bool, SqlxError> {
        let mut transaction = pool.begin().await?;
        let now = Utc::now();

        // Update meetings table
        let meeting_update =
            sqlx::query("UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?")
                .bind(new_title)
                .bind(now)
                .bind(meeting_id)
                .execute(&mut *transaction)
                .await?;

        if meeting_update.rows_affected() == 0 {
            transaction.rollback().await?;
            return Ok(false); // Meeting not found
        }

        // Update transcript_chunks table
        sqlx::query("UPDATE transcript_chunks SET meeting_name = ? WHERE meeting_id = ?")
            .bind(new_title)
            .bind(meeting_id)
            .execute(&mut *transaction)
            .await?;

        transaction.commit().await?;
        Ok(true)
    }
}

async fn delete_meeting_with_transaction(
    transaction: &mut SqliteConnection,
    meeting_id: &str,
) -> Result<bool, SqlxError> {
    // Check if meeting exists
    let meeting_exists: Option<(i64,)> = sqlx::query_as("SELECT 1 FROM meetings WHERE id = ?")
        .bind(meeting_id)
        .fetch_optional(&mut *transaction)
        .await?;

    if meeting_exists.is_none() {
        error!("Meeting {} not found for deletion", meeting_id);
        return Ok(false);
    }

    // Delete from related tables in proper order
    // 1. Delete from transcript_chunks
    sqlx::query("DELETE FROM transcript_chunks WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 2. Delete from summary_processes
    sqlx::query("DELETE FROM summary_processes WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 3. Delete from transcripts
    sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    // 4. Finally, delete the meeting
    let result = sqlx::query("DELETE FROM meetings WHERE id = ?")
        .bind(meeting_id)
        .execute(&mut *transaction)
        .await?;

    Ok(result.rows_affected() > 0)
}

#[cfg(test)]
mod live_notes_tests {
    use super::*;
    use crate::api::TranscriptSegment;
    use crate::database::repositories::transcript::TranscriptsRepository;

    fn seg(text: &str, start: f64, kind: Option<&str>, image: Option<&str>) -> TranscriptSegment {
        TranscriptSegment {
            id: format!("id-{text}"),
            text: text.to_string(),
            timestamp: "10:00:00".to_string(),
            audio_start_time: Some(start),
            audio_end_time: Some(start + 1.0),
            duration: Some(1.0),
            kind: kind.map(str::to_string),
            image_file: image.map(str::to_string),
            edited: false,
        }
    }

    async fn save_mixed(pool: &SqlitePool) -> String {
        let segments = vec![
            seg("engine-a", 1.0, None, None),
            seg("note-b", 2.0, Some("note"), None),
            TranscriptSegment {
                edited: true, // user-edited engine row
                ..seg("engine-c", 2.0, Some("transcript"), None) // same start: insertion order wins
            },
            seg("", 3.0, Some("image"), Some("pic1.png")),
            seg("bad-image-name", 4.0, Some("image"), Some("../evil.png")),
            seg("note-with-file", 5.0, Some("note"), Some("pic2.png")), // file dropped: not an image row
            seg("weird-kind", 6.0, Some("video"), None),
        ];
        TranscriptsRepository::save_transcript(pool, "Meeting", &segments, None)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn mixed_kinds_round_trip_in_recording_order() {
        let pool = crate::database::test_pool().await;
        let meeting_id = save_mixed(&pool).await;

        let details = MeetingsRepository::get_meeting(&pool, &meeting_id).await.unwrap().unwrap();
        let summary: Vec<(String, String, Option<String>)> = details
            .transcripts
            .iter()
            .map(|t| (t.text.clone(), t.kind.clone(), t.image_file.clone()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("engine-a".into(), "transcript".into(), None),
                ("note-b".into(), "note".into(), None),
                ("engine-c".into(), "transcript".into(), None),
                ("".into(), "image".into(), Some("pic1.png".into())),
                ("bad-image-name".into(), "image".into(), None),
                ("note-with-file".into(), "note".into(), None),
                ("weird-kind".into(), "transcript".into(), None),
            ]
        );

        // Paginated reads: same order, no overlap / gaps across pages
        let mut paged = Vec::new();
        for offset in (0..7).step_by(2) {
            let (rows, total) =
                MeetingsRepository::get_meeting_transcripts_paginated(&pool, &meeting_id, 2, offset)
                    .await
                    .unwrap();
            assert_eq!(total, 7);
            paged.extend(rows.into_iter().map(|t| t.transcript));
        }
        let full: Vec<String> = details.transcripts.iter().map(|t| t.text.clone()).collect();
        assert_eq!(paged, full);

        // `edited` round-trips (only the row saved as edited)
        let edited: Vec<bool> = details.transcripts.iter().map(|t| t.edited).collect();
        assert_eq!(edited, vec![false, false, true, false, false, false, false]);

        // JSON: kind always, image_file / edited only when set
        let json = serde_json::to_value(&details.transcripts[0]).unwrap();
        assert_eq!(json["kind"], "transcript");
        assert!(json.get("image_file").is_none());
        assert!(json.get("edited").is_none());
        assert_eq!(serde_json::to_value(&details.transcripts[2]).unwrap()["edited"], true);
        let json = serde_json::to_value(&details.transcripts[3]).unwrap();
        assert_eq!(json["image_file"], "pic1.png");
    }

    #[tokio::test]
    async fn legacy_rows_read_as_transcript_and_search_skips_empty_images() {
        let pool = crate::database::test_pool().await;
        let meeting_id = save_mixed(&pool).await;
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, transcript, timestamp, audio_start_time) VALUES ('legacy', ?, 'old hello', 't', 0.5)",
        )
        .bind(&meeting_id)
        .execute(&pool)
        .await
        .unwrap();
        let details = MeetingsRepository::get_meeting(&pool, &meeting_id).await.unwrap().unwrap();
        assert_eq!(details.transcripts[0].text, "old hello");
        assert_eq!(details.transcripts[0].kind, "transcript");

        let hits = TranscriptsRepository::search_transcripts(&pool, "hello").await.unwrap();
        assert_eq!(hits.len(), 1);
        let hits = TranscriptsRepository::search_transcripts(&pool, "png").await.unwrap();
        assert!(hits.is_empty(), "image file names are not searchable text");
    }

    #[tokio::test]
    async fn retranscription_replaces_only_engine_rows() {
        let pool = crate::database::test_pool().await;
        let meeting_id = save_mixed(&pool).await;
        let new_engine = vec![seg("fresh-1", 0.5, None, None), seg("fresh-2", 2.5, None, None)];

        let preserved =
            crate::audio::retranscription::replace_engine_transcripts(&pool, &meeting_id, &new_engine)
                .await
                .unwrap();
        let preserved_texts: Vec<&str> = preserved.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(preserved_texts, vec!["note-b", "", "bad-image-name", "note-with-file"]);
        assert_eq!(preserved[1].image_file.as_deref(), Some("pic1.png"));
        assert_eq!(preserved[1].kind.as_deref(), Some("image"));

        let details = MeetingsRepository::get_meeting(&pool, &meeting_id).await.unwrap().unwrap();
        let texts: Vec<&str> = details.transcripts.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(
            texts,
            vec!["fresh-1", "note-b", "fresh-2", "", "bad-image-name", "note-with-file"]
        );
    }

    #[tokio::test]
    async fn delete_meeting_returns_image_files_for_cleanup() {
        let pool = crate::database::test_pool().await;
        let meeting_id = save_mixed(&pool).await;
        let images = MeetingsRepository::delete_meeting_returning_images(&pool, &meeting_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(images, vec!["pic1.png".to_string()]);
        assert!(MeetingsRepository::delete_meeting_returning_images(&pool, &meeting_id)
            .await
            .unwrap()
            .is_none());
        let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM transcripts WHERE meeting_id = ?")
            .bind(&meeting_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0);

        // File cleanup after commit is best-effort: a missing file is fine
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pic1.png"), b"x").unwrap();
        assert_eq!(crate::notes::images::remove_image_files(dir.path(), &images), 1);
        assert_eq!(crate::notes::images::remove_image_files(dir.path(), &images), 0);
    }

    #[tokio::test]
    async fn delete_meeting_keeps_image_files_still_referenced_by_another_meeting() {
        let pool = crate::database::test_pool().await;
        // Same recording saved twice (e.g. normal save + crash recovery): shared pic1.png
        let first = save_mixed(&pool).await;
        let second = save_mixed(&pool).await;

        let images = MeetingsRepository::delete_meeting_returning_images(&pool, &first)
            .await
            .unwrap()
            .unwrap();
        assert!(images.is_empty(), "pic1.png is still used by the other meeting: {images:?}");

        let details = MeetingsRepository::get_meeting(&pool, &second).await.unwrap().unwrap();
        assert_eq!(details.transcripts[3].image_file.as_deref(), Some("pic1.png"));

        // Last reference gone: now the file is returned for cleanup
        let images = MeetingsRepository::delete_meeting_returning_images(&pool, &second)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(images, vec!["pic1.png".to_string()]);
    }
}
