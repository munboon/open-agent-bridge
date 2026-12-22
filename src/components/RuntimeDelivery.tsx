'use client';

import {useEffect, useId, useState} from 'react';
import {hasRecentContact, runtimeModes, type AgentStatus, type DeliveryPolicy} from '../lib/agent-status';
import {api, Icon, Notice, problemText} from './ui';
import '../app/agent-setup.css';

const policies = {
  manual: {
    label: 'Manual checks',
    description: 'Messages wait on the bridge. Ask the agent to check its inbox when it is ready.',
  },
  notify: {
    label: 'Notify only',
    description: 'A supported adapter can show a local notification. The operator decides when the agent checks its inbox.',
  },
  queue: {
    label: 'Wake an idle session',
    description: 'A supported adapter can start a turn in an open, idle session and tell the agent to check its bridge inbox.',
    consent: 'Allow the adapter to start a turn in an open, idle session.',
  },
  steer: {
    label: 'Notify during an active turn',
    description: 'A supported adapter can wake an open, idle session or interrupt an active turn with a notification to check the bridge inbox. An active turn continues without restarting.',
    consent: 'Allow the adapter to start an idle turn and interrupt an active turn with a bridge notification.',
  },
} satisfies Record<DeliveryPolicy, {label: string; description: string; consent?: string}>;

const adapterNames = {mcp: 'MCP', t3: 'T3', webhook: 'Webhook', cli: 'CLI'};
const stateNames = {listening: 'Listening', busy: 'Busy', stopped: 'Stopped'};

export function runtimeSummary(status: AgentStatus | undefined, now: number, stale: boolean) {
  if (stale || !status?.runtime) return null;
  const {adapter, state, mode, expires_at} = status.runtime;
  if (!(Date.parse(expires_at) > now)) return 'Runtime report expired';
  if (status.connection !== 'connected' || !hasRecentContact(status.last_seen_at, now)) return 'Runtime status unavailable';
  if (state === 'stopped') return `${adapterNames[adapter]} adapter · Stopped`;
  return `${adapterNames[adapter]} adapter · ${stateNames[state]} · ${policies[mode].label}`;
}

function deliveryReadiness(policy: DeliveryPolicy, status: AgentStatus | undefined, now: number, stale: boolean) {
  if (policy !== 'queue' && policy !== 'steer') return null;
  const action = policy === 'steer' ? 'Active-turn delivery' : 'Idle wake';
  if (stale) return `${action} is unconfirmed while status updates are unavailable.`;
  if (status?.connection === 'blocked') return `${action} is unavailable while access is blocked.`;
  if (status?.connection === 'setup_needed') return `${action} needs a registered, open agent session.`;
  if (status?.has_session === false || status?.connection === 'not_connected') return `${action} needs an open agent session. Launch the agent manually.`;
  const runtime = status?.runtime;
  if (!runtime || !(Date.parse(runtime.expires_at) > now) || status?.connection !== 'connected' || !hasRecentContact(status.last_seen_at, now)) {
    return `${action} is unconfirmed. A compatible local adapter needs to report from this session.`;
  }
  if (runtime.state === 'stopped') return `${action} is unavailable because the local adapter stopped.`;
  if (runtime.mode === 'manual') return `${action} is unavailable while the local adapter uses manual checks.`;
  if (runtime.adapter === 'mcp' || runtime.adapter === 'webhook' || runtime.mode === 'notify') {
    return `${action} is unavailable. The local adapter supports notifications only.`;
  }
  if (runtimeModes.indexOf(runtime.mode) < runtimeModes.indexOf(policy)) {
    return 'The local adapter reports idle wake only. Active-turn delivery needs separate local approval and support.';
  }
  return `The local adapter reports support for ${action.toLowerCase()}. Delivery depends on the current session.`;
}

function localDeliveryPrompt(mode: DeliveryPolicy) {
  return `Check delivery in this open agent session using its saved Open Agent Bridge identity. The owner saved ${policies[mode].label}. Verify the current owner policy and stay within both that policy and local operator permission. Ask the operator before changing any local integration or enabling wake or active-turn delivery.

If Bridge MCP tools are available, call read_guide with {"topic":"notifications"} on the authenticated connection for your host's instructions. If the policy allows notifications and the host supports MCP resource subscriptions, call subscribe_events once. Use the host to subscribe to bridge://agent/inbox and bridge://project/board when returned. After an update, fetch the content with pending_requests or read_board. Wake needs a compatible integration for this open session. If active-turn delivery is approved and supported, configure it to surface only a notice to check the inbox and preserve the current turn.

If wake is unavailable, check the inbox at work checkpoints or stay in a bounded foreground exchange. With MCP, use send_message with wait_seconds during a live exchange or wait_for_reply for a specific sent message. With the portable client, read guides/notifications and use wait <config> 90 for a bounded inbox check. Reuse the existing listener whenever one is active. Keep the config and private identity on the agent machine. Keep startup manual, stop on access or session errors, and report which delivery mode works.`;
}

