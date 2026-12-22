import type { AgentStatus } from './agent-status';

type Credential = { agent_id: string; expires_at: string | null; revoked_at: string | null; claim_before?: string | null };

export function credentialStatus(credential: Credential, now: number) {
  if (credential.revoked_at) return 'Revoked';
  const expired = credential.expires_at !== null && Date.parse(credential.expires_at) <= now;
  if (credential.claim_before) {
    return expired || Date.parse(credential.claim_before) <= now ? 'Prompt expired' : 'Waiting for registration';
  }
  return expired ? 'Expired' : 'Valid';
}

export function agentValidity(agentId: string, credentials: Credential[], now: number) {
  const active = credentials.filter(c => c.agent_id === agentId && !c.revoked_at && !c.claim_before);
  const unlimited = active.filter(c => c.expires_at === null);
  const available = active.filter((c): c is Credential & { expires_at: string } => c.expires_at !== null)
    .map(c => new Date(c.expires_at).getTime()).filter(Number.isFinite).sort((a,b) => a-b);
  const valid = available.filter(expiry => expiry > now);
  if (unlimited.length) return { state: 'unlimited' as const, days: null, expiry: null, count: unlimited.length + valid.length };
  const expiry = valid[0] ?? available.at(-1);
  if (expiry === undefined) return { state: 'missing' as const, days: 0, expiry: null, count: 0 };
  const days = Math.max(0, Math.ceil((expiry-now)/86400000));
  return { state: valid.length ? days <= 14 ? 'expiring' as const : 'valid' as const : 'expired' as const, days, expiry: new Date(expiry).toISOString(), count: valid.length };
}
export function matchesAgentFilter(status: AgentStatus | undefined, filter: string, validity: ReturnType<typeof agentValidity>) {
  if (filter === 'all') return true;
  if (!status) return false;
  if (filter === 'connected') return status.connection === 'connected';
  if (filter === 'offline') return status.connection !== 'connected';
  if (filter === 'working') return status.work === 'working';
  if (filter === 'attention') return status.work === 'attention' || status.connection === 'blocked' || ['expired','expiring','missing'].includes(validity.state);
  return true;
}
