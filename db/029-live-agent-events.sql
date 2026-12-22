-- Wake sleeping requests on changes to their access, without sending any data.
-- Every recipient still authenticates and checks permissions inside its own read.
CREATE FUNCTION bridge_access_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'bridge_agents' THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || OLD.id);
    PERFORM pg_notify('bridge_changes', 'project:' || OLD.project_id);
  ELSIF TG_TABLE_NAME = 'bridge_credentials' THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || OLD.agent_id);
  ELSIF TG_TABLE_NAME = 'bridge_pairings' THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || COALESCE(NEW.agent_a, OLD.agent_a));
    PERFORM pg_notify('bridge_changes', 'agent:' || COALESCE(NEW.agent_b, OLD.agent_b));
    PERFORM pg_notify('bridge_changes', 'board:' || COALESCE(NEW.project_id, OLD.project_id));
  ELSIF TG_TABLE_NAME = 'bridge_projects' THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || id)
      FROM bridge_agents WHERE project_id=OLD.id AND session_id IS NOT NULL;
  ELSIF TG_TABLE_NAME = 'bridge_owner_state' THEN
    PERFORM pg_notify('bridge_changes', 'agent:' || a.id)
      FROM bridge_projects p JOIN bridge_agents a ON a.project_id=p.id
      WHERE p.owner_id=OLD.owner_id AND a.session_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- Do not fire for ordinary activity, last_seen_at updates or listener leases.
CREATE TRIGGER bridge_session_signal AFTER UPDATE OF session_id,generation,active OR DELETE
  ON bridge_agents FOR EACH ROW EXECUTE FUNCTION bridge_access_changed();
CREATE TRIGGER bridge_credential_signal AFTER UPDATE OF revoked_at,expires_at OR DELETE
  ON bridge_credentials FOR EACH ROW EXECUTE FUNCTION bridge_access_changed();
CREATE TRIGGER bridge_pairing_signal AFTER INSERT OR DELETE
  ON bridge_pairings FOR EACH ROW EXECUTE FUNCTION bridge_access_changed();
CREATE TRIGGER bridge_project_access_signal AFTER UPDATE OF state
  ON bridge_projects FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION bridge_access_changed();
CREATE TRIGGER bridge_owner_access_signal AFTER UPDATE OF active OR DELETE
  ON bridge_owner_state FOR EACH ROW EXECUTE FUNCTION bridge_access_changed();
