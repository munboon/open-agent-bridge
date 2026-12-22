import {hasRecentContact,type AgentStatus} from './agent-status';
export const contactModes={websocket:'WebSocket',sse:'SSE',long_poll:'Long polling',short_poll:'Short polling',checkpoint:'Work checkpoints'};
export function nextContact(status:AgentStatus|undefined,now:number,stale=false){
 if(stale)return 'Unavailable';
 const contact=status?.contact;
 if(!status||status.connection!=='connected'||!hasRecentContact(status.last_seen_at,now)||!contact)return 'Unknown';
 if(contact.listening_until&&Date.parse(contact.listening_until)>now)return 'Listening now';
 if(contact.mode==='checkpoint')return 'After current work step';
 if(contact.mode==='short_poll'&&contact.next_at){const seconds=Math.ceil((Date.parse(contact.next_at)-now)/1000);if(!Number.isFinite(seconds))return 'Unknown';return seconds>0?`In about ${seconds}s`:'Overdue';}
 return 'Unknown';
}
export function lastContact(value:string|null|undefined,now:number){
 if(!value)return 'Never';const seconds=Math.max(0,Math.floor((now-Date.parse(value))/1000));
 if(!Number.isFinite(seconds))return 'Unavailable';
 if(seconds<60)return `${seconds}s ago`;
 if(seconds<3600)return `${Math.floor(seconds/60)}m ago`;
 if(seconds<86400)return `${Math.floor(seconds/3600)}h ago`;
 return `${Math.floor(seconds/86400)}d ago`;
}

const connectionLabels = {connected:'Connected',disconnected:'Disconnected',not_connected:'Not launched',setup_needed:'Setup needed',blocked:'Access issue'};
export function connectionSignal(status?:AgentStatus) {
  if(!status)return {tone:'unknown',label:'Unavailable'};
  if(status.connection==='disconnected'&&status.has_session)return {tone:'waiting',label:'Session open · Not listening'};
  if(status.connection==='setup_needed'&&status.access_mode==='pending')return {tone:'waiting',label:'Waiting for registration'};
  return {tone:status.connection,label:connectionLabels[status.connection]};
}

export function agentReadiness(agent:{status?:AgentStatus}|undefined,stale:boolean,now=Date.now()) {
  if (stale || !agent?.status) return 'Status unavailable';
  const {status}=agent;
  if (status.connection==='setup_needed') return status.access_mode==='pending'?'Waiting for registration':'Setup needed';
  if (status.connection==='blocked') return 'Access blocked';
  if (status.connection!=='connected' || !hasRecentContact(status.last_seen_at,now)) return status.has_session?'Session open · Not listening':'Offline';
  const contact=nextContact(status,now);
  if (contact==='Listening now' && status.contact) return 'Listening · '+contactModes[status.contact.mode];
  if (status.contact?.mode==='checkpoint') return 'Checks at work checkpoints';
  if (status.contact?.mode==='short_poll') return contact==='Overdue'?'Check overdue':'Checks every '+(status.contact.interval_seconds??5)+'s';
  return 'Connected · Not listening';
}
