-- Migration: Add note kind and image file to transcripts (live notes feature)
--   kind:       'transcript' (speech recognised by the engine, default for all existing rows),
--               'note' (typed by the user) or 'image' (picture pasted from the clipboard)
--   image_file: bare file name inside <app_data_dir>/note_images/ for 'image' rows (NULL otherwise)

ALTER TABLE transcripts ADD COLUMN kind TEXT NOT NULL DEFAULT 'transcript';
ALTER TABLE transcripts ADD COLUMN image_file TEXT;

-- edited: 1 when the user changed the row's text in the inline editor. Edited engine rows are
-- shown verbatim (no filler-word cleanup, line breaks kept); 0 for all existing rows.
ALTER TABLE transcripts ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
