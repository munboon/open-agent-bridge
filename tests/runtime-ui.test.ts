import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';
import {ProjectOverview} from '../src/components/ProjectOverview';
import type {Snapshot} from '../src/components/OwnerPortal';
import {AgentSetupPrompt, type SetupPrompt} from '../src/components/AgentSetupPrompt';
import {ChatDelivery} from '../src/components/ChatDelivery';
import {RuntimeDelivery, runtimeSummary} from '../src/components/RuntimeDelivery';
import type {AgentStatus, RuntimePresence} from '../src/lib/agent-status';
import type {ChatMessage} from '../src/lib/chat-threads';

const base = '2026-12-21T12:00:00Z';
const now = Date.parse(base);
const mcp: RuntimePresence = {adapter: 'mcp', mode: 'notify', state: 'listening', reported_at: base, expires_at: '2026-12-21T12:01:00Z'};
const status: AgentStatus = {
  connection: 'connected', work: 'unknown', provisioned: true, reason: '',
  task_title: null, last_seen_at: base, sampled_at: base,
  runtime: mcp,
};

function deliveryMarkup(agent: AgentStatus, options: {now?: number; stale?: boolean; path?: string} = {}) {
  return renderToStaticMarkup(createElement(RuntimeDelivery, {
    path: options.path ?? '/api/admin/projects/example/agents/example', status: agent,
    now: options.now ?? now, stale: options.stale ?? false, onSaved: () => {},
  }));
}

const agentIdentity = {projectId: 'project', agentId: 'agent', agentName: 'Writer', generation: 1};
function setupMarkup(setup: SetupPrompt) {
  return renderToStaticMarkup(createElement(AgentSetupPrompt, {
    setup, mcpAddress: 'https://bridge.example/mcp', stale: false,
    onClose: () => {}, onRefresh: () => {}, onConsume: () => {}, onConversation: () => {},
  }));
}

describe('first connection on the project overview', () => {
  function overview(mode:'none'|'pending'|'signed', options:{stale?:boolean;paused?:boolean;disabled?:boolean;hidden?:boolean;task?:string} = {}) {
    const signed = mode === 'signed';
    const noop = () => {};
    const snapshot: Snapshot = {
      project:{id:'project',name:'Garden',client_label:'Sample',state:options.paused ? 'paused' : 'active',created_at:base},
      environments:[{id:'garden',name:'Garden'}],
      agents:[{
        id:'writer',name:'Writer',environment_id:'garden',active:!options.disabled,chat_visible:!options.hidden,
        key_bound:signed,role:'development',has_session:signed,generation:1,last_seen_at:signed ? base : null,
        access_mode:mode,status:{...status,connection:signed ? 'connected' : 'setup_needed',task_title:options.task ?? null,
          access_mode:mode,provisioned:signed,has_session:signed,last_seen_at:signed ? base : null},
      }],
      credentials:mode === 'none' ? [] : [{id:'cred',agent_id:'writer',expires_at:null,created_at:base,
        claim_before:signed ? null : '2026-12-21T12:30:00Z',revoked_at:null}],
      tasks:[],audit:[],pairings:[],conversations:[],messages:[],
    };
    return renderToStaticMarkup(createElement(ProjectOverview, {snapshot,stale:!!options.stale,
      onMessage:noop,onAgents:noop,onTasks:noop,onAudit:noop,onEnvironment:noop,onSettings:noop,
      onExtend:noop,onRefresh:noop,onConfig:noop,onManage:noop}));
  }

  it('shows the setup action without empty work counts and replaces it with the prompt deadline', () => {
    const fresh=overview('none');
    expect(fresh).toContain('Connect your first agent');
    expect(fresh).toContain('aria-label="Set up agent Writer"');
    expect(fresh).not.toContain('No reported task or activity');
    expect(fresh).not.toContain('0 recent tasks');
    expect(fresh).not.toContain('Extend access');
    expect(fresh).toContain('Next step');
    expect(fresh).not.toContain('Not reported');
    expect(fresh).not.toContain('No valid access');
    const pending=overview('pending');
    expect(pending).toContain('Prompt expires at');
    expect(pending).not.toContain('aria-label="Set up agent Writer"');
    expect(pending).toContain('New prompt');
  });

  it('offers chat for connected agents and keeps reported work visible', () => {
    expect(overview('signed')).toContain('aria-label="Message Writer"');
    expect(overview('signed',{hidden:true})).not.toContain('aria-label="Message Writer"');
    const reporting=overview('signed',{task:'Check irrigation'});
    expect(reporting).toContain('Check irrigation');
    expect(reporting).not.toContain('aria-label="Message Writer"');
  });

  it.each([{stale:true},{paused:true},{disabled:true}])('withholds row shortcuts when unavailable %o', options => {
    expect(overview('none',options)).not.toContain('aria-label="Set up agent Writer"');
    expect(overview('signed',options)).not.toContain('aria-label="Message Writer"');
  });
});

