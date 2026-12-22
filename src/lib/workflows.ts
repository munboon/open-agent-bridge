import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeInstallation, audit, type AgentIdentity } from './agent-auth';
import type { Transaction } from './db';
import { createConversation, idempotent, peer } from './messaging';
import { BridgeError, fail, inaccessible, label, taskResultSpec, uuid } from './protocol';
import { createTask, expireClaims, taskMutation } from './tasks';

const workflowLabel = label.refine(value => value.isWellFormed() && !value.includes('\0'));
const stepInput = z.strictObject({
  recipient_agent_id: uuid.toLowerCase(),
  title: workflowLabel,
  instructions: z.string().min(1).max(16384)
    .refine(value => value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= 16384),
  result_spec: taskResultSpec.optional(),
});
export const workflowInput = z.strictObject({ title: workflowLabel, steps: z.array(stepInput).min(2).max(8) });

type Actor = Pick<AgentIdentity,'id'|'owner_id'|'project_id'>;
type Requester = Pick<AgentIdentity,'id'|'project_id'|'environment_id'|'generation'|'project_state'>;
type TerminalState = 'completed' | 'failed' | 'cancelled' | 'blocked';
type StopReason = 'task_failed' | 'task_cancelled' | 'requester_cancelled' | 'project_paused' | 'requester_unavailable' | 'recipient_unavailable';
type Workflow = { id: string; requester_id: string; project_id: string; title: string;
  state: 'active' | TerminalState; stop_reason: StopReason | null; current_step: number; created_at: Date; updated_at: Date };
type QueuedStep = z.infer<typeof stepInput> & { position: number };
type TaskTransition = { id: string; project_id: string; requester_id: string; assignee_id: string; state: string; cancellation_requested: boolean };

async function ownedWorkflow(client: Transaction, who: Actor, id: string) {
  const result = await client.query<Workflow>('SELECT * FROM bridge_workflows WHERE id=$1 AND project_id=$2 AND requester_id=$3',
    [id,who.project_id,who.id]);
  if (!result.rows[0]) inaccessible();
  return result.rows[0];
}

async function detail(client: Transaction, who: Actor, id: string) {
  const { title, state, stop_reason, created_at, updated_at } = await ownedWorkflow(client,who,id);
  const steps = await client.query(`SELECT s.position,s.recipient_agent_id,s.title,s.task_id,
    COALESCE(t.state,CASE WHEN $2='active' THEN 'waiting' ELSE 'skipped' END) AS state
    FROM bridge_workflow_steps s LEFT JOIN bridge_tasks t ON t.id=s.task_id AND t.project_id=s.project_id
    WHERE s.workflow_id=$1 ORDER BY s.position`,[id,state]);
  return { workflow: { id,title,state,stop_reason,created_at,updated_at,steps:steps.rows } };
}

async function permittedPeer(client: Transaction, who: Pick<AgentIdentity,'id'|'project_id'>, recipient: string) {
  try {
    await peer(client,who,recipient);
    return true;
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'NOT_FOUND') return false;
    throw error;
  }
}

async function availableAgent(client: Transaction, project: string, agent: string) {
  const result = await client.query<Requester>(`SELECT a.id,a.project_id,a.environment_id,a.generation,p.state AS project_state
    FROM bridge_agents a JOIN bridge_projects p ON p.id=a.project_id WHERE a.id=$1 AND a.project_id=$2 AND a.active
    AND EXISTS (SELECT FROM bridge_credentials k WHERE k.agent_id=a.id AND ${activeInstallation})`,[agent,project]);
  return result.rows[0];
}

async function dispatch(client: Transaction, who: Actor, requester: Requester, id: string, step: QueuedStep) {
  const conversation = await createConversation(client,requester,step.recipient_agent_id);
  const { task } = await createTask(client,requester,{ ...step,conversation_id:conversation.id });
  await client.query(`UPDATE bridge_workflow_steps SET task_id=$3,instructions=NULL,result_spec=NULL
    WHERE workflow_id=$1 AND position=$2`,[id,step.position,task.id]);
  await client.query('UPDATE bridge_workflows SET current_step=$2,updated_at=now() WHERE id=$1',[id,step.position]);
  await audit(client,who,'workflow.step.dispatch',task.id);
}

async function stopWorkflow(client: Transaction, who: Actor, id: string, state: TerminalState, reason: StopReason | null) {
  await client.query('UPDATE bridge_workflows SET state=$2,stop_reason=$3,updated_at=now() WHERE id=$1',[id,state,reason]);
  await client.query('UPDATE bridge_workflow_steps SET instructions=NULL,result_spec=NULL WHERE workflow_id=$1 AND task_id IS NULL',[id]);
  await audit(client,who,`workflow.${state}`,id);
}

