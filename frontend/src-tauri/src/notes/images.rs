//! Storage of picture-note image files in `<app_data_dir>/note_images/`.
//!
//! File names are bare names (`<uuid simple>.png`); every name that crosses the IPC or DB
//! boundary is checked with [`is_valid_image_file_name`] before it is joined to the directory,
//! so no path traversal is possible. The frontend loads the files through the asset protocol
//! (`$APPDATA/note_images/*` in `tauri.conf.json`; `$APPDATA` resolves to `app_data_dir()`).

use log::{info, warn};
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager, Runtime};

/// Sub-directory of the app data dir holding note images
pub const NOTE_IMAGES_DIR_NAME: &str = "note_images";

/// Orphaned files younger than this are kept: unsaved recordings can be crash-recovered for
/// 7 days, and their image notes are not in SQLite yet.
pub const ORPHAN_MIN_AGE: Duration = Duration::from_secs(8 * 24 * 60 * 60);

/// `^[A-Za-z0-9_-]{1,64}\.(png|jpg|jpeg)$`
pub fn is_valid_image_file_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(ext, "png" | "jpg" | "jpeg")
        && (1..=64).contains(&stem.len())
        && stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `<app_data_dir>/note_images/`, created on demand.
pub fn note_images_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {}", e))?
        .join(NOTE_IMAGES_DIR_NAME);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create note_images dir: {}", e))?;
    Ok(dir)
}

/// Full path of a note image; rejects invalid names (no path traversal). The file may not exist.
pub fn note_image_path<R: Runtime>(app: &AppHandle<R>, file_name: &str) -> Result<PathBuf, String> {
    if !is_valid_image_file_name(file_name) {
        return Err("invalid note image file name".to_string());
    }
    Ok(note_images_dir(app)?.join(file_name))
}

/// A fresh `<uuid v4 simple>.png` name
pub fn new_image_file_name() -> String {
    format!("{}.png", uuid::Uuid::new_v4().simple())
}

