import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentTransaction, type AgentAccess } from '../src/lib/agent-auth';
import { handleAuthorizedAgentRequest } from '../src/lib/agent-api';
import { createCentralTools, type CentralToolContext } from '../src/lib/central-mcp-tools';
import { conversation } from '../src/lib/messaging';

vi.mock('../src/lib/agent-api', () => ({ handleAuthorizedAgentRequest: vi.fn() }));
vi.mock('../src/lib/agent-auth', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/agent-auth')>(), agentTransaction: vi.fn(),
}));
vi.mock('../src/lib/messaging', () => ({ conversation: vi.fn() }));

const message = '52b2f654-e255-4fb3-87ee-024f07678b7f';
const room = '56081eeb-6b32-4697-a0e1-232a279dc1ff';
const database = {} as Pool;
const access = {} as AgentAccess;
const context = { database, access, agentId: 'agent-1' };
const stored = {
  id: message, conversation_id: 'conversation-1', author_type: 'owner', type: 'question',
  sender_id: null, resource_id: null, has_completed_reply: false,
};
const api = vi.mocked(handleAuthorizedAgentRequest);
const transaction = vi.mocked(agentTransaction);
const tools = createCentralTools(() => context);

function mockLookup(rows: Array<typeof stored | (Omit<typeof stored, 'resource_id'> & { resource_id: string })>) {
  const query = vi.fn().mockResolvedValue({ rows });
  transaction.mockImplementation(async (_database, _access, work) => work(
    { query } as never, { id: context.agentId, project_id: 'project-1', generation: 7 } as never,
  ));
  return query;
}

beforeEach(() => {
  vi.resetAllMocks();
  api.mockImplementation(async () => Response.json({ id: 'reply-1' }));
});

describe('central MCP tools', () => {
  it('captures independent identities and credentials before awaiting network work', async () => {
    const current = new AsyncLocalStorage<CentralToolContext>();
    const shared = createCentralTools(() => current.getStore()!);
    const other = { database: {} as Pool, access: {} as AgentAccess, agentId: 'agent-2' };
    api.mockImplementation(async (request, pool, capability) => {
      await new Promise(resolve => setTimeout(resolve, pool === database ? 5 : 1));
      expect(new URL(request.url).pathname).toBe('/api/v1/bootstrap');
      expect(capability).toBe(pool === database ? context.access : other.access);
      return Response.json({ identity: { id: pool === database ? 'agent-1' : 'agent-2' } });
    });
    await expect(Promise.all([context, other].map(item => current.run(item, () => shared.call('connect', {})))))
      .resolves.toEqual([context, other].map(item => ({ connected: true, identity: { id: item.agentId } })));
  });

  it('offers resource subscriptions and file metadata tools without local file tools', async () => {
    api.mockResolvedValue(Response.json({ delivery_policy: 'notify' }));
    const names = tools.tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(['verify_transfer', 'report_file_outcome', 'cancel_transfer']));
    expect(names).not.toContain('send_file');
    expect(names).not.toContain('receive_file');
    const result = await tools.call('subscribe_events', {});
    expect(result).toMatchObject({ mode: 'notify', owner_policy: 'notify', host_subscription_required: true });
    expect(result.resources).toEqual(expect.arrayContaining(tools.resources.map(resource => resource.uri)));
  });

  it('links a stable reply, validates retrieval and pairing, then acknowledges', async () => {
    const query = mockLookup([stored]);
    const controller = new AbortController();
    const { signal } = controller;
    await expect(tools.call('reply', { message_id: message, body: 'Answer' }, { signal }))
      .resolves.toEqual({ replied: true, acknowledged: true, message_id: 'reply-1' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('m.retrieved_generation=$4'),
      ['agent-1', 'project-1', [message], 7]);
    expect(conversation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'agent-1' }), 'conversation-1', true);
    const requests = api.mock.calls.map(([request]) => request);
    expect(requests.map(request => new URL(request.url).pathname)).toEqual(['/api/v1/messages', '/api/v1/acknowledgements']);
    expect(requests[0].headers.get('Idempotency-Key')).toBe('reply-' + message);
    expect(await requests[0].json()).toMatchObject({ recipient_agent_id: 'agent-1', reply_to_message_id: message, expects_reply: false });
    expect(await requests[1].json()).toEqual({ message_ids: [message] });
    controller.abort();
    expect(requests.every(request => request.signal.aborted)).toBe(true);
  });

  it('blocks unseen messages, chat test acknowledgements, and premature follow-ups', async () => {
    mockLookup([]);
    await expect(tools.call('reply', { message_id: message, body: 'Answer' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    mockLookup([{ ...stored, type: 'chat_test', resource_id: room }]);
    await expect(tools.call('acknowledge', { message_ids: [message] })).rejects.toMatchObject({ code: 'TEST_REPLY_REQUIRED' });
    mockLookup([stored]);
    await expect(tools.call('reply', { message_id: message, body: 'Answer', followup_key: 'followup1' }))
      .rejects.toMatchObject({ code: 'REPLY_REQUIRED' });
    expect(api).not.toHaveBeenCalled();
  });

  it('validates the exact chat test response and preserves the reply route', async () => {
    mockLookup([{ ...stored, type: 'chat_test', resource_id: room }]);
    await expect(tools.call('reply', { message_id: message, body: 'Wrong' }))
      .rejects.toMatchObject({ code: 'TEST_MISMATCH' });
    expect(api).not.toHaveBeenCalled();
    await tools.call('reply', { message_id: message, body: '“Ready ' + room.slice(0, 8) + '”.' });
    expect(await api.mock.calls[0][0].json()).toMatchObject({
      body: 'Ready ' + room.slice(0, 8), reply_to_message_id: message,
    });
  });

  it('uses the notice target and stable idempotency for discussion turns', async () => {
    mockLookup([{ ...stored, author_type: 'system', type: 'discussion_turn', resource_id: room }]);
    await tools.call('submit_turn', { notice_id: message, body: 'Answer', finish: false });
    const request = api.mock.calls[0][0];
    expect(new URL(request.url).pathname).toBe('/api/v1/discussions/' + room + '/turns');
    expect(request.headers.get('Idempotency-Key')).toBe('turn-' + message);
    expect(await request.json()).toEqual({ notice_id: message, body: 'Answer', finish: false });
  });
});
