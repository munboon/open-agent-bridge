ALTER TABLE bridge_agents ADD COLUMN delivery_policy text NOT NULL DEFAULT 'notify'
  CHECK (delivery_policy IN ('manual','notify','queue','steer'));

CREATE TABLE bridge_agent_runtime (
  agent_id uuid PRIMARY KEY REFERENCES bridge_agents(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL REFERENCES bridge_credentials(id) ON DELETE CASCADE,
  generation integer NOT NULL,
  adapter text NOT NULL CHECK (adapter IN ('mcp','t3','webhook','cli')),
  mode text NOT NULL CHECK (mode IN ('manual','notify','queue','steer')),
  state text NOT NULL CHECK (state IN ('listening','busy','stopped')),
  reported_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

ALTER TABLE bridge_messages
  ADD COLUMN retrieved_generation integer,
  ADD COLUMN runtime_delivery jsonb;

CREATE TABLE bridge_message_delivery_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY,
  message_id uuid NOT NULL REFERENCES bridge_messages(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('notified','queued','started','steered','blocked','failed')),
  reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (message_id,event_id),
  UNIQUE (message_id,state)
);

CREATE OR REPLACE FUNCTION bridge_message_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.retrieved_at IS NOT DISTINCT FROM NEW.retrieved_at
    AND OLD.acknowledged_at IS NOT DISTINCT FROM NEW.acknowledged_at
    AND OLD.replied_at IS NOT DISTINCT FROM NEW.replied_at
    AND OLD.runtime_delivery IS NOT DISTINCT FROM NEW.runtime_delivery THEN
    RETURN NEW;
  END IF;
  NEW.change_id := nextval('bridge_message_changes');
  PERFORM pg_notify('bridge_changes', 'project:' || NEW.project_id);
  IF TG_OP='INSERT' AND NEW.sender_id IS DISTINCT FROM NEW.recipient_agent_id THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || NEW.recipient_agent_id);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER bridge_message_signal ON bridge_messages;
CREATE TRIGGER bridge_message_signal BEFORE INSERT OR UPDATE OF retrieved_at,acknowledged_at,replied_at,runtime_delivery
  ON bridge_messages FOR EACH ROW EXECUTE FUNCTION bridge_message_changed();
