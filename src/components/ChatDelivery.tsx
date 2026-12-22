'use client';

import {useRef, useState} from 'react';
import {browserRequestKey} from '../lib/browser-request-key';
import {agentReadiness,nextContact} from '../lib/agent-contact-labels';
import {hasRecentContact} from '../lib/agent-status';
import {deliveryDuration,messageDelivery,type ChatAgent,type ChatMessage} from '../lib/chat-threads';
import {api,APIProblem,problemText,Icon} from './ui';
import {runtimeSummary} from './RuntimeDelivery';

const runtimeDeliveryLabels = {
  notified: 'Adapter sent a notification',
  queued: 'Adapter queued a turn',
  started: 'Adapter started a turn',
  steered: 'Adapter notified the active turn',
  blocked: 'Adapter action blocked',
  failed: 'Adapter action failed',
};

export function ChatDelivery({message,generation,latest,now}:{message:ChatMessage;generation?:number;latest:boolean;now:number}) {
  const {label,duration,hint}=messageDelivery(message,now,generation);
  const retrieved=message.retrieved_at && message.replied_at && deliveryDuration(Date.parse(message.retrieved_at)-Date.parse(message.created_at));
  const pending=latest&&message.expects_reply&&['Sent','Retrieved','Acknowledged'].includes(label);
  const runtime=message.runtime_delivery;
  return <span className={'chat-delivery'+(message.replied_at?' has-reply':'')}>
    {retrieved&&<span>Retrieved in {retrieved}</span>}
    <span className="chat-delivery-receipt" title={hint}><Icon name="check"/>{label}{duration&&' in '+duration}</span>
    {pending&&<span>Reply requested</span>}
    {runtime&&<time className="chat-runtime-receipt" dateTime={runtime.reported_at} title={new Date(runtime.reported_at).toLocaleString()}>{runtimeDeliveryLabels[runtime.state]}</time>}
  </span>;
}

export function ChatStatus({agent,projectId,stale,onSent,pending,now,onAccess}:{
  agent:ChatAgent;projectId:string;stale:boolean;onSent:(conversation:string)=>void;pending:boolean;now:number;onAccess?:(agentId:string)=>void;
}) {
  const [sending,setSending]=useState(false);
  const [error,setError]=useState('');
  const key=useRef<string|null>(null);
  const readiness=agentReadiness(agent,stale,now);
  const connected=!stale && agent.status?.connection==='connected' && hasRecentContact(agent.status.last_seen_at,now);
  const runtime=runtimeSummary(agent.status,now,stale);
  const blocked=agent.status?.connection==='blocked';
  const action=blocked?'Manage access':agent.status?.has_session?'Check connection':agent.status?.connection==='setup_needed'
    ?agent.status.access_mode==='pending'?'New prompt':'Set up agent':'Reconnect';
  async function test() {
    if (!connected || sending || pending) return;
    setSending(true);
    setError('');
    try {
      const {chat_test}=await api<{chat_test:{conversation_id:string}}>(`/api/admin/projects/${projectId}/agents/${agent.id}/chat-test`,{},key.current??=browserRequestKey());
      key.current=null;
      onSent(chat_test.conversation_id);
    } catch(e) {
      if (e instanceof APIProblem && e.status>=400 && e.status<500) key.current=null;
      setError(problemText(e));
    } finally {setSending(false);}
  }
  return <div className="chat-status">
    <span role="status" className="chat-readiness" data-listening={connected&&nextContact(agent.status,now)==='Listening now'}>
      {readiness}{readiness==='Offline'&&' · Messages wait on the bridge'}
      {runtime&&<small className="chat-runtime-status">{runtime}</small>}
    </span>
    {onAccess&&!connected&&!stale&&agent.status&&<button type="button" className="button button-text" onClick={()=>onAccess(agent.id)}>{action}</button>}
    {connected && <button className="button button-text" type="button" disabled={sending || pending} onClick={()=>void test()}>{pending?'Awaiting test reply':sending?'Sending test…':'Test live chat'}</button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
