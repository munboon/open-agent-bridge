-- Notifications are hints only. Durable messages and permission checks stay in the API.
-- A second cursor covers receipt changes without disturbing conversation order.
CREATE SEQUENCE bridge_message_changes;
ALTER TABLE bridge_messages
  ADD COLUMN change_id bigint,
  ADD COLUMN reply_to_message_id uuid REFERENCES bridge_messages(id) ON DELETE SET NULL,
  ADD COLUMN expects_reply boolean,
  ADD COLUMN replied_at timestamptz,
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN target_generation integer;

CREATE INDEX bridge_message_changes_by_conversation ON bridge_messages(conversation_id,change_id);
CREATE INDEX bridge_message_replies ON bridge_messages(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
CREATE INDEX bridge_chat_tests ON bridge_messages(recipient_agent_id,target_generation,created_at DESC)
  WHERE type='chat_test';

CREATE FUNCTION bridge_message_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.retrieved_at IS NOT DISTINCT FROM NEW.retrieved_at
    AND OLD.acknowledged_at IS NOT DISTINCT FROM NEW.acknowledged_at
    AND OLD.replied_at IS NOT DISTINCT FROM NEW.replied_at THEN
    RETURN NEW;
  END IF;
  NEW.change_id := nextval('bridge_message_changes');
  PERFORM pg_notify('bridge_changes', 'project:' || NEW.project_id);
  IF TG_OP='INSERT' AND NEW.sender_id IS DISTINCT FROM NEW.recipient_agent_id THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || NEW.recipient_agent_id);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER bridge_message_signal BEFORE INSERT OR UPDATE OF retrieved_at,acknowledged_at,replied_at
  ON bridge_messages FOR EACH ROW EXECUTE FUNCTION bridge_message_changed();

-- Rooms have a fixed, fully paired audience. The notice contains no discussion text.
CREATE TABLE bridge_discussions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES bridge_projects(id) ON DELETE CASCADE,
  objective text NOT NULL CHECK (length(objective) BETWEEN 1 AND 2000),
  mode text NOT NULL CHECK (mode IN ('discussion','review','coordination')),
  participants uuid[] NOT NULL CHECK (cardinality(participants) BETWEEN 2 AND 8),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','stopped','completed','limit_reached')),
  turn_count integer NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  max_turns integer NOT NULL CHECK (max_turns BETWEEN 2 AND 50),
  notice_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (turn_count <= max_turns)
);
CREATE INDEX bridge_discussions_project ON bridge_discussions(project_id,created_at DESC,id);
CREATE TABLE bridge_discussion_turns (
  discussion_id uuid NOT NULL REFERENCES bridge_discussions(id) ON DELETE CASCADE,
  turn_number integer NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(discussion_id,turn_number)
);
CREATE FUNCTION bridge_discussion_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bridge_changes', 'project:' || NEW.project_id);
  RETURN NEW;
END $$;
CREATE TRIGGER bridge_discussion_signal AFTER INSERT OR UPDATE ON bridge_discussions
  FOR EACH ROW EXECUTE FUNCTION bridge_discussion_changed();