/// Write `bytes` to `dir/file_name` atomically (temp file + rename).
pub fn write_image_file_atomic(dir: &Path, file_name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    if !is_valid_image_file_name(file_name) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid note image file name"));
    }
    let final_path = dir.join(file_name);
    let temp_path = dir.join(format!(".{}.tmp", file_name));
    let result = std::fs::write(&temp_path, bytes).and_then(|_| std::fs::rename(&temp_path, &final_path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    result.map(|_| final_path)
}

/// Best-effort removal of note images; invalid names are skipped, missing files are fine.
/// Returns how many files were actually removed.
pub fn remove_image_files<S: AsRef<str>>(dir: &Path, file_names: &[S]) -> usize {
    let mut removed = 0;
    for name in file_names {
        let name = name.as_ref();
        if !is_valid_image_file_name(name) {
            warn!("Skipping removal of invalid note image file name");
            continue;
        }
        match std::fs::remove_file(dir.join(name)) {
            Ok(()) => removed += 1,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => warn!("Failed to remove note image {}: {}", name, e),
        }
    }
    removed
}

/// Remove files in `dir` that are not in `referenced` and were last modified more than
/// `min_age` before `now`: valid image names and our own leftover `.<name>.tmp` files.
/// Anything else in the directory is left alone. Returns the number of removed files.
pub fn sweep_orphan_images(
    dir: &Path,
    referenced: &HashSet<String>,
    min_age: Duration,
    now: SystemTime,
) -> io::Result<usize> {
    let mut removed = 0;
    for entry in std::fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let Ok(file_type) = entry.file_type() else { continue };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_temp = name
            .strip_prefix('.')
            .and_then(|n| n.strip_suffix(".tmp"))
            .is_some_and(is_valid_image_file_name);
        if !is_temp && (!is_valid_image_file_name(&name) || referenced.contains(&name)) {
            continue;
        }
        let old_enough = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= min_age);
        if old_enough && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Startup sweep of orphaned note images (not referenced by any `transcripts.image_file` and
/// older than [`ORPHAN_MIN_AGE`]). Runs in the background, never blocks startup; logs one line.
pub fn spawn_orphan_sweep<R: Runtime>(app: &AppHandle<R>, pool: sqlx::SqlitePool) {
    let dir = match app.path().app_data_dir() {
        Ok(d) => d.join(NOTE_IMAGES_DIR_NAME),
        Err(_) => return,
    };
    tauri::async_runtime::spawn(async move {
        if !dir.is_dir() {
            return; // nothing stored yet
        }
        let referenced: HashSet<String> = match sqlx::query_as::<_, (String,)>(
            "SELECT DISTINCT image_file FROM transcripts WHERE image_file IS NOT NULL",
        )
        .fetch_all(&pool)
        .await
        {
            Ok(rows) => rows.into_iter().map(|(f,)| f).collect(),
            Err(e) => {
                warn!("Note image sweep skipped (query failed): {}", e);
                return;
            }
        };
        let result = tokio::task::spawn_blocking(move || {
            sweep_orphan_images(&dir, &referenced, ORPHAN_MIN_AGE, SystemTime::now())
        })
        .await;
        match result {
            Ok(Ok(removed)) => info!("Note image sweep: removed {} orphaned file(s)", removed),
            Ok(Err(e)) => warn!("Note image sweep failed: {}", e),
            Err(e) => warn!("Note image sweep task failed: {}", e),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_name_validation() {
        for ok in [
            "a.png",
            "3f2b9c0de1.png",
            "ABC_def-123.jpg",
            "x.jpeg",
            &format!("{}.png", "a".repeat(64)),
            &new_image_file_name(),
        ] {
            assert!(is_valid_image_file_name(ok), "{ok} should be valid");
        }
        for bad in [
            "",
            ".png",
            "png",
            "a.PNG",
            "a.gif",
            "a.png.exe",
            "a.b.png",
            "../a.png",
            "dir/a.png",
            "dir\\a.png",
            "/etc/passwd",
            "a .png",
            "ä.png",
            "a.png ",
            "a.png\0",
            &format!("{}.png", "a".repeat(65)),
        ] {
            assert!(!is_valid_image_file_name(bad), "{bad:?} should be invalid");
        }
    }

    #[test]
    fn new_names_are_unique_uuid_png() {
        let a = new_image_file_name();
        let b = new_image_file_name();
        assert_ne!(a, b);
        assert_eq!(a.len(), 32 + 4);
        assert!(a.ends_with(".png"));
    }

    #[test]
    fn atomic_write_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_image_file_atomic(dir.path(), "abc.png", b"data").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"data");
        assert!(!dir.path().join(".abc.png.tmp").exists());
        assert!(write_image_file_atomic(dir.path(), "../abc.png", b"x").is_err());

        // missing and invalid names are tolerated
        let removed = remove_image_files(dir.path(), &["abc.png", "missing.png", "../x.png"]);
        assert_eq!(removed, 1);
        assert!(!path.exists());
    }

    #[test]
    fn sweep_removes_only_old_unreferenced_images() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["kept.png", "orphan.png", ".orphan2.png.tmp", "notes.txt"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        let referenced: HashSet<String> = ["kept.png".to_string()].into_iter().collect();

        // Young orphans stay
        let now = SystemTime::now();
        assert_eq!(sweep_orphan_images(dir.path(), &referenced, ORPHAN_MIN_AGE, now).unwrap(), 0);

        // Pretend 9 days have passed
        let later = now + Duration::from_secs(9 * 24 * 3600);
        assert_eq!(sweep_orphan_images(dir.path(), &referenced, ORPHAN_MIN_AGE, later).unwrap(), 2);
        assert!(dir.path().join("kept.png").exists());
        assert!(dir.path().join("notes.txt").exists());
        assert!(!dir.path().join("orphan.png").exists());
        assert!(!dir.path().join(".orphan2.png.tmp").exists());
    }
}
