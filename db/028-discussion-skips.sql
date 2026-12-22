-- Keep owner skips separate from actual contributions to the transcript.
ALTER TABLE bridge_discussions
  ADD COLUMN skipped_turns integer NOT NULL DEFAULT 0 CHECK (skipped_turns >= 0);