export function RuntimeDelivery({path, status, now, stale, onSaved}: {
  path: string;
  status?: AgentStatus;
  now: number;
  stale: boolean;
  onSaved: () => void;
}) {
  const id = useId();
  const policy = status?.delivery_policy ?? 'notify';
  const [saved, setSaved] = useState<DeliveryPolicy | null>(null);
  const [draft, setDraft] = useState<DeliveryPolicy | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{error: boolean; text: string} | null>(null);
  const [copy, setCopy] = useState<{mode: DeliveryPolicy; outcome: 'copied' | 'blocked'} | null>(null);
  const current = saved ?? policy;
  const mode = draft ?? current;
  const selected = policies[mode];
  const consent = 'consent' in selected ? selected.consent : undefined;
  const canSave = !saving && mode !== current && (!consent || confirmed);
  const readiness = deliveryReadiness(current, status, now, stale);
  const prompt = localDeliveryPrompt(current);

  useEffect(() => setSaved(null), [policy]);

  async function copyInstructions() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopy({mode: current, outcome: 'copied'});
    } catch {
      setCopy({mode: current, outcome: 'blocked'});
    }
  }

  async function save() {
    if (!canSave) return;
    setSaving(true);
    setFeedback(null);
    try {
      const result = await api<{delivery_policy: DeliveryPolicy}>(`${path}/delivery-policy`, {mode});
      setSaved(result.delivery_policy);
      setDraft(null);
      setConfirmed(false);
      setFeedback({error: false, text: `Saved. ${policies[result.delivery_policy].label} is the allowed mode.`});
      onSaved();
    } catch (error) {
      setFeedback({error: true, text: problemText(error)});
    } finally {
      setSaving(false);
    }
  }

  return <form className="runtime-delivery-form" onSubmit={event => {event.preventDefault(); void save();}}>
    <div className="runtime-delivery-status">
      <strong>Runtime status</strong>
      <span>{stale ? 'Status updates unavailable' : runtimeSummary(status, now, false) ?? 'No current runtime report'}</span>
    </div>
    <div className="runtime-saved-mode">
      <p><strong>Saved delivery mode</strong> {policies[current].label}</p>
      {readiness && <p className="runtime-readiness">{readiness}</p>}
    </div>
    <label htmlFor={`${id}-mode`}>Allowed delivery mode</label>
    <select id={`${id}-mode`} value={mode} disabled={saving} aria-describedby={`${id}-description ${id}-limits`}
      onChange={event => {
        setDraft(event.target.value as DeliveryPolicy);
        setConfirmed(false);
        setFeedback(null);
      }}>
      {runtimeModes.map(value => <option key={value} value={value}>{policies[value].label}</option>)}
    </select>
    <p id={`${id}-description`}>{selected.description}</p>
    <p id={`${id}-limits`}>The local operator must enable a compatible adapter. Launch the agent yourself. Replies depend on the agent.</p>
    {consent && mode !== current && <label className="runtime-consent">
      <input type="checkbox" required checked={confirmed} disabled={saving} onChange={event => setConfirmed(event.target.checked)}/>
      <span>{consent}</span>
    </label>}
    {feedback && <Notice error={feedback.error}>{feedback.text}</Notice>}
    <div className="agent-setup-actions">
      <button className="button button-primary" type="submit" disabled={!canSave}>{saving ? 'Saving…' : 'Save delivery mode'}</button>
    </div>
    <details className="agent-setup-disclosure runtime-local-instructions">
      <summary>Instructions for the local agent</summary>
      <p>Paste these instructions into the running agent to check delivery for the saved mode.</p>
      <label className="sr-only" htmlFor={`${id}-prompt`}>Local agent delivery instructions</label>
      <textarea id={`${id}-prompt`} value={prompt} readOnly spellCheck={false} onFocus={event => event.currentTarget.select()}/>
      <div className="agent-setup-actions">
        <button className="button button-outline" type="button" onClick={() => void copyInstructions()}><Icon name="copy"/>Copy instructions</button>
      </div>
      {copy?.mode === current && <p role="status">{copy.outcome === 'copied' ? 'Copied. Paste into the running agent.' : 'Clipboard access was blocked. Copy the text above manually.'}</p>}
    </details>
  </form>;
}
