import type { Pool } from 'pg';
import { createBridgeTools, eventUris } from '../../scripts/mcp-tools.mjs';
import { agentTransaction, digest, type AgentAccess } from './agent-auth';
import { handleAuthorizedAgentRequest } from './agent-api';
import { conversation } from './messaging';
import { BridgeError, fail, inaccessible, uuid } from './protocol';

export type CentralToolContext = { database: Pool; access: AgentAccess; agentId: string };

type StoredMessage = {
  id: string;
  author_type: 'owner' | 'agent' | 'system';
  type: string;
  resource_id: string | null;
  conversation_id: string;
  sender_id: string | null;
  has_completed_reply: boolean;
};

function apiError(status: number, bridgeCode: unknown) {
  return Object.assign(new Error('Bridge request failed.'), { status, bridgeCode });
}

function centralContext({ database, access, agentId }: CentralToolContext, signal?: AbortSignal) {
  async function send(method: 'GET' | 'POST', path: string, body?: unknown, key?: string) {
    const pathname = path.split('?', 1)[0];
    if (!/^[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)*$/.test(pathname)) throw apiError(422, 'INVALID_REQUEST');
    const headers = new Headers();
    if (key) headers.set('Idempotency-Key', key);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    signal?.throwIfAborted();
    const response = await handleAuthorizedAgentRequest(
      new Request('https://bridge.invalid/api/v1/' + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal,
      }), database, access,
    );
    const result = await response.json();
    if (!response.ok) throw apiError(response.status, result?.code);
    return result;
  }

  async function lookup(ids: string[], validate: (message: StoredMessage) => void) {
    signal?.throwIfAborted();
    try {
      return await agentTransaction(database, access, async (client, who) => {
        if (who.id !== agentId) inaccessible();
        const found = await client.query<StoredMessage>(`SELECT m.id,m.author_type,m.type,m.resource_id,
          m.conversation_id,m.sender_id,(m.acknowledged_at IS NOT NULL AND EXISTS(
            SELECT 1 FROM bridge_messages r WHERE r.reply_to_message_id=m.id
              AND r.conversation_id=m.conversation_id AND r.sender_id=$1 AND r.project_id=$2
          )) AS has_completed_reply
          FROM bridge_messages m
          WHERE m.recipient_agent_id=$1 AND m.project_id=$2 AND m.id=ANY($3::uuid[])
            AND m.sender_id IS DISTINCT FROM $1 AND m.retrieved_at IS NOT NULL AND m.retrieved_generation=$4
            AND (m.target_generation IS NULL OR m.target_generation=$4)`,
        [who.id, who.project_id, ids, who.generation]);
        const byId = new Map(found.rows.map(message => [message.id, message]));
        const messages = [];
        for (const id of ids) {
          const message = byId.get(id.toLowerCase());
          if (!message) return inaccessible();
          await conversation(client, who, message.conversation_id, true);
          validate(message);
          messages.push(message);
        }
        return messages;
      });
    } catch (error) {
      if (error instanceof BridgeError) throw apiError(error.status, error.code);
      throw error;
    }
  }

  return {
    agentId,
    send,
    save: (path: string, body: unknown, key: string) => send('POST', path, body, key),
    // The API commits retrieval receipts for the current session.
    store: () => {},
    async reply(id: string, body: string, ask: boolean, followup?: string) {
      const [incoming] = await lookup([id], message => {
        if (!body.trim() || !['owner', 'agent'].includes(message.author_type) ||
          (ask && message.author_type !== 'agent')) fail(422, 'INVALID_REPLY', 'Reply requires an owner or agent message.');
        if (followup !== undefined && (ask || message.type === 'chat_test' || !message.has_completed_reply))
          fail(409, 'REPLY_REQUIRED', 'A follow-up requires a completed reply to an ordinary message.');
      });
      if (incoming.type === 'chat_test') {
        body = body.trim().replace(/\.$/, '').replace(/^(?:"(Ready [0-9a-f]{8})"|“(Ready [0-9a-f]{8})”)$/, '$1$2');
        if (body !== 'Ready ' + incoming.resource_id?.slice(0, 8)) throw apiError(422, 'TEST_MISMATCH');
      }
      const result = await send('POST', 'messages', {
        conversation_id: incoming.conversation_id,
        recipient_agent_id: incoming.author_type === 'owner' ? agentId : incoming.sender_id,
        type: ask ? 'question' : 'note', body, reply_to_message_id: incoming.id, expects_reply: ask,
      }, followup === undefined ? 'reply-' + incoming.id : 'followup-' + digest(incoming.id + '\n' + followup));
      if (followup !== undefined) return { replied: true, followup: true, message_id: result.id };
      await send('POST', 'acknowledgements', { message_ids: [incoming.id] });
      return { replied: true, acknowledged: true, message_id: result.id };
    },
    async acknowledge(ids: string[]) {
      const messages = await lookup(ids, message => {
        if (message.type === 'chat_test') fail(409, 'TEST_REPLY_REQUIRED', 'Reply to the chat test.');
      });
      return send('POST', 'acknowledgements', { message_ids: messages.map(message => message.id) });
    },
    async discuss(id: string, body: string, finish: boolean) {
      const [notice] = await lookup([id], message => {
        if (message.author_type !== 'system' || message.type !== 'discussion_turn' || !body.trim())
          fail(422, 'INVALID_TURN', 'A discussion turn notice and a response are required.');
      });
      return send('POST', 'discussions/' + uuid.parse(notice.resource_id) + '/turns',
        { notice_id: notice.id, body, finish }, 'turn-' + notice.id);
    },
  };
}

export function createCentralTools(current: () => CentralToolContext) {
  return createBridgeTools({
    describe(error: { status?: number; bridgeCode?: string }) {
      if (error.bridgeCode === 'TEST_MISMATCH') return 'Reply with the exact text of the chat test.';
      if (error.bridgeCode === 'REPLY_REQUIRED') return 'Send the initial reply before adding a follow-up.';
      if (error.bridgeCode === 'IDEMPOTENCY_CONFLICT') return 'Retry with the original key and content.';
      if (error.status === 401 || error.status === 403) return 'Check the agent identity and access.';
      if (error.status === 404) return 'Check the resource ID, retrieval and permissions.';
      if (error.status === 429) return 'Wait before trying again.';
      return 'Check the request and current session before trying again.';
    },
    context: (signal?: AbortSignal) => centralContext(current(), signal),
    async connect(signal?: AbortSignal) {
      const { identity } = await centralContext(current(), signal).send('GET', 'bootstrap');
      return { connected: true, identity };
    },
    async subscribe(signal?: AbortSignal) {
      const { delivery_policy } = await centralContext(current(), signal).send('GET', 'runtime');
      return {
        listener: 'mcp', mode: delivery_policy === 'manual' ? 'manual' : 'notify', owner_policy: delivery_policy ?? null,
        resources: delivery_policy === 'manual' ? [eventUris.status] : Object.values(eventUris), host_subscription_required: true, wake_requires_adapter: true,
        instructions: delivery_policy === 'manual' ? 'Use pending_requests in the foreground. Inbox and board hints are disabled.' : 'Subscribe to these MCP resources in the current host session. Use pending_requests to recover missed messages.',
      };
    },
  });
}