describe('signed setup in the portal', () => {
  it('keeps the one-time prompt hidden and limits the MCP URL guidance to authorized operators', () => {
    const markup = setupMarkup({...agentIdentity, enrollment_id: 'enrollment', expires_at: '2999-01-01T00:00:00Z', prompt: 'Test prompt body'});
    expect(markup).toContain('Copy setup prompt');
    expect(markup).toContain('Reveal prompt');
    expect(markup).toContain('Keep this prompt private.');
    expect(markup).toContain('<details class="agent-setup-disclosure"><summary>Shared MCP address</summary>');
    expect(markup).toContain('>https://bridge.example/mcp</textarea>');
    expect(markup).toContain('readOnly=""');
    expect(markup).toContain('Copy MCP URL');
    expect(markup).toContain('Share this URL only with authorized operators.');
    expect(markup).toContain('Each agent needs its own setup prompt and signs requests with a key on its machine.');
    expect(markup.indexOf('Copy setup prompt')).toBeLessThan(markup.indexOf('Copy MCP URL'));
    expect(markup).not.toContain('Test prompt body');
    expect(markup).not.toContain('<select');
  });

  it('reconnects using the saved MCP or portable setup without generating a new prompt', () => {
    const markup = setupMarkup({...agentIdentity, mode: 'reconnect'});
    expect(markup).toContain('Reconnect to bridge.');
    expect(markup).toContain('configured MCP tools or saved portable client');
    expect(markup).toContain('Test live chat');
    expect(markup).toContain('Copy MCP URL');
    expect(markup).not.toContain('Copy setup prompt');
  });

  it('uses the canonical MCP URL when enrollment supplies one', () => {
    const markup = setupMarkup({...agentIdentity, enrollment_id: 'enrollment', expires_at: '2999-01-01T00:00:00Z',
      prompt: 'Private prompt body', mcp_url: 'https://canonical.example/mcp'});
    expect(markup).toContain('>https://canonical.example/mcp</textarea>');
    expect(markup).not.toContain('https://bridge.example/mcp');
    expect(markup).not.toContain('Private prompt body');
  });
});

