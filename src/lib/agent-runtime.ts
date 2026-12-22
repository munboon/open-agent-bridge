import { z } from 'zod';
import { activeInstallation, audit, type AgentIdentity } from './agent-auth';
import { runtimeAdapters, runtimeModes, runtimeStates, runtimeStatus, type DeliveryPolicy } from './agent-status';
import type { Transaction } from './db';
import { permittedAudience } from './discussion-access';
import { signalProject } from './live-changes';
import { conversation, peer } from './messaging';
import { fail, inaccessible, uuid } from './protocol';

const runtimeReport = z.strictObject({ adapter:z.enum(runtimeAdapters), mode:z.enum(runtimeModes), state:z.enum(runtimeStates) });
const policyInput = z.strictObject({ mode:z.enum(runtimeModes) });
const deliveryInput = z.strictObject({ state:z.enum(['notified','queued','started','steered','blocked','failed']) });
type DeliveryState = z.infer<typeof deliveryInput>['state'];
type DeliveryEvent = {state:DeliveryState; reported_at:Date};
const deliveryMode: Record<DeliveryState, DeliveryPolicy> = {
  notified:'notify', queued:'queue', started:'queue', steered:'steer', blocked:'manual', failed:'manual',
};
const deliveryTransitions: Record<DeliveryState, readonly DeliveryState[]> = {
  notified:['queued','started','steered','blocked','failed'],
  queued:['started','blocked','failed'],
  started:[], steered:[], blocked:[], failed:[],
};

// The lease belongs to the specific credential that published it. An older
// lease must disappear if that credential is revoked while others stay valid.
export const runtimeStatusColumns = `a.generation,a.session_id IS NOT NULL AS has_session,a.delivery_policy,
  (SELECT jsonb_build_object('generation',r.generation,'adapter',r.adapter,'mode',r.mode,
    'state',r.state,'reported_at',r.reported_at,'expires_at',r.expires_at)
   FROM bridge_agent_runtime r JOIN bridge_credentials k ON k.id=r.credential_id AND k.agent_id=a.id
   WHERE r.agent_id=a.id AND r.generation=a.generation AND r.expires_at>clock_timestamp()
     AND ${activeInstallation}) AS runtime_state`;

async function runtimeFor(client: Transaction, agentId: string, projectId: string) {
  const result = await client.query(`SELECT ${runtimeStatusColumns},a.active AND p.state='active' AS available,
    clock_timestamp() AS sampled_at FROM bridge_agents a JOIN bridge_projects p ON p.id=a.project_id
    WHERE a.id=$1 AND p.id=$2`,[agentId,projectId]);
  const row = result.rows[0];
  if (!row) inaccessible();
  return {agent_id:agentId,...runtimeStatus(row,row.sampled_at)};
}

export async function setRuntimePolicy(client: Transaction, ownerId: string, agentId: string, body: unknown, actorId = ownerId) {
  const {mode} = policyInput.parse(body);
  const result = await client.query(`UPDATE bridge_agents a SET delivery_policy=$3
    FROM bridge_projects p WHERE p.id=a.project_id AND p.owner_id=$1 AND a.id=$2
    RETURNING a.project_id`,[ownerId,agentId,mode]);
  if (!result.rowCount) inaccessible();
  const projectId = result.rows[0].project_id;
  await audit(client,{owner_id:ownerId,project_id:projectId,id:actorId},`agent.delivery-policy.${mode}`,agentId);
  await signalProject(client,projectId);
  await client.query("SELECT pg_notify('bridge_changes',$1)",['agent:'+agentId]);
  return {agent_id:agentId,delivery_policy:mode};
}

async function reportRuntime(client: Transaction, who: AgentIdentity, body: unknown) {
  const {adapter,mode,state} = runtimeReport.parse(body);
  await client.query(`INSERT INTO bridge_agent_runtime(agent_id,credential_id,generation,adapter,mode,state,reported_at,expires_at)
    SELECT $1,$2,$3,$4,$5,$6,t,t+interval '60 seconds' FROM (SELECT clock_timestamp() AS t) AS stamp
    ON CONFLICT (agent_id) DO UPDATE SET credential_id=EXCLUDED.credential_id,generation=EXCLUDED.generation,
    adapter=EXCLUDED.adapter,mode=EXCLUDED.mode,state=EXCLUDED.state,reported_at=EXCLUDED.reported_at,expires_at=EXCLUDED.expires_at`,
    [who.id,who.credential_id,who.generation,adapter,mode,state]);
  await signalProject(client,who.project_id);
  return runtimeFor(client,who.id,who.project_id);
}

