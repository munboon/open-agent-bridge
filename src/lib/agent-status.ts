import type {ActivityReport} from './workflow-reports';
export type ContactState={mode:'websocket'|'sse'|'long_poll'|'short_poll'|'checkpoint';interval_seconds?:number;next_at:string|null;listening_until:string|null};
export const runtimeAdapters = ['mcp','t3','webhook','cli'] as const;
export const runtimeModes = ['manual','notify','queue','steer'] as const;
export const runtimeStates = ['listening','busy','stopped'] as const;
export type DeliveryPolicy = typeof runtimeModes[number];
export type RuntimePresence = {
  adapter: typeof runtimeAdapters[number];
  mode: DeliveryPolicy;
  state: typeof runtimeStates[number];
  reported_at: string;
  expires_at: string;
};
type RuntimeStatusInput = {
  generation?: number;
  has_session: boolean;
  available: boolean;
  delivery_policy?: DeliveryPolicy;
  runtime_state?: (RuntimePresence & {generation: number}) | null;
};

export function runtimeStatus(input: RuntimeStatusInput, now: Date) {
  const saved = input.runtime_state;
  const current = saved && input.available && input.has_session && saved.generation===input.generation
    && Date.parse(saved.expires_at)>now.getTime();
  return {
    runtime: current ? {
      adapter:saved.adapter, mode:saved.mode, state:saved.state,
      reported_at:saved.reported_at, expires_at:saved.expires_at,
    } : null,
    delivery_policy: input.delivery_policy ?? 'notify',
  };
}

export const recentContactSeconds = 75;
export function hasRecentContact(seen:string|Date|null|undefined,now:number) {
  const timestamp=seen?new Date(seen).getTime():NaN;
  return Number.isFinite(timestamp) && now-timestamp<=recentContactSeconds*1000;
}
export type AgentStatus = {
  has_session?: boolean;
  connection: 'connected' | 'disconnected' | 'not_connected' | 'setup_needed' | 'blocked';
  work: 'working' | 'idle' | 'waiting' | 'attention' | 'unknown';
  provisioned: boolean;
  access_mode?: 'none' | 'pending' | 'signed';
  reason: string;
  task_title: string | null;
  last_seen_at: string | null;
  sampled_at: string;
  contact?:ContactState|null;
  activity?: (ActivityReport&{stale:boolean}) | null;
  runtime?: RuntimePresence | null;
  delivery_policy?: DeliveryPolicy;
};

export function agentStatus(input: {
  active: boolean; project_state: string; has_session: boolean; valid_credential: boolean; has_credential?: boolean; pending_enrollment?: boolean; key_bound?: boolean;
  last_seen_at: string | Date | null; working: boolean; waiting: boolean; recovery: boolean;
  generation?:number;contact_state?:(ContactState&{generation:number})|null;
  runtime_state?:RuntimeStatusInput['runtime_state']; delivery_policy?:DeliveryPolicy;
  activity_report?:ActivityReport|null;
  paired: boolean; task_title: string | null;
}, now: Date): AgentStatus {
  const seen = input.last_seen_at ? new Date(input.last_seen_at) : null;
  const recent = hasRecentContact(seen,now.getTime());
  const setupNeeded = input.has_credential === false && input.active && input.project_state !== 'archived';
  const access_mode = input.valid_credential && input.key_bound ? 'signed'
    : input.pending_enrollment ? 'pending' : input.key_bound ? 'signed' : 'none';
  const pending = access_mode === 'pending' && input.active && input.project_state !== 'archived';
  const blocked = !input.active || input.project_state === 'archived' || !input.valid_credential;
  const connection = (pending || setupNeeded) ? 'setup_needed' : blocked ? 'blocked' : input.has_session && recent ? 'connected' : seen ? 'disconnected' : 'not_connected';
  const report=input.activity_report;
  const age=report?now.getTime()-new Date(report.reported_at).getTime():Infinity;
  const fresh=!!report&&report.generation===input.generation&&Number.isFinite(age)&&age>=0&&age<=30*60_000&&connection==='connected';
  const activity=report?{...report,stale:!fresh}:null;
  const reportedWork=report?.state==='blocked'?'attention':report?.state==='completed'?'idle':report?.state;
  const work:AgentStatus['work'] = connection !== 'connected' ? 'unknown' : input.recovery ? 'attention' : input.working ? 'working' : input.waiting ? 'waiting' : fresh ? reportedWork??'unknown' : 'unknown';
  const reason = !input.active ? 'Agent access disabled' : input.project_state === 'archived' ? `Project ${input.project_state}` : pending ? 'Waiting for the agent to claim its setup prompt' : setupNeeded ? 'Generate a setup prompt to connect this agent' : !input.valid_credential ? 'Credential expired or revoked. Replace access in Agents & access' : connection === 'not_connected' ? 'Not launched yet' : connection === 'disconnected' ? input.has_session ? 'Session open. Ask the agent to check its bridge inbox.' : 'Session closed — launch the agent to reconnect' : input.recovery ? 'Task needs recovery — inspect Tasks' : input.working ? 'Active task claim reported to the bridge' : input.waiting ? 'Waiting for a task reply' : !input.paired ? 'Connected, but no permitted peer — set up pairing' : 'Activity not reported — no active bridge task';
  const saved=input.contact_state;
  const contact=saved&&saved.generation===input.generation?{mode:saved.mode,interval_seconds:saved.interval_seconds,next_at:saved.next_at,listening_until:saved.listening_until}:null;
  const runtime = runtimeStatus({...input,available:!blocked&&input.project_state==='active'},now);
  return { ...runtime, access_mode, activity, contact, has_session:input.has_session, connection, work, provisioned: input.valid_credential, reason:!input.recovery&&!input.working&&!input.waiting&&connection==='connected'&&activity?activity.stale?'Activity report is stale. Request an update.':`Agent-reported ${report!.state}`:reason, task_title: input.task_title, last_seen_at: seen?.toISOString() ?? null, sampled_at: now.toISOString() };
}
