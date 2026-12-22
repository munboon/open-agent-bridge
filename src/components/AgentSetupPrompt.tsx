'use client';

import {useEffect, useRef, useState} from 'react';
import {useAgentClock} from './AgentContact';
import {browserRequestKey} from '../lib/browser-request-key';
import {hasRecentContact,type AgentStatus} from '../lib/agent-status';
import {deliveryDuration} from '../lib/chat-threads';
import {api, APIProblem, Icon, Modal, Notice, problemText} from './ui';
import {useLiveRead,useProjectUpdates} from './useProjectUpdates';
import {RuntimeDelivery} from './RuntimeDelivery';
import '../app/agent-setup.css';

export type ChatTest = {
  id: string;
  state: 'pending' | 'replied' | 'expired';
  sent_at: string;
  retrieved_at: string | null;
  replied_at: string | null;
  elapsed_ms: number | null;
};
type Enrollment = {enrollment_id: string; prompt: string; expires_at: string; mcp_url?: string; replacement?: boolean; replaceFileKey?: boolean};
export type SetupPrompt = {
  projectId: string;
  agentId: string;
  agentName: string;
  generation: number;
} & (Enrollment | {mode: 'reconnect'});
type Registration = {status: 'pending' | 'claimed' | 'expired' | 'revoked'; registered_at: string | null};
type AgentConnection = {generation: number; has_session: boolean; status: AgentStatus; chat_test?: ChatTest | null};

