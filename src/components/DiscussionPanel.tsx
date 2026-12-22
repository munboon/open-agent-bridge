'use client';

import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {browserRequestKey} from '../lib/browser-request-key';
import type {ChatAgent} from '../lib/chat-threads';
import {useAgentClock} from './AgentContact';
import {agentReadiness,nextContact} from '../lib/agent-contact-labels';
import {useLiveRead} from './useProjectUpdates';
import {AgentAvatar} from './AgentAvatar';
import {api, problemText} from './ui';

type Mode = 'discussion' | 'review' | 'coordination';
type Action = 'pause' | 'resume' | 'stop';
type Room = {
  id: string;
  objective: string;
  participants: string[];
  mode: Mode;
  max_turns: number;
  turn_count: number;
  skipped_turns: number;
  created_at: string;
  expires_at: string;
  status: 'running' | 'paused' | 'stopped' | 'completed' | 'limit_reached' | 'expired';
  waiting_for: string | null;
};
type Detail = Room & {turns: {turn_number: number; author_id: string; body: string; created_at: string}[]};
type Props = {
  projectId: string;
  agents: ChatAgent[];
  pairings: {agent_a: string; agent_b: string}[];
  revision: number;
  stale: boolean;
};

const modes = {discussion: 'Discussion', review: 'Review', coordination: 'Coordination'};
const statuses = {running: 'Running', paused: 'Paused', stopped: 'Stopped', completed: 'Completed', limit_reached: 'Turn limit reached', expired: 'Expired'};
const controls = {pause: 'Pause', resume: 'Resume', stop: 'Stop'};
const isOpen = (room?: Room) => room?.status === 'running' || room?.status === 'paused';

export function DiscussionPanel(props: Props) {
  return <ProjectDiscussions key={props.projectId} {...props} />;
}