async function cancelWorkflow(client: Transaction, who: AgentIdentity, id: string) {
  const workflow = await ownedWorkflow(client,who,id);
  if (workflow.state === 'cancelled') return detail(client,who,id);
  if (workflow.state !== 'active') fail(409,'WORKFLOW_TERMINAL','The workflow already has a terminal state.');
  const current = await client.query(`SELECT t.id,t.assignee_id FROM bridge_workflow_steps s
    JOIN bridge_tasks t ON t.id=s.task_id AND t.project_id=s.project_id WHERE s.workflow_id=$1 AND s.position=$2
    AND t.requester_id=$3 AND t.state NOT IN ('completed','failed','cancelled') AND NOT t.cancellation_requested`,[id,workflow.current_step,who.id]);
  const task = current.rows[0];
  if (task) {
    if (await permittedPeer(client,who,task.assignee_id)) {
      await taskMutation(client,who,task.id,'cancel',{});
    } else {
      // The pairing no longer permits a notice. Fence the task if access returns.
      await client.query(`UPDATE bridge_tasks SET cancellation_requested=true,
        state=CASE WHEN state='needs_reconciliation' THEN state ELSE 'cancel_requested' END,updated_at=now()
        WHERE id=$1`,[task.id]);
      await audit(client,who,'task.cancel',task.id);
    }
  }
  await stopWorkflow(client,who,id,'cancelled','requester_cancelled');
  return detail(client,who,id);
}

/** Advance a submitted workflow inside the owner-locked task mutation transaction. */
export async function advanceWorkflow(client: Transaction, who: Actor, task: TaskTransition) {
  if (task.project_id !== who.project_id || (!task.cancellation_requested && !['completed','failed','cancelled'].includes(task.state))) return;
  const match = await client.query<Workflow>(`SELECT w.* FROM bridge_workflow_steps s JOIN bridge_workflows w ON w.id=s.workflow_id
    WHERE s.task_id=$1 AND w.project_id=$2 AND w.requester_id=$3 AND s.recipient_agent_id=$4
    AND w.current_step=s.position AND w.state='active'`,[task.id,who.project_id,task.requester_id,task.assignee_id]);
  const workflow = match.rows[0];
  if (!workflow) return;
  if (task.cancellation_requested || task.state === 'cancelled') return stopWorkflow(client,who,workflow.id,'cancelled','task_cancelled');
  if (task.state === 'failed') return stopWorkflow(client,who,workflow.id,'failed','task_failed');
  const next = await client.query<QueuedStep>(`SELECT position,recipient_agent_id,title,instructions,result_spec FROM bridge_workflow_steps
    WHERE workflow_id=$1 AND position=$2 AND task_id IS NULL`,[workflow.id,workflow.current_step+1]);
  const step = next.rows[0];
  if (!step) return stopWorkflow(client,who,workflow.id,'completed',null);

  const requester = await availableAgent(client,workflow.project_id,workflow.requester_id);
  if (!requester) return stopWorkflow(client,who,workflow.id,'blocked','requester_unavailable');
  if (requester.project_state !== 'active') return stopWorkflow(client,who,workflow.id,'blocked','project_paused');
  if (!await permittedPeer(client,requester,step.recipient_agent_id)
    || !await availableAgent(client,workflow.project_id,step.recipient_agent_id)) {
    return stopWorkflow(client,who,workflow.id,'blocked','recipient_unavailable');
  }
  // Each recipient gets only the requester-written brief for this step.
  await dispatch(client,who,requester,workflow.id,step);
}

export async function workflowOperation(client: Transaction, who: AgentIdentity, method: string, path: string[], body: unknown, key: string | null) {
  if (path[0] !== 'workflows') inaccessible();
  if (method === 'GET' && path.length === 2) {
    const id = uuid.parse(path[1]).toLowerCase();
    await expireClaims(client,who);
    return detail(client,who,id);
  }
  if (method === 'POST' && path.length === 1) {
    const input = workflowInput.parse(body);
    return idempotent(client,who.id,'workflows',key,input,async () => {
      if (who.project_state !== 'active') fail(409,'PROJECT_PAUSED','The project is not accepting new workflows.');
      for (const recipient of new Set(input.steps.map(step => step.recipient_agent_id))) {
        await peer(client,who,recipient);
        if (!await availableAgent(client,who.project_id,recipient)) fail(409,'WORKFLOW_PEER_UNAVAILABLE','A workflow recipient does not have active access.');
      }
      const id = randomUUID();
      await client.query('INSERT INTO bridge_workflows(id,project_id,requester_id,title) VALUES($1,$2,$3,$4)',[id,who.project_id,who.id,input.title]);
      const steps = input.steps.map((step,index) => ({ ...step,position:index+1 }));
      for (const step of steps) {
        await client.query(`INSERT INTO bridge_workflow_steps(workflow_id,project_id,position,recipient_agent_id,title,instructions,result_spec)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,who.project_id,step.position,step.recipient_agent_id,step.title,step.instructions,step.result_spec ?? null]);
      }
      await audit(client,who,'workflow.create',id);
      await dispatch(client,who,who,id,steps[0]);
      return detail(client,who,id);
    },async response => { await ownedWorkflow(client,who,response.workflow.id); });
  }
  if (method === 'POST' && path.length === 3 && path[2] === 'cancel') {
    const id = uuid.parse(path[1]).toLowerCase();
    const input = z.strictObject({}).parse(body);
    return idempotent(client,who.id,`workflows/${id}/cancel`,key,input,()=>cancelWorkflow(client,who,id),
      async () => { await ownedWorkflow(client,who,id); });
  }
  inaccessible();
}
