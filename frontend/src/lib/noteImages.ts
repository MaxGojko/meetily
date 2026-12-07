/**
 * Resolve picture-note files (<app_data_dir>/note_images/<file>) to asset-protocol URLs.
 */

import { convertFileSrc } from '@tauri-apps/api/core';
import { appDataDir, join } from '@tauri-apps/api/path';

import { isValidNoteImageFile } from './noteImageFile';

export { isValidNoteImageFile };

const NOTE_IMAGE_DIR = 'note_images';

let appDataDirPromise: Promise<string> | null = null;

function getAppDataDir(): Promise<string> {
  if (!appDataDirPromise) {
    appDataDirPromise = appDataDir().catch((error) => {
      // Do not cache failures
      appDataDirPromise = null;
      throw error;
    });
  }
  return appDataDirPromise;
}

/**
 * Get a displayable URL for a picture note.
 * Rejects for invalid file names (never builds a path from untrusted input).
 */
export async function getNoteImageSrc(imageFile: string): Promise<string> {
  if (!isValidNoteImageFile(imageFile)) {
    throw new Error('Invalid note image file name');
  }
  const dir = await getAppDataDir();
  const fullPath = await join(dir, NOTE_IMAGE_DIR, imageFile);
  return convertFileSrc(fullPath);
}

/** Test helper: forget the cached app data directory */
export function resetNoteImageDirCache(): void {
  appDataDirPromise = null;
}
