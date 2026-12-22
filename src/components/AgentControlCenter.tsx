'use client';

import {useState} from 'react';
import {AgentContact, useAgentClock} from './AgentContact';
import {AgentAvatar} from './AgentAvatar';
import {RuntimeDelivery} from './RuntimeDelivery';
import {Icon, Modal} from './ui';
import type {Snapshot} from './OwnerPortal';
import {agentValidity, credentialStatus, matchesAgentFilter} from '../lib/agent-dashboard';
import {promptTemplateNames} from '../lib/agent-instructions';
import {hasRecentContact, recentContactSeconds, type AgentStatus} from '../lib/agent-status';
import {agentReadiness, connectionSignal, lastContact, nextContact} from '../lib/agent-contact-labels';
import '../app/agent-overview.css';

const work = {working: 'Working', idle: 'Idle', waiting: 'Waiting', attention: 'Needs attention', unknown: 'Not reported'};
const columns = ['Agent', 'Connection', 'Work status', 'Work or next step', 'Contact', 'Access', 'Actions'];

type Props = {
  snapshot: Snapshot; stale: boolean; onAgents: () => void; onExtend: () => void;
  onRefresh: () => void; onMessage: (id: string) => void; onConfig: (id: string, replace?: boolean) => void; onManage: (id: string, action: 'revoke' | 'state') => void;
};

function currentStatus(status: AgentStatus, now: number): AgentStatus {
  if (status.connection === 'connected' && !hasRecentContact(status.last_seen_at, now)) {
    return {...status, connection: 'disconnected', work: 'unknown'};
  }
  return status;
}

function positionActions(panel: HTMLDivElement) {
  const anchor = panel.previousElementSibling?.getBoundingClientRect();
  if (!anchor) return;
  const {height, width} = panel.getBoundingClientRect();
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
  const below = anchor.bottom + 6;
  const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 6);
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