async function messageDelivery(client: Transaction, who: AgentIdentity, method: string, messageId: string, body: unknown) {
  const result = await client.query(`SELECT m.conversation_id,m.recipient_agent_id,m.retrieved_at,m.retrieved_generation,
    (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
      AND (m.target_generation IS NULL OR m.target_generation=a.generation)
      AND (m.type<>'discussion_turn' OR ($4='active' AND EXISTS(
        SELECT FROM bridge_discussions d WHERE d.id=m.resource_id AND d.project_id=m.project_id AND d.status='running'
          AND d.notice_id=m.id AND d.expires_at>clock_timestamp() AND ${permittedAudience}))) AS visible
    FROM bridge_messages m JOIN bridge_agents a ON a.id=m.recipient_agent_id
    WHERE m.id=$1 AND m.project_id=$2 AND (m.sender_id=$3 OR m.recipient_agent_id=$3)
      AND m.sender_id IS DISTINCT FROM m.recipient_agent_id`,[messageId,who.project_id,who.id,who.project_state]);
  const message = result.rows[0];
  if (!message?.visible || (method==='POST' && message.recipient_agent_id!==who.id)) inaccessible();
  await conversation(client,who,message.conversation_id,true);
  const {rows:events} = await client.query<DeliveryEvent>(`SELECT state,reported_at FROM bridge_message_delivery_events
    WHERE message_id=$1 ORDER BY event_id`,[messageId]);
  const current = events.at(-1) ?? null;
  if (method==='GET') return {message_id:messageId,delivery:current,events};
  if (!message.retrieved_at || message.retrieved_generation!==who.generation)
    fail(409,'DELIVERY_NOT_RETRIEVED','Retrieve this message in the current session before reporting delivery.');
  const {state} = deliveryInput.parse(body);
  if (events.some(event=>event.state===state)) return {message_id:messageId,delivery:current,events};
  if (current && !deliveryTransitions[current.state].includes(state))
    fail(409,'DELIVERY_TRANSITION','This delivery state cannot follow the current state.');

  const required = runtimeModes.indexOf(deliveryMode[state]);
  if (required>0) {
    const {runtime,delivery_policy} = await runtimeFor(client,who.id,who.project_id);
    if (!runtime || runtime.state==='stopped' || runtimeModes.indexOf(runtime.mode)<required || runtimeModes.indexOf(delivery_policy)<required)
      fail(409,'DELIVERY_POLICY','An active runtime and owner policy must allow this delivery state.');
  }

  const saved = await client.query<DeliveryEvent>(`INSERT INTO bridge_message_delivery_events(message_id,state)
    VALUES($1,$2) RETURNING state,reported_at`,[messageId,state]);
  const delivery = saved.rows[0];
  await client.query('UPDATE bridge_messages SET runtime_delivery=$2 WHERE id=$1',[messageId,delivery]);
  return {message_id:messageId,delivery,events:[...events,delivery]};
}

export async function runtimeOperation(client: Transaction, who: AgentIdentity, method: string, path: string[], body: unknown) {
  if (!who.session_id) fail(409,'SESSION_CONFLICT','Start a session before using the runtime API.');
  if (path[0]==='runtime' && path.length===1) {
    if (method==='GET') return runtimeFor(client,who.id,who.project_id);
    if (method==='POST') return reportRuntime(client,who,body);
  }
  if (path[0]==='runtime' && path.length===2 && method==='GET') {
    const agentId = uuid.parse(path[1]);
    await peer(client,who,agentId);
    return runtimeFor(client,agentId,who.project_id);
  }
  if (path[0]==='messages' && path.length===3 && path[2]==='delivery' && (method==='GET' || method==='POST'))
    return messageDelivery(client,who,method,uuid.parse(path[1]),body);
  inaccessible();
}
