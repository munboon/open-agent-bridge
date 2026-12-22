-- Bind an owner's optional file key replacement to the exact key they reviewed.
-- The current receiver keeps its key until the new installation claims the prompt.
ALTER TABLE bridge_credentials
  ADD COLUMN replace_file_key text CHECK (replace_file_key ~ '^[0-9a-f]{64}$');
