-- Approval records inform the requester. They never grant execution permissions.
CREATE TABLE bridge_decisions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES bridge_projects(id) ON DELETE CASCADE,
  requester_id uuid NOT NULL REFERENCES bridge_agents(id) ON DELETE CASCADE,
  generation integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('approval','discussion')),
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 2000),
  proposal jsonb,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','declined')),
  discussion_id uuid REFERENCES bridge_discussions(id) ON DELETE SET NULL,
  reason text CHECK (length(reason) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
  decided_at timestamptz,
  CHECK ((kind='discussion') = (proposal IS NOT NULL))
);
CREATE INDEX bridge_pending_decisions ON bridge_decisions(project_id,created_at) WHERE state='pending';
CREATE INDEX bridge_decisions_requester ON bridge_decisions(requester_id,created_at DESC);

-- Expiry/reconciliation may change task state without inserting a message.
CREATE FUNCTION bridge_task_signal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('bridge_changes','agent:'||NEW.requester_id);
  PERFORM pg_notify('bridge_changes','agent:'||NEW.assignee_id);
  PERFORM pg_notify('bridge_changes','project:'||NEW.project_id);
  RETURN NULL;
END $$;
CREATE TRIGGER bridge_task_state_signal AFTER UPDATE OF state,cancellation_requested
  ON bridge_tasks FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state OR
    OLD.cancellation_requested IS DISTINCT FROM NEW.cancellation_requested) EXECUTE FUNCTION bridge_task_signal();
