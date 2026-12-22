import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIdentity } from '../src/lib/agent-auth';
import type { Transaction } from '../src/lib/db';
import { watchMcpEvents } from '../src/lib/central-mcp-events';

const mock = vi.hoisted(() => ({
  transaction: vi.fn(),
  beginContact: vi.fn(),
  finishContact: vi.fn(),
  runtime: vi.fn(),
  message: vi.fn(),
  boardView: vi.fn(),
  post: vi.fn(),
  watch: vi.fn(),
}));

vi.mock('../src/lib/agent-auth', () => ({ agentTransaction: mock.transaction }));
vi.mock('../src/lib/agent-contact', () => ({ beginContact: mock.beginContact, finishContact: mock.finishContact }));
vi.mock('../src/lib/agent-runtime', () => ({ runtimeOperation: mock.runtime }));
vi.mock('../src/lib/messaging', () => ({ latestPendingMessage: mock.message }));
vi.mock('../src/lib/project-board', () => ({ boardView: mock.boardView, latestUnreadPost: mock.post }));
vi.mock('../src/lib/live-changes', () => ({ watchChanges: mock.watch }));

const who: AgentIdentity = {
  id: 'agent', project_id: 'project', session_id: 'session', generation: 1, project_state: 'active',
  credential_id: 'credential', owner_id: 'owner', name: 'Agent', environment_id: 'environment', role: 'development',
};
const client = { query: vi.fn() } as unknown as Transaction;
const statusUri = 'bridge://agent/status';
const inboxUri = 'bridge://agent/inbox';
const boardUri = 'bridge://project/board';

function setup() {
  const signal = new AbortController();
  const close = vi.fn();
  const notify = vi.fn();
  const heartbeat = vi.fn();
  const database = {} as Pool;
  const access = { token: 'test', session: 'session' };
  const options = { database, access, agentId: who.id, projectId: who.project_id, signal: signal.signal, subscribed: (_uri: string) => true, notify, heartbeat };
  return { options, signal, close, notify, heartbeat };
}

beforeEach(() => {
  vi.resetAllMocks();
  mock.transaction.mockImplementation((_database, _access, work) => work(client, who));
  mock.beginContact.mockResolvedValue('lease');
  mock.runtime.mockResolvedValue({ runtime: null, delivery_policy: 'notify' });
});
afterEach(() => vi.useRealTimers());

describe('central MCP event watcher', () => {
  it('hints for visible backlog and new authorized changes without repeating hints', async () => {
    const { options, signal, close, notify, heartbeat } = setup();
    mock.message.mockResolvedValue('message');
    mock.post.mockResolvedValue('post');
    const wait = vi.fn()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        mock.post.mockResolvedValue('new-post');
        return true;
      })
      .mockImplementationOnce(async () => {
        signal.abort();
        return false;
      });
    mock.watch.mockReturnValue({ wait, close });

    await watchMcpEvents(options);

    expect(mock.watch).toHaveBeenCalledWith(options.database, 'agent:agent', options.signal, 'project');
    expect(mock.transaction).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls).toEqual([[statusUri], [inboxUri], [boardUri], [boardUri]]);
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(mock.finishContact).toHaveBeenCalledWith(options.database, who, 'lease');
    expect(close).toHaveBeenCalledOnce();
  });

  it('reports listening only after an inbox subscription, and stops on unsubscribe', async () => {
    const { options, signal, close, notify } = setup();
    let inbox = false;
    options.subscribed = uri => uri === inboxUri && inbox;
    mock.message.mockResolvedValue('pending');
    mock.watch.mockReturnValue({
      close,
      wait: vi.fn().mockImplementationOnce(async () => {
        expect(mock.beginContact).not.toHaveBeenCalled();
        expect(mock.message).not.toHaveBeenCalled();
        inbox = true;
        return true;
      }).mockImplementationOnce(async () => {
        expect(mock.beginContact).toHaveBeenCalledOnce();
        inbox = false;
        return true;
      }).mockImplementationOnce(async () => {
        signal.abort();
        return false;
      }),
    });
    await watchMcpEvents(options);
    expect(mock.finishContact).toHaveBeenCalledWith(client, who, 'lease');
    expect(mock.message).toHaveBeenCalledOnce();
    expect(mock.post).not.toHaveBeenCalled();
    expect(notify.mock.calls).toEqual([[inboxUri]]);
  });

  it('reauthorizes and closes a revoked stream at the heartbeat', async () => {
    vi.useFakeTimers();
    const { options, close, notify, heartbeat } = setup();
    const revoked = Error('revoked');
    mock.transaction.mockImplementationOnce((_database, _access, work) => work(client, who)).mockRejectedValueOnce(revoked);
    mock.watch.mockReturnValue({
      close,
      wait: (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds, false)),
    });

    const result = expect(watchMcpEvents(options)).rejects.toBe(revoked);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;

    expect(notify.mock.calls).toEqual([[statusUri]]);
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(mock.finishContact).toHaveBeenCalledWith(options.database, who, 'lease');
  });

  it('leaves inbox and board unread when the owner switches to manual delivery', async () => {
    const { options, signal, close, notify } = setup();
    mock.watch.mockReturnValue({
      close,
      wait: vi.fn().mockImplementationOnce(async () => {
        mock.runtime.mockResolvedValue({ runtime: null, delivery_policy: 'manual' });
        return true;
      }).mockImplementationOnce(async () => {
        signal.abort();
        return false;
      }),
    });

    await watchMcpEvents(options);

    expect(mock.message).toHaveBeenCalledOnce();
    expect(mock.post).toHaveBeenCalledOnce();
    expect(notify.mock.calls).toEqual([[statusUri], [statusUri]]);
  });
});
