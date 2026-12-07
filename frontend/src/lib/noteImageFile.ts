/**
 * Picture-note file-name validation, free of Tauri imports so pure helpers
 * (summary/copy formatting) and their tests can use it.
 * Same rule as the Rust side: bare file name, no path components.
 */

export const NOTE_IMAGE_FILE_RE = /^[A-Za-z0-9_-]{1,64}\.(png|jpg|jpeg)$/;

export function isValidNoteImageFile(imageFile: string | null | undefined): imageFile is string {
  return typeof imageFile === 'string' && NOTE_IMAGE_FILE_RE.test(imageFile);
}
