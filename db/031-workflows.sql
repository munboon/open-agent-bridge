ALTER TABLE bridge_tasks ADD COLUMN result_spec jsonb;

CREATE TABLE bridge_workflows (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  requester_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','completed','failed','cancelled','blocked')),
  current_step smallint NOT NULL DEFAULT 1 CHECK (current_step BETWEEN 1 AND 8),
  stop_reason text CHECK (stop_reason IN ('task_failed','task_cancelled','requester_cancelled','project_paused','requester_unavailable','recipient_unavailable')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,project_id),
  FOREIGN KEY (requester_id,project_id) REFERENCES bridge_agents(id,project_id) ON DELETE CASCADE
);

CREATE TABLE bridge_workflow_steps (
  workflow_id uuid NOT NULL,
  project_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 8),
  recipient_agent_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  instructions text CHECK (octet_length(instructions) BETWEEN 1 AND 16384),
  result_spec jsonb,
  task_id uuid UNIQUE REFERENCES bridge_tasks(id) ON DELETE SET NULL,
  PRIMARY KEY (workflow_id,position),
  FOREIGN KEY (workflow_id,project_id) REFERENCES bridge_workflows(id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (recipient_agent_id,project_id) REFERENCES bridge_agents(id,project_id)
);
