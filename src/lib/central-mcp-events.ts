import type { Pool } from 'pg';
import { eventUris } from '../../scripts/mcp-tools.mjs';
import { agentTransaction, type AgentAccess, type AgentIdentity } from './agent-auth';
import { beginContact, finishContact } from './agent-contact';
import { runtimeOperation } from './agent-runtime';
import type { Transaction } from './db';
import { watchChanges } from './live-changes';
import { latestPendingMessage } from './messaging';
import { boardView, latestUnreadPost } from './project-board';
import { fail } from './protocol';

const heartbeatMilliseconds = 10_000;
const contactLeaseSeconds = 20;

/** Read hint fingerprints under the same authorization lock as the resource reads. */
type Subscribed = (uri: string) => boolean;
async function mcpEventHints(client: Transaction, who: AgentIdentity, subscribed: Subscribed) {
  const hints = new Map<string,string>();
  if (!Object.values(eventUris).some(subscribed)) return {hints, listening:false};
  const { runtime, delivery_policy } = await runtimeOperation(client, who, 'GET', ['runtime'], undefined) as {
    runtime: { adapter: string; state: string; mode: string } | null;
    delivery_policy: string;
  };
  if (subscribed(eventUris.status)) {
    hints.set(eventUris.status, JSON.stringify([who.project_state, delivery_policy, runtime?.adapter, runtime?.state, runtime?.mode]));
  }
  const enabled = who.project_state === 'active' && delivery_policy !== 'manual';
  const listening = enabled && subscribed(eventUris.inbox);
  if (listening) {
    const message = await latestPendingMessage(client, who);
    if (message) hints.set(eventUris.inbox, message);
  }
  if (enabled && subscribed(eventUris.board)) {
    const post = await latestUnreadPost(client, who.project_id, await boardView(client, who.project_id, who.id));
    if (post) hints.set(eventUris.board, post);
  }
  return {hints, listening};
}

type WatchOptions = {
  database: Pool;
  access: AgentAccess;
  agentId: string;
  projectId: string;
  signal: AbortSignal;
  notify: (uri: string) => void;
  subscribed: Subscribed;
  onReady?: (wake: () => void) => void;
  heartbeat: () => void;
};

export async function watchMcpEvents({ database, access, agentId, projectId, signal, notify, heartbeat, subscribed, onReady }: WatchOptions): Promise<void> {
  if (signal.aborted) return;
  const changes = watchChanges(database, `agent:${agentId}`, signal, projectId);
  let identity: AgentIdentity | undefined;
  let lease: string | null = null;
  let nextHeartbeat = Date.now();
  let previous: ReadonlyMap<string, string> = new Map();

  try {
    onReady?.(changes.wake);
    while (!signal.aborted) {
      const refresh = Date.now() >= nextHeartbeat;
      const { who, hints, contact } = await agentTransaction(database, access, async (client, who) => {
        if (who.id !== agentId || who.project_id !== projectId || (identity && identity.generation !== who.generation))
          fail(409, 'SESSION_CONFLICT', 'The event stream no longer belongs to this session.');

        const {hints, listening} = await mcpEventHints(client, who, subscribed);
        // Some hosts open the GET stream during initialization, before the
        // user opts in. Record presence only for an active inbox subscription.
        let contact = lease;
        if (!listening && contact) {
          await finishContact(client, who, contact);
          contact = null;
        } else if (listening && !contact) {
          contact = await beginContact(client, who, 'sse', contactLeaseSeconds);
        } else if (refresh && contact) {
          // Keep a current lease without overwriting a listener that took over.
          await client.query(`UPDATE bridge_agents SET contact_state=jsonb_set(contact_state,'{listening_until}',
            to_jsonb(clock_timestamp()+($4::int * interval '1 second')))
            WHERE id=$1 AND generation=$2 AND contact_state->>'lease'=$3`,
          [who.id, who.generation, contact, contactLeaseSeconds]);
        }
        return { who, hints, contact };
      });
      identity = who;
      lease = contact;
      if (signal.aborted) break;

      for (const [uri, fingerprint] of hints) {
        if (previous.get(uri) !== fingerprint) notify(uri);
      }
      previous = hints;
      if (refresh) {
        heartbeat();
        nextHeartbeat = Date.now() + heartbeatMilliseconds;
      }
      await changes.wait(nextHeartbeat - Date.now());
    }
  } finally {
    changes.close();
    if (identity && lease) await finishContact(database, identity, lease);
  }
}