function ProjectDiscussions({projectId, agents, pairings, revision, stale}: Props) {
  const path = `/api/admin/projects/${encodeURIComponent(projectId)}/discussions`;
  const [rooms, setRooms] = useState<Room[]>();
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [participants, setParticipants] = useState<string[]>([]);
  const [objective, setObjective] = useState('');
  const [mode, setMode] = useState<Mode>('discussion');
  const [maxTurns, setMaxTurns] = useState('12');
  const [duration, setDuration] = useState('15');
  const now = useAgentClock(agents[0]?.status);
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [busy, setBusy] = useState(false);
  const [following, setFollowing] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const opened = useRef(false);
  const readVersion = useRef(0);
  const writing = useRef(false);
  const pendingKeys = useRef(new Map<string, string>());
  const transcript = useRef<HTMLDivElement>(null);
  const room = detail?.id === selected ? detail : rooms?.find(item => item.id === selected);
  const turns = detail?.id === selected ? detail.turns : undefined;
  // A newly created room can be a fraction of a second ahead of the shared clock.
  const remaining = room && now ? Math.max(0, Math.min(
    Math.round((Date.parse(room.expires_at) - Date.parse(room.created_at)) / 1000),
    Math.ceil((Date.parse(room.expires_at) - now) / 1000),
  )) : null;
  const due = isOpen(room) && remaining === 0;
  const name = (id: string) => agents.find(agent => agent.id === id)?.name ?? id;
  const readiness = (id:string) => agentReadiness(agents.find(agent=>agent.id===id),stale,now);
  const notListening = participants.filter(id=>nextContact(agents.find(a=>a.id===id)?.status,now,stale)!=='Listening now');
  const available = agents.filter(agent => !('active' in agent) || agent.active !== false);
  const paired = (a: string, b: string) => pairings.some(pair =>
    (pair.agent_a === a && pair.agent_b === b) || (pair.agent_a === b && pair.agent_b === a));
  const missingPair = participants.flatMap((a, index) =>
    participants.slice(index + 1).filter(b => !paired(a, b)).map(b => [a, b]))[0];
  const unavailable = participants.find(id => !available.some(agent => agent.id === id));

  useLiveRead(JSON.stringify([path,selected,stale,due,refresh,busy]),revision,async(current)=>{
    if (busy) return;
    const version = ++readVersion.current;

    const requests = [
      api<{discussions: Room[]}>(path).then(result => {
        if (!current() || version !== readVersion.current) return;
        setRooms(result.discussions);
        if (!opened.current) {
          opened.current=true;
          if (result.discussions.length && !objective && !participants.length) setSelected(result.discussions[0].id);
        }
      }),
    ];
    if (selected) {
      requests.push(api<Detail>(`${path}/${encodeURIComponent(selected)}`).then(result => {
        if (current() && version === readVersion.current) setDetail(result);
      }));
    }
    const results=await Promise.allSettled(requests);
    if (!current() || version !== readVersion.current) return;
    const failure = results.find(result => result.status === 'rejected');
    setReadError(failure ? problemText(failure.reason) : '');
  });
  useEffect(()=>{
    if(!due||busy)return;
    const timer=window.setTimeout(()=>setRefresh(value=>value+1),5000);
    return ()=>window.clearTimeout(timer);
  },[due,busy,selected,refresh]);

  useLayoutEffect(() => {
    const element=transcript.current;
    if (!following || !element) return;
    const scroll=()=>{element.scrollTop=element.scrollHeight;};
    scroll();
    const observer=new ResizeObserver(scroll);
    observer.observe(element);
    return ()=>observer.disconnect();
  }, [selected, turns, following]);

  function select(id: string) {
    if (id === selected) return;
    readVersion.current++;
    setSelected(id);
    setExpanded(false);
    setDetail(undefined);
    setFollowing(true);
    setWriteError('');
  }

  async function write(url: string, body: object, create = false) {
    if (writing.current) return;
    writing.current = true;
    readVersion.current++;
    setBusy(true);
    setWriteError('');
    const operation = JSON.stringify([url, body]);
    const key = pendingKeys.current.get(operation) ?? browserRequestKey();
    pendingKeys.current.set(operation, key);
    try {
      const result = await api<Room>(url, body, key);
      pendingKeys.current.delete(operation);
      if (create) {
        select(result.id);
        setObjective('');
        setParticipants([]);
      } else {
        setDetail(current => current?.id === result.id ? {...current, ...result} : current);
      }
      setRooms(current => [result, ...(current ?? []).filter(item => item.id !== result.id)]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)));
    } catch (error) {
      setWriteError(problemText(error));
    } finally {
      writing.current = false;
      setBusy(false);
      setRefresh(value => value + 1);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (participants.length < 2 || missingPair || unavailable || !objective.trim()) return;
    void write(path, {participants, objective: objective.trim(), mode, max_turns: Number(maxTurns), duration_minutes: Number(duration)}, true);
  }

  return <section className="discussion-panel" aria-label="Group discussions">
    <header className="discussion-header">
      <h2>Group discussions</h2>
      {selected && <button className="button button-text" type="button" onClick={() => select('')} disabled={busy}>New discussion</button>}
      {!!rooms?.length && <label className="discussion-picker"><span className="sr-only">Recent discussions</span>
        <select aria-label="Recent discussions" value={selected} onChange={event => select(event.target.value)} disabled={busy}>
          <option value="">Choose a recent discussion</option>
          {room && !rooms?.some(item => item.id === room.id) &&
            <option value={room.id}>{room.objective}</option>}
          {selected && !room && <option value={selected}>Selected discussion</option>}
          {rooms?.map(item => <option key={item.id} value={item.id}>{statuses[item.status]} · {item.objective.length>75?item.objective.slice(0,74)+'…':item.objective}</option>)}
        </select>
      </label>}
      {stale && <p role="status">Live updates are disconnected. <button type="button" onClick={() => setRefresh(value => value + 1)}>Refresh</button></p>}
      {readError && <p role="alert">{readError} <button type="button" onClick={() => setRefresh(value => value + 1)}>Retry refresh</button></p>}
      {writeError && <p role="alert">{writeError}</p>}
    </header>
    {!selected ? <form className="discussion-form discussion-scroll" onSubmit={create}>
      <fieldset disabled={busy} onChange={()=>{opened.current=true;}}>
        <label>Objective
          <textarea required maxLength={2000} rows={4} value={objective} onChange={event => setObjective(event.target.value)} />
        </label>
        <fieldset className="discussion-participants">
          <legend>Participants ({participants.length}/8)</legend>
          <p>Select 2 to 8 agents. Every pair needs an enabled connection. Agents take turns in the order shown.</p>
          {participants.length > 0 && <ol>
            {participants.map((id, index) => <li key={id}>
              <span>{name(id)}</span> <small>{readiness(id)}</small>
              <button type="button" className="button button-outline" aria-label={`Move ${name(id)} earlier`} disabled={index === 0} onClick={() => setParticipants(current => {
                const ordered = [...current];
                [ordered[index - 1], ordered[index]] = [ordered[index], ordered[index - 1]];
                return ordered;
              })}>Move up</button>
              <button type="button" className="button button-outline" aria-label={`Remove ${name(id)}`} onClick={() => setParticipants(current => current.filter(item => item !== id))}>Remove</button>
            </li>)}
          </ol>}
          <label>Add an agent
            <select aria-label="Add an agent" value="" disabled={participants.length >= 8} onChange={event => {
              if (event.target.value) setParticipants([...participants, event.target.value]);
            }}>
              <option value="">Choose an agent</option>
              {available.filter(agent => !participants.includes(agent.id)).map(agent =>
                <option key={agent.id} value={agent.id}>{agent.name} · {agentReadiness(agent,stale,now)}</option>)}
            </select>
          </label>
          {unavailable && <p role="status">{name(unavailable)} is no longer available.</p>}
          {missingPair && <p role="status">Enable the connection between {name(missingPair[0])} and {name(missingPair[1])}.</p>}
        </fieldset>
        <div className="discussion-limits">
          <label>Mode
            <select aria-label="Mode" value={mode} onChange={event => setMode(event.target.value as Mode)}>
              {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>Turn limit
            <input type="number" required min={2} max={50} value={maxTurns} onChange={event => setMaxTurns(event.target.value)} />
          </label>
          <label>Minutes
            <input type="number" required min={1} max={60} value={duration} onChange={event => setDuration(event.target.value)} />
          </label>
        </div>
        {notListening.length>0?<p role="status" className="discussion-check">
          No active listener reported for {notListening.map(name).join(', ')}. Start a listener or foreground wait. You can skip a turn if someone is unavailable.
        </p>:<p>Agents take turns until they finish or reach a limit. Their existing permissions apply.</p>}
        <button type="submit" className="button button-primary" disabled={participants.length < 2 || !!missingPair || !!unavailable || !objective.trim()}>
          {busy ? 'Starting…' : 'Start discussion'}
        </button>
      </fieldset>
    </form> : room ? <>
      <div className="discussion-room" key={room.id}>
        <p className="discussion-meta">
          <strong>{statuses[room.status]}</strong>
          <span>{modes[room.mode]}</span>
          <span>{room.turn_count} of {room.max_turns} turns</span>
          {room.skipped_turns>0&&<span>{room.skipped_turns} skipped</span>}
          {isOpen(room) && remaining !== null && <span>{due ? 'Time limit reached' : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} left`}</span>}
        </p>
        <div className="discussion-objective">
          <h3>{!expanded&&room.objective.length>125?room.objective.slice(0,124)+'…':room.objective}</h3>
          {room.objective.length>125 && <button aria-expanded={expanded} type="button" className="button button-text" onClick={()=>setExpanded(!expanded)}>{expanded?'Show less':'Full objective'}</button>}
        </div>
        <p className="discussion-roster">{room.participants.map(name).join(', ')}</p>
        {room.status === 'running' && !due && room.waiting_for && <p role="status" className="discussion-meta"><strong>Waiting for {name(room.waiting_for)}</strong><span>{readiness(room.waiting_for)}</span></p>}
        {isOpen(room) && !due && <div className="discussion-controls">
          {room.status==='running'&&<button className="button button-outline" type="button" disabled={busy||stale||!!readError}
            onClick={()=>void write(`${path}/${encodeURIComponent(room.id)}/control`,{action:'skip',expected_step:room.turn_count+room.skipped_turns})}>Skip turn</button>}
          {([room.status === 'paused' ? 'resume' : 'pause', 'stop'] as const).map(action =>
            <button key={action} className="button button-outline" type="button" disabled={busy}
              onClick={() => void write(`${path}/${encodeURIComponent(room.id)}/control`, {action})}>{controls[action]}</button>)}
        </div>}
      </div>
      <div className="discussion-scroll discussion-transcript" ref={transcript} tabIndex={0} role="region" aria-label="Discussion transcript"
        onScroll={event => {
          const element = event.currentTarget;
          setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight <= 28);
        }}>
        {!turns && <p>{readError ? 'Transcript unavailable.' : 'Loading transcript…'}</p>}
        {turns?.length === 0 && <p>No turns yet.</p>}
        {turns?.map(turn => <article key={turn.turn_number}>
          <div className="discussion-meta">
            <AgentAvatar appearance={agents.find(a=>a.id===turn.author_id)?.appearance} className="discussion-avatar"/>
            <strong>{name(turn.author_id)}</strong>
            <span>Turn {turn.turn_number}</span>
            <time dateTime={turn.created_at}>{new Date(turn.created_at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})}</time>
          </div>
          <p>{turn.body}</p>
        </article>)}
      </div>
      {!following && <button className="button button-outline discussion-follow" type="button" onClick={() => setFollowing(true)}>Jump to latest turn</button>}
    </> : <p className="discussion-room">{readError ? 'Discussion unavailable.' : 'Loading discussion…'}</p>}
  </section>;
}