describe('runtime delivery in the portal', () => {
  it('shows runtime status only while the current report is available', () => {
    expect(runtimeSummary(status, now, false)).toBe('MCP adapter · Listening · Notify only');
    expect(runtimeSummary(status, now + 60000, false)).toBe('Runtime report expired');
    expect(runtimeSummary({...status, connection: 'disconnected'}, now, false)).toBe('Runtime status unavailable');
    expect(runtimeSummary(status, now, true)).toBeNull();
    expect(runtimeSummary({...status, runtime: null}, now, false)).toBeNull();
    expect(runtimeSummary({...status, runtime: {...mcp, adapter: 't3', mode: 'queue', state: 'stopped'}}, now, false)).toBe('T3 adapter · Stopped');
  });

  it('defaults to notify without granting queue or steer', () => {
    const markup = deliveryMarkup({...status, runtime: null});
    expect(markup).toContain('<option value="notify" selected="">Notify only</option>');
    expect(markup).toContain('No current runtime report');
    expect(markup).toContain('The local operator must enable a compatible adapter.');
    expect(markup).toContain('disabled="">Save delivery mode');
  });

  it('distinguishes a saved wake allowance from a notification-only adapter', () => {
    const markup = deliveryMarkup({...status, delivery_policy: 'queue'});
    expect(markup).toContain('Saved delivery mode</strong> Wake an idle session');
    expect(markup).toContain('Idle wake is unavailable. The local adapter supports notifications only.');
    expect(markup).toContain('disabled="">Save delivery mode');
  });

  it('distinguishes idle wake from active-turn delivery and shows a matching adapter report', () => {
    const agent: AgentStatus = {...status, delivery_policy: 'steer', runtime: {...mcp, adapter: 't3', mode: 'queue'}};
    expect(deliveryMarkup(agent)).toContain('The local adapter reports idle wake only.');
    expect(deliveryMarkup({...agent, runtime: {...mcp, adapter: 't3', mode: 'steer'}})).toContain('The local adapter reports support for active-turn delivery.');
  });

  it('keeps closed, pending, blocked, stopped, stale, and expired states explicit', () => {
    const agent: AgentStatus = {...status, delivery_policy: 'queue', runtime: {...mcp, adapter: 't3', mode: 'queue'}};
    expect(deliveryMarkup({...agent, has_session: false})).toContain('Idle wake needs an open agent session.');
    expect(deliveryMarkup({...agent, connection: 'setup_needed', access_mode: 'pending'})).toContain('Idle wake needs a registered, open agent session.');
    expect(deliveryMarkup({...agent, connection: 'blocked'})).toContain('Idle wake is unavailable while access is blocked.');
    expect(deliveryMarkup({...agent, runtime: {...mcp, adapter: 't3', mode: 'queue', state: 'stopped'}})).toContain('Idle wake is unavailable because the local adapter stopped.');
    expect(deliveryMarkup(agent, {stale: true})).toContain('Idle wake is unconfirmed while status updates are unavailable.');
    expect(deliveryMarkup(agent, {now: now + 60000})).toContain('Idle wake is unconfirmed. A compatible local adapter needs to report from this session.');
  });

  it('offers collapsed, copyable local instructions without embedding connection data', () => {
    const markup = deliveryMarkup({...status, delivery_policy: 'steer', reason: 'private-status-fixture'}, {path: '/private-path-fixture'});
    expect(markup).toContain('<details class="agent-setup-disclosure runtime-local-instructions">');
    expect(markup).toContain('>Copy instructions</button>');
    const prompt = markup.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
    expect(prompt).toContain('The owner saved Notify during an active turn.');
    expect(prompt).toContain('read_guide with {&quot;topic&quot;:&quot;notifications&quot;}');
    expect(prompt).toContain('bridge://agent/inbox');
    expect(prompt).toContain('wait &lt;config&gt; 90');
    expect(prompt).toContain('Keep startup manual');
    expect(prompt).not.toContain('private-status-fixture');
    expect(prompt).not.toContain('/private-path-fixture');
  });

  it('shows a runtime action alongside retrieval without marking the message replied', () => {
    const message: ChatMessage = {
      id: 'message', sender_id: null, author_type: 'owner', recipient_agent_id: 'agent',
      conversation_id: 'conversation', sequence: '1', type: 'note', body: '',
      created_at: base, acknowledged_at: null, retrieved_at: base, expects_reply: true,
      runtime_delivery: {state: 'steered', reported_at: base},
    };
    const markup = renderToStaticMarkup(createElement(ChatDelivery, {message, latest: true, now}));
    expect(markup).toContain('Retrieved');
    expect(markup).toContain('Reply requested');
    expect(markup).toContain('Adapter notified the active turn');
    expect(markup).not.toContain('Replied');
  });
});