export function AgentControlCenter({snapshot, stale, onAgents, onExtend, onRefresh, onMessage, onConfig, onManage}: Props) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [deliveryAgentId, setDeliveryAgentId] = useState<string | null>(null);
  const now = useAgentClock(snapshot.agents[0]?.status);
  const rows = snapshot.agents.map(agent => ({
    agent,
    status: currentStatus(agent.status, now),
    validity: agentValidity(agent.id, snapshot.credentials, now),
    environment: snapshot.environments.find(item => item.id === agent.environment_id)?.name ?? 'Unknown environment',
  }));
  const deliveryAgent = rows.find(({agent}) => agent.id === deliveryAgentId);
  const needle = search.trim().toLowerCase();
  const visible = rows.filter(({agent, environment, status, validity}) =>
    `${agent.name} ${agent.prompt_template ?? agent.role} ${environment}`.toLowerCase().includes(needle)
    && (stale || matchesAgentFilter(status, filter, validity)));
  const setupOnly = !stale && snapshot.project.state === 'active' && rows.every(({agent,status}) =>
    agent.active && !agent.key_bound && agent.access_mode !== 'signed' && status.connection === 'setup_needed'
    && !status.task_title && !status.activity);
  const headings = setupOnly ? ['Agent', 'Connection', 'Next step', 'Actions'] : columns;
  const connected = rows.filter(({status}) => status.connection === 'connected').length;
  const working = rows.filter(({status}) => status.work === 'working').length;
  const waiting = rows.filter(({status}) => status.work === 'waiting' || status.work === 'attention').length;
  const expiring = stale ? [] : rows.filter(({agent, validity}) => agent.active && ['expiring', 'expired'].includes(validity.state));
  const expiredCount=expiring.filter(row=>row.validity.state==='expired').length;
  const upcomingCount=expiring.length-expiredCount;

  return <section className="agent-control-center agent-overview" aria-labelledby="agent-control-title">
    <header className="agent-overview-header">
      <h2 id="agent-control-title">Agents</h2>
      <div className="button-row">
        <button className="button button-outline" onClick={onAgents}>Manage agents</button>
        {rows.some(row => row.agent.key_bound || row.agent.access_mode === 'signed') &&
          <button className="button button-outline" onClick={onExtend}>Extend access</button>}
      </div>
    </header>
    <div className="agent-overview-toolbar">
      <div className="agent-overview-summary" aria-label="Agent summary">
        <strong>{rows.length} {rows.length === 1 ? 'agent' : 'agents'}</strong>
        {stale ? <span role="status">Updates unavailable</span> : <>
          <span className={`agent-signal signal-${connected ? 'connected' : 'unknown'}`}><i aria-hidden="true"/>{connected} connected</span>
          {working > 0 && <span>{working} reporting work</span>}
          {waiting > 0 && <span>{waiting} waiting / needs attention</span>}
        </>}
      </div>
      <div className="agent-overview-tools">
        <label className="agent-search"><span className="sr-only">Search agents or environments</span><Icon name="search"/><input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search agents"/></label>
        <label className="agent-filter"><span className="sr-only">Filter agents by status</span><Icon name="filter"/><select value={filter} disabled={stale} onChange={event => setFilter(event.target.value)}>
          <option value="all">All statuses</option><option value="connected">Connected</option><option value="offline">Not connected</option><option value="working">Working</option><option value="attention">Needs attention</option>
        </select></label>
        <button className="button button-outline icon-button" onClick={onRefresh} aria-label="Refresh agent status"><Icon name="refresh"/></button>
      </div>
    </div>

    {visible.length > 0 ? <table className={`agent-overview-table${setupOnly ? ' agent-overview-initial' : ''}`} role="table">
      <caption className="sr-only">Agent status. {visible.length} of {rows.length} agents shown.</caption>
      <thead role="rowgroup"><tr className="agent-overview-row" role="row">{headings.map(title => <th key={title} role="columnheader" scope="col">{title}</th>)}</tr></thead>
      {visible.map(({agent, environment, status, validity}) => {
        const signal = connectionSignal(stale ? undefined : status);
        const connection = stale ? 'unknown' : status.connection;
        const bridgeListener = nextContact(status, now, stale) === 'Listening now';
        const readiness = connection === 'connected'
          ? bridgeListener ? 'Bridge listener active' : agentReadiness({status}, false, now).replace('Connected · ', '')
          : null;
        const stopped = connection === 'connected' && status.runtime?.state === 'stopped' && Date.parse(status.runtime.expires_at) > now;
        const workState = stale ? 'unknown' : status.work;
        const {task_title: task, activity} = status;
        const isExpanded = !!expanded[agent.id];
        const registered = agent.key_bound || agent.access_mode === 'signed';
        const canStart = !stale && agent.active && snapshot.project.state === 'active' && !task && !activity;
        const needsSetup = canStart && !registered && connection === 'setup_needed';
        const waiting = needsSetup && agent.access_mode === 'pending';
        const deadline = waiting ? snapshot.credentials.find(c =>
          c.agent_id === agent.id && credentialStatus(c, now) === 'Waiting for registration')?.claim_before : null;
        const quickChat = canStart && registered && connection === 'connected' && agent.chat_visible !== false;
        const detailId = `agent-overview-details-${agent.id}`;
        const validityText = stale ? 'Unavailable' : validity.state === 'unlimited' ? 'Unlimited' : agent.access_mode === 'pending' ? 'Pending registration' : needsSetup ? 'Not issued' : validity.state === 'missing' ? 'No valid access' : validity.state === 'expired' ? 'Expired' : `${validity.days} ${validity.days === 1 ? 'day' : 'days'} left`;
        const access = <strong className={`agent-overview-access validity-${stale || needsSetup ? 'unknown' : validity.state}`}>{validityText}</strong>;
        const activityTitle = stale ? 'Status unavailable' : task ?? activity?.title ?? 'No reported task or activity';
        return <tbody key={agent.id} role="rowgroup">
          <tr className={`agent-overview-row${needsSetup ? ' agent-overview-new' : ''}`} role="row">
            <td className="agent-overview-identity" role="cell">
              <AgentAvatar appearance={agent.appearance} className="agent-overview-avatar"/>
              <div><strong>{agent.name}</strong><small>{environment} · {promptTemplateNames[(agent.prompt_template ?? agent.role) as keyof typeof promptTemplateNames] ?? 'Custom'}</small></div>
            </td>
            <td className="agent-overview-connection" role="cell">
              <span className={`agent-signal signal-${signal.tone}`}><i aria-hidden="true"/>{signal.label}</span>
              {readiness && <small>{readiness}</small>}
              {stopped && <small>Runtime adapter stopped</small>}
            </td>
            {!setupOnly && <td className="agent-overview-work" role="cell"><span className={`work-tag work-${workState}`}>{stale ? 'Unknown' : work[workState]}</span></td>}
            <td className="agent-overview-activity" role="cell">
              {waiting ? <span className="agent-overview-pending">
                {deadline ? <>Prompt expires at <time dateTime={deadline}>{new Date(deadline).toLocaleTimeString(undefined, {hour:'numeric',minute:'2-digit'})}</time></> : 'Paste the prompt into the agent’s chat.'}
              </span> : needsSetup ? <button type="button" className="button button-outline agent-overview-next"
                  aria-label={`Set up agent ${agent.name}`} onClick={() => onConfig(agent.id)}>Set up agent<Icon name="arrow"/></button>
              : quickChat ? <button type="button" className="button button-text agent-overview-next"
                  aria-label={`Message ${agent.name}`} onClick={() => onMessage(agent.id)}>Message<Icon name="arrow"/></button>
              : <strong>{activityTitle}</strong>}
              {!stale && task && <small>{connection === 'connected' ? 'Reported bridge task' : 'Last reported task'}</small>}
              {!stale && activity && !task && <>
                <small>Agent-reported {activity.state} · <time dateTime={activity.reported_at}>{new Date(activity.reported_at).toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'})}</time>{activity.stale && ' · stale'}</small>
                <details className="activity-detail"><summary>Work details{activity.stale && ' · stale'}</summary><p>{activity.summary}</p>{activity.communication && <p className="supporting">Reported communication via {activity.communication}</p>}<p className="supporting">Reported <time dateTime={activity.reported_at}>{new Date(activity.reported_at).toLocaleString()}</time></p></details>
              </>}
            </td>
            {!setupOnly && <td className="agent-overview-secondary" role="cell">{stale ? 'Unavailable' : status.last_seen_at
              ? <time dateTime={status.last_seen_at} title={new Date(status.last_seen_at).toLocaleString()}>{lastContact(status.last_seen_at, now)}</time>
              : 'Never'}</td>}
            {!setupOnly && <td className="agent-overview-secondary" role="cell">{access}</td>}
            <td className="agent-overview-actions" role="cell">
              <button type="button" className="button button-text agent-overview-detail-button" aria-expanded={isExpanded} aria-controls={detailId} aria-label={`${isExpanded ? 'Hide' : 'Show'} details for ${agent.name}`}
                onClick={() => setExpanded(previous => ({...previous, [agent.id]: !isExpanded}))}><span>{isExpanded ? 'Less' : 'Details'}</span><Icon name="chevron"/></button>
              <button type="button" className="icon-button agent-actions-trigger" aria-label={`Actions for ${agent.name}`} popoverTarget={`manage-${agent.id}`}>
                <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="currentColor"><circle cx="4" cy="10" r="1.7"/><circle cx="10" cy="10" r="1.7"/><circle cx="16" cy="10" r="1.7"/></svg>
              </button>
              <div id={`manage-${agent.id}`} popover="auto" className="control-manage-popover" onToggle={event => {if (event.newState === 'open') positionActions(event.currentTarget);}}>
                <button onClick={event => {event.currentTarget.parentElement?.hidePopover(); onMessage(agent.id);}}>Message agent</button>
                <button onClick={event => {event.currentTarget.parentElement?.hidePopover(); setDeliveryAgentId(agent.id);}}>Message delivery</button>
                <button disabled={!agent.active || snapshot.project.state !== 'active'} onClick={event => {event.currentTarget.parentElement?.hidePopover(); onConfig(agent.id);}}>{registered ? 'Reconnect' : waiting ? 'New prompt' : 'Set up agent'}</button>
                {registered && <button disabled={!agent.active || snapshot.project.state !== 'active'} onClick={event => {event.currentTarget.parentElement?.hidePopover(); onConfig(agent.id, true);}}>Replace access</button>}
                <button onClick={event => {event.currentTarget.parentElement?.hidePopover(); onManage(agent.id, 'state');}}>{agent.active ? 'Temporarily disable' : 'Enable agent'}</button>
                <button disabled={!snapshot.credentials.some(credential => credential.agent_id === agent.id && !credential.revoked_at)} onClick={event => {event.currentTarget.parentElement?.hidePopover(); onManage(agent.id, 'revoke');}}>Revoke access</button>
              </div>
            </td>
          </tr>
          <tr id={detailId} className="agent-overview-detail-row" role="row" hidden={!isExpanded}>
            <td role="cell" colSpan={headings.length}>{isExpanded && <div className="agent-overview-detail-grid">
              <div><h3>Contact</h3><AgentContact status={stopped ? {...status, runtime: null} : status} stale={stale}/></div>
              <div><h3>Access validity</h3>{access}{!stale && validity.expiry && <small>
                {validity.count > 1 ? 'Next expiry' : validity.state === 'expired' ? 'Expired' : 'Expires'} <time dateTime={validity.expiry}>{new Date(validity.expiry).toLocaleDateString(undefined, {day: 'numeric', month: 'short', year: 'numeric'})}</time>{validity.count > 1 && ` · ${validity.count} credentials`}
              </small>}</div>
              {!stale && connection !== 'connected' && <div><h3>Connection status</h3><p>{status.reason}</p>{agent.active && snapshot.project.state === 'active' && ['disconnected', 'not_connected', 'setup_needed'].includes(connection) && <button className="button button-text" onClick={() => onConfig(agent.id)}>Connection instructions</button>}</div>}
            </div>}</td>
          </tr>
        </tbody>;
      })}
    </table> : <div className="control-empty agent-overview-empty">
      <h3>{rows.length ? 'No matching agents' : 'No agents yet'}</h3>
      {rows.length > 0 ? <button className="button button-text" onClick={() => {setSearch(''); setFilter('all');}}>Clear filters</button> : <p>Add agents from Manage agents.</p>}
    </div>}

    {expiring.length > 0 && <div className="control-expiry-alert" role="status"><Icon name="shield"/><p>{expiring.length === 1
      ? <><strong>{expiring[0].agent.name}</strong>{expiring[0].validity.state === 'expired' ? ' access has expired.' : ` access expires in ${expiring[0].validity.days} ${expiring[0].validity.days === 1 ? 'day' : 'days'}.`}</>
      : <>{expiredCount>0&&<>Access has expired for <strong>{expiredCount} {expiredCount===1?'agent':'agents'}</strong>. </>}
        {upcomingCount>0&&<>Access expires within 14 days for <strong>{upcomingCount} {upcomingCount===1?'agent':'agents'}</strong>.</>}</>}</p><button className="button button-outline" onClick={onExtend}>Extend validity</button></div>}

    {rows.length > 0 && <details className="status-help agent-overview-help"><summary><Icon name="chevron"/>How agent status works</summary><p className="control-status-note">Connected means authenticated contact within {recentContactSeconds} seconds. A bridge listener retrieves messages. The local runtime controls when the agent can respond. Work reports become stale after 30 minutes, a session change, or loss of contact.</p></details>}
    {deliveryAgent && <Modal title={`Message delivery for ${deliveryAgent.agent.name}`} className="agent-setup-prompt" onClose={() => setDeliveryAgentId(null)}>
      <RuntimeDelivery key={deliveryAgent.agent.id} path={`/api/admin/projects/${snapshot.project.id}/agents/${deliveryAgent.agent.id}`} status={deliveryAgent.status} now={now} stale={stale} onSaved={onRefresh}/>
    </Modal>}
  </section>;
}
