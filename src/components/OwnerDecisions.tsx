'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {browserRequestKey} from '../lib/browser-request-key';
import {api, Icon, Modal, Notice, problemText} from './ui';
import '../app/owner-decisions.css';

export type PendingDecision = {
  id: string;
  requester_id: string;
  kind: 'approval' | 'discussion';
  question: string;
  proposal: {participants: string[]; objective: string; mode: 'discussion' | 'review' | 'coordination'; max_turns: number; duration_minutes: number} | null;
  created_at: string;
  expires_at: string;
};

type Outcome = 'approved' | 'declined';
export type DecisionResult = {id: string; state: Outcome; discussion_id: string | null};
const discussionModes = {discussion: 'Discussion', review: 'Review', coordination: 'Coordination'};

export function DecisionButton({count, onOpen}: {count: number; onOpen: () => void}) {
  if (count === 0) return null;
  return <button type="button" className="button button-outline owner-decision-trigger" onClick={onOpen}
    aria-haspopup="dialog" aria-label={`Review ${count} pending ${count === 1 ? 'decision' : 'decisions'}`}>
    <Icon name="tasks"/><span className="owner-decision-trigger-label">Decisions</span><span className="owner-decision-count" aria-hidden="true">{count}</span>
  </button>;
}

export function OwnerDecisionReview({path, decision, count, agentName, onNext, onClose, onRefresh, onResolved}: {
  path: string;
  decision?: PendingDecision;
  count: number;
  agentName: (id: string) => string;
  onNext: () => void;
  onClose: () => void;
  onRefresh: () => void;
  onResolved: (result: DecisionResult) => void;
}) {
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState<Outcome | null>(null);
  const [error, setError] = useState('');
  const [resolution, setResolution] = useState<DecisionResult | null>(null);
  const active = useRef(false);
  const request = useRef<{body: string; key: string} | null>(null);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function respond(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const outcome = submitter instanceof HTMLButtonElement ? submitter.value : null;
    if (!decision || sending || (outcome !== 'approved' && outcome !== 'declined')) return;
    const body = {decision: outcome, reason: reason.trim() || undefined};
    const fingerprint = JSON.stringify(body);
    if (request.current?.body !== fingerprint) request.current = {body: fingerprint, key: browserRequestKey()};
    setSending(outcome);
    setError('');
    try {
      const result = await api<{decision: DecisionResult}>(`${path}/decisions/${decision.id}`, body, request.current.key);
      if (active.current) {
        setResolution(result.decision);
        onResolved(result.decision);
      }
    } catch (error) {
      if (active.current) {
        setError(problemText(error));
        onRefresh();
      }
    } finally {
      if (active.current) setSending(null);
    }
  }

  const proposal = decision?.kind === 'discussion' ? decision.proposal : null;
  return <Modal title={resolution ? 'Decision recorded' : decision?.kind === 'discussion' ? 'Review discussion proposal' : 'Review approval request'}
    className="owner-decision-review" onClose={onClose} busy={sending !== null}>
    {resolution ? <>
      <p role="status">{resolution.discussion_id ? 'Discussion started. Open Group discussions to follow it.' : resolution.state === 'approved' ? 'Decision approved.' : 'Decision declined.'}</p>
      <div className="modal-actions">
        <button className={`button ${count > 0 ? 'button-outline' : 'button-primary'}`} type="button" onClick={onClose} autoFocus>Done</button>
        {count > 0 && <button className="button button-primary" type="button" onClick={onNext}>Review next request</button>}
      </div>
    </> : decision ? <form className="owner-decision-form" onSubmit={respond}>
      <div className="owner-decision-meta">
        <strong>{agentName(decision.requester_id)}</strong>
        <span>Expires <time dateTime={decision.expires_at}>{new Date(decision.expires_at).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}</time></span>
      </div>
      <p className="owner-decision-question">{decision.question}</p>
      {proposal && <dl className="owner-decision-proposal">
        <div><dt>Objective</dt><dd>{proposal.objective}</dd></div>
        <div><dt>Participants</dt><dd>{proposal.participants.map(agentName).join(', ')}</dd></div>
        <div><dt>Format</dt><dd>{discussionModes[proposal.mode]}</dd></div>
        <div><dt>Limits</dt><dd>{proposal.max_turns} {proposal.max_turns === 1 ? 'turn' : 'turns'} · {proposal.duration_minutes} {proposal.duration_minutes === 1 ? 'minute' : 'minutes'}</dd></div>
      </dl>}
      <p className="owner-decision-note">{proposal ? 'Approval starts the discussion on the bridge. ' : 'The bridge records your decision for the requesting agent. '}Each agent still needs local permission to execute commands or take other actions.</p>
      <label>Reason (optional)<textarea value={reason} onChange={event => setReason(event.target.value)} rows={3} maxLength={1000} disabled={sending !== null}/></label>
      {error && <Notice error>{error}</Notice>}
      <div className="modal-actions owner-decision-actions">
        {count > 1 && <button className="button button-text" type="button" onClick={onNext} disabled={sending !== null}>Next request</button>}
        <button className="button button-outline" type="submit" value="declined" disabled={sending !== null}>{sending === 'declined' ? 'Declining…' : 'Decline'}</button>
        <button className="button button-primary" type="submit" value="approved" disabled={sending !== null}>{sending === 'approved' ? 'Approving…' : proposal ? 'Approve and start discussion' : 'Approve'}</button>
      </div>
    </form> : <>
      <p role="status">This request is no longer pending.</p>
      <div className="modal-actions">
        {count > 0 && <button className="button button-primary" type="button" onClick={onNext}>Review next request</button>}
        <button className="button button-outline" type="button" onClick={onClose}>Close</button>
      </div>
    </>}
  </Modal>;
}
