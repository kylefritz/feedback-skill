-- Voice notes: the sound is in the R2 bucket (binding VOICE); the note's row says where, and what it is.
-- Only adds columns, so the Worker from before this keeps working on the new table.
-- A pin dropped while recording also carries `t` in the pins JSON: seconds into the recording.
ALTER TABLE comments ADD COLUMN audio_key TEXT;        -- voice/<id>.<m4a|webm|ogg>, null without a recording
ALTER TABLE comments ADD COLUMN audio_type TEXT;       -- what the browser recorded: audio/mp4;codecs=mp4a.40.2
ALTER TABLE comments ADD COLUMN audio_bytes INTEGER;
ALTER TABLE comments ADD COLUMN audio_seconds REAL;    -- by the sender's clock, not measured here
ALTER TABLE comments ADD COLUMN transcript TEXT;       -- written by `comments.py show`, with [n] where pin n was dropped
