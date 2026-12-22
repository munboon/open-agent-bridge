import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';
import {DecisionButton, OwnerDecisionReview, type PendingDecision} from '../src/components/OwnerDecisions';

const decision: PendingDecision = {
  id: 'request', requester_id: 'writer', kind: 'discussion', question: 'Can we review this draft?',
  proposal: {participants: ['writer', 'reviewer'], objective: 'Identify inaccuracies', mode: 'review', max_turns: 4, duration_minutes: 5},
  created_at: '2026-12-21T12:00:00Z', expires_at: '2026-12-21T12:05:00Z',
};
const names: Record<string, string> = {writer: 'Writer', reviewer: 'Reviewer'};

function review(request?: PendingDecision) {
  return renderToStaticMarkup(createElement(OwnerDecisionReview, {
    path: '/api/admin/projects/example', decision: request, count: request ? 1 : 0,
    agentName: id => names[id] ?? id,
    onNext: () => {}, onClose: () => {}, onRefresh: () => {}, onResolved: () => {},
  }));
}

describe('approval request review', () => {
  it('shows the entry point only while a decision is pending', () => {
    const render = (count: number) => renderToStaticMarkup(createElement(DecisionButton, {count, onOpen: () => {}}));
    expect(render(0)).toBe('');
    expect(render(1)).toContain('Review 1 pending decision"');
    expect(render(2)).toContain('Review 2 pending decisions"');
  });

  it('shows the participants, limits and effect of approving a proposed discussion', () => {
    const markup = review(decision);
    expect(markup).toContain('Writer, Reviewer');
    expect(markup).toContain('Identify inaccuracies');
    expect(markup).toContain('4 turns · 5 minutes');
    expect(markup).toContain('Approve and start discussion');
    expect(markup).toContain('Each agent still needs local permission');
    expect(markup).toContain('maxLength="1000"');
  });

  it('removes the response controls if an open decision leaves the pending list', () => {
    const markup = review();
    expect(markup).toContain('This request is no longer pending.');
    expect(markup).not.toContain('value="approved"');
    expect(markup).not.toContain('value="declined"');
  });
});