export function AgentSetupPrompt({setup, mcpAddress, agent, stale, onClose, onRefresh, onConsume, onConversation, onReplace}: {
  setup: SetupPrompt;
  mcpAddress: string;
  agent?: AgentConnection;
  stale: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onConsume: (id:string) => void;
  onConversation: () => void;
  onReplace?: () => void;
}) {
  const enrollment = 'enrollment_id' in setup ? setup : null;
  const enrollmentId = enrollment?.enrollment_id;
  const expiresAt = enrollment?.expires_at;
  const path = `/api/admin/projects/${setup.projectId}/agents/${setup.agentId}`;
  const [status, setStatus] = useState<Registration['status']>(enrollment ? 'pending' : 'claimed');
  const [registeredAt, setRegisteredAt] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'blocked' | null>(null);
  const [submitted, setSubmitted] = useState<(ChatTest & {generation:number}) | null>(null);
  const [busy, setBusy] = useState(false);
  const [testError, setTestError] = useState('');
  const testRequest = useRef<string | null>(null);

  const now = useAgentClock(agent?.status);
  const pastDeadline = !!expiresAt && now>=Date.parse(expiresAt);
  const waiting = status === 'pending';
  const registered = status === 'claimed';
  const current = agent && (!enrollment || (agent.generation > setup.generation &&
    (!registeredAt || Date.parse(agent.status.sampled_at) >= Date.parse(registeredAt))));
  const connected = !stale && current && agent.has_session && agent.status.connection === 'connected' && hasRecentContact(agent.status.last_seen_at,now);
  const contact = connected ? agent.status.contact : null;
  const listening = contact?.listening_until && Date.parse(contact.listening_until) > now;
  const snapshotTest = current ? agent.chat_test : null;
  const local = submitted?.generation===agent?.generation ? submitted : null;
  const test = local && (!snapshotTest || Date.parse(snapshotTest.sent_at)<Date.parse(local.sent_at)
    || (local.id===snapshotTest.id && snapshotTest.state==='pending' && (local.state!=='pending'||local.retrieved_at))) ? local : snapshotTest;
  const pendingId = test?.state==='pending' ? test.id : null;
  const {revision} = useProjectUpdates(setup.projectId,waiting || !!pendingId || (registered&&!connected));
  // A registration and a connection are separate commits. A prompt can also
  // be cancelled in another tab. Recheck the exact enrollment after either.
  useLiveRead(JSON.stringify([path,enrollmentId,waiting,pastDeadline]),revision,async current=>{
    if(!waiting||!enrollmentId)return;
    try{
      const result=await api<Registration>(`${path}/enrollments/${enrollmentId}`);
      if(!current())return;
      setStatus(result.status==='pending'&&pastDeadline?'expired':result.status);
      setRegisteredAt(result.registered_at);
      setUnavailable(false);
    }catch{
      if(current()){
        setUnavailable(true);
        if(pastDeadline)setStatus('expired');
      }
    }
  });
  useEffect(()=>{
    if(!waiting&&enrollmentId)onConsume(enrollmentId);
  },[waiting,enrollmentId,onConsume]);
  useEffect(()=>{
    if(registered&&!connected)onRefresh();
  },[registered,connected,onRefresh]);
  useLiveRead(JSON.stringify([pendingId,agent?.generation,path]),revision,async current=>{
    const generation=agent?.generation;
    if (!pendingId || generation===undefined) return;
    await api<{chat_test:ChatTest|null}>(path+'/chat-test').then(({chat_test})=>{
      if (!current() || !chat_test || chat_test.id!==pendingId) return;
      setSubmitted({...chat_test,generation});
      if (chat_test.state!=='pending') onRefresh();
    }).catch(()=>{ /* The next event or project refresh will reconcile the test. */ });
  });

  const elapsed = test?.elapsed_ms ?? (test?.state === 'pending'
    ? Math.max(0, now - Date.parse(test.sent_at))
    : null);

  async function copy() {
    if (!enrollment || !waiting || pastDeadline) return;
    try {
      await navigator.clipboard.writeText(enrollment.prompt);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('blocked');
    }
  }

  async function testChat() {
    if (!connected || busy || test?.state === 'pending') return;
    setBusy(true);
    setTestError('');
    const key = testRequest.current ??= browserRequestKey();
    try {
      const result = await api<ChatTest | {chat_test: ChatTest}>(`${path}/chat-test`, {}, key);
      setSubmitted({...('chat_test' in result ? result.chat_test : result),generation:agent.generation});
      testRequest.current = null;
      onRefresh();
    } catch (error) {
      if (error instanceof APIProblem && error.status >= 400 && error.status < 500) testRequest.current = null;
      setTestError(problemText(error));
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const answered = test?.state==='replied';
  const title = registered && (connected || current && agent.has_session)
    ? `${setup.agentName} connection` : enrollment?.replacement ? `Replace access for ${setup.agentName}` : enrollment ? `Set up ${setup.agentName}` : `Reconnect ${setup.agentName}`;
  return <Modal title={title}
    onClose={onClose} className="agent-setup-prompt">
    {waiting && enrollment && !pastDeadline && <>
      <p role="status">{copyStatus==='copied'?'Copied. Paste into the intended agent.':enrollment.replacement?'Paste this one-time prompt into the replacement agent.':'Paste this one-time prompt into the agent on its own machine.'}</p>
      <p className="agent-setup-support">Keep this prompt private. It registers the agent with a signing key that stays on its machine.</p>
      <div className="agent-setup-actions">
        <button type="button" className="button button-primary" onClick={() => void copy()}><Icon name="copy"/>Copy setup prompt</button>
        <button type="button" className="button button-outline" aria-expanded={revealed} onClick={() => setRevealed(value => !value)}>{revealed ? 'Hide prompt' : 'Reveal prompt'}</button>
      </div>
      <div className="agent-setup-checkpoint" role="status">
        <strong>{unavailable ? 'Registration status unavailable' : 'Waiting for registration'}</strong>
        <span>Code expires at {new Date(enrollment.expires_at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})}.</span>
        {enrollment.replacement && <span>Current valid access continues until registration.</span>}
        {enrollment.replaceFileKey && <span>Registration will let the new installation set its file encryption key.</span>}
      </div>
      {copyStatus === 'blocked' && <Notice error>Clipboard access was blocked. {revealed ? 'Select and copy the prompt below.' : 'Reveal the prompt to copy it manually.'}</Notice>}
      {revealed && <label>Setup prompt<textarea value={enrollment.prompt} readOnly spellCheck={false} onFocus={event => event.currentTarget.select()}/></label>}
    </>}
    {waiting && pastDeadline && <p role="status">Checking registration…</p>}
    {!enrollment && !agent?.has_session && agent?.status.connection !== 'blocked' && <p>Open the agent and enter <code>Reconnect to bridge.</code> It can use its configured MCP tools or saved portable client.</p>}
    {registered && <>
      <div className="agent-setup-checkpoint" role="status">
        <strong>{enrollment?.replacement ? 'Replacement registered' : enrollment ? 'Registered' : 'Existing access'}</strong>
        <span>{stale ? 'Connection updates unavailable.' : connected
          ? contact?.mode === 'checkpoint' ? 'Connected · checks at checkpoints' : listening ? 'Listening for messages' : 'Connected'
          : current && agent.status.connection === 'blocked' ? agent.status.reason : current && agent.has_session ? 'Session open · Not listening' : 'Waiting for agent contact.'}</span>
        {(!test||(!connected&&test.state!=='pending'))&&!stale&&current&&agent.has_session&&agent.status.connection!=='blocked'&&<span>{listening
          ? 'Send the test while the agent is listening. It has two minutes to reply.'
          : 'Ask the agent to check its bridge inbox and stay available for a live chat test.'}</span>}
      </div>
      {test && <div className="agent-setup-checkpoint" role="status">
        {test.state!=='pending'&&<span>Last test · <time dateTime={test.sent_at}>{new Date(test.sent_at).toLocaleString([], {dateStyle:'medium',timeStyle:'short'})}</time></span>}
        <strong>{test.state === 'replied' ? 'Agent replied' : test.state === 'expired' ? 'Test expired without a reply' : 'Test pending'}</strong>
        <span>{test.retrieved_at ? `Client retrieved the test in ${deliveryDuration(Math.max(0,Date.parse(test.retrieved_at)-Date.parse(test.sent_at)))}.` : test.state==='expired'?'The client did not retrieve this test.':'Waiting for the client to retrieve the test.'}</span>
        {elapsed !== null && <span role="timer">{test.state==='replied'?`Reply received in ${deliveryDuration(elapsed)} total.`:`Waiting for a reply · ${Math.min(120,Math.floor(elapsed/1000))} s of 120 s`}</span>}
        {test.state==='pending'&&test.retrieved_at&&elapsed!==null&&elapsed>=10000&&<span>The client has the message. If the agent is idle, ask it to check its bridge inbox.</span>}
        {test.state==='expired' && <span>{test.retrieved_at?'Ask the agent to check its bridge inbox and run a new test.':'Start the agent listener or a foreground wait, then run a new test.'}</span>}
      </div>}
      {testError && <Notice error>{testError}</Notice>}
      <div className="agent-setup-actions">
        <button type="button" className={answered?'button button-outline':'button button-primary'} disabled={!connected || busy || test?.state === 'pending'} onClick={() => void testChat()}>{busy ? 'Sending test…' : test?.state==='pending'?'Awaiting reply':'Test live chat'}</button>
        <button type="button" className={answered?'button button-primary':'button button-outline'} onClick={onConversation}>Open conversation</button>
        {!enrollment && onReplace && <button type="button" className="button button-text" onClick={onReplace}>Replace access</button>}
      </div>
      <details className="agent-setup-disclosure">
        <summary>Message delivery</summary>
        <RuntimeDelivery path={path} status={current ? agent.status : undefined} now={now} stale={stale} onSaved={onRefresh}/>
      </details>
    </>}
    {!waiting && !registered && <Notice>This setup code {status === 'expired' ? 'expired' : 'was revoked'}. Close this dialog and generate a new prompt.</Notice>}
    <SharedMcpAddress address={enrollment?.mcp_url ?? mcpAddress}/>
  </Modal>;
}

export function SharedMcpAddress({address}: {address: string}) {
  const [copyStatus, setCopyStatus] = useState<'copied' | 'blocked' | null>(null);

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(address);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('blocked');
    }
  }

  return <details className="agent-setup-disclosure">
    <summary>Shared MCP address</summary>
    <div className="agent-setup-address">
      <label>MCP URL<textarea rows={2} value={address} readOnly spellCheck={false} autoCapitalize="none" onFocus={event => event.currentTarget.select()}/></label>
      <div className="agent-setup-actions">
        <button type="button" className="button button-outline" onClick={() => void copyAddress()}><Icon name="copy"/>Copy MCP URL</button>
      </div>
      <p className="agent-setup-support">Share this URL only with authorized operators. Each agent needs its own setup prompt and signs requests with a key on its machine.</p>
      <div role="status">{copyStatus === 'copied' ? 'MCP URL copied.' : copyStatus === 'blocked' ? 'Clipboard access was blocked. Select and copy the MCP URL above.' : null}</div>
    </div>
  </details>;
}
