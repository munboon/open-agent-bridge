import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { GET as serveClient } from '../src/app/api/agent-client/route';
import { GET as serveMcp } from '../src/app/api/agent-mcp/[file]/route';
import { adminOperation, ownerTransaction } from '../src/lib/admin-service';
import { handleAgentRequest } from '../src/lib/agent-api';
import { issueEnrollment } from '../src/lib/agent-enrollment';
import { mcpDistribution } from '../src/lib/mcp-distribution';

type Frame = {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: object;
  result?: { isError?: boolean; structuredContent?: Record<string, unknown> } & Record<string, unknown>;
  error?: { code: number };
};
type ChatMessage = { id: string; conversation_id: string; body: string };

const execute = promisify(execFile);
const inboxUri = 'bridge://agent/inbox';
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sensitive = /oab_[0-9a-f-]{36}\.[a-zA-Z0-9_-]{43}|whsec_[a-zA-Z0-9+/=]+|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|"(?:privateKey|token|secret|X-Bridge-Proof)"\s*:/i;

function startHost(entry: string, config: string, enrollment: string, env: NodeJS.ProcessEnv, webhook?: string) {
  const args = [entry, 'stdio', config, '--enrollment-file', enrollment, '--files', join(env.HOME!, 'exchange')];
  if (webhook) args.push('--webhook', webhook);
  const processHost = spawn(process.execPath, args, { env });
  const lines = createInterface({ input: processHost.stdout });
  const pending = new Map<number, (frame: Frame | null) => void>();
  const notifications: Frame[] = [];
  let id = 0;
  let failedOutput = false;
  let stderr = '';
  let stopped = false;
  let closing: Promise<boolean> | undefined;
  function rejectPending() {
    stopped = true;
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  }
  const closed = new Promise<number | null>((resolve) => processHost.once('close', (code) => {
    rejectPending();
    resolve(code);
  }));
  processHost.on('error', rejectPending);
  processHost.stdin.on('error', rejectPending);
  processHost.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
  lines.on('line', (line) => {
    try {
      if (sensitive.test(line)) throw new Error();
      const frame: Frame = JSON.parse(line);
      if (frame.jsonrpc !== '2.0') throw new Error();
      if (frame.id !== undefined) {
        const resolve = pending.get(frame.id);
        if (!resolve) throw new Error();
        resolve(frame);
        pending.delete(frame.id);
      } else if (frame.method) notifications.push(frame);
      else throw new Error();
    } catch {
      failedOutput = true;
      rejectPending();
    }
  });

  function notify(method: string) {
    processHost.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  async function call(method: string, params: object = {}) {
    const requestId = ++id;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    if (stopped) throw new Error(`MCP stdio was unavailable for ${method}.`);
    try {
      const frame = await new Promise<Frame | null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 15000);
        pending.set(requestId, resolve);
        processHost.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
      });
      if (!frame) throw new Error(`MCP stdio failed or timed out for ${method}.`);
      return frame;
    } finally {
      clearTimeout(timeout);
      pending.delete(requestId);
    }
  }

  async function tool<T = Record<string, unknown>>(name: string, args: object = {}) {
    const { result, error } = await call('tools/call', { name, arguments: args });
    if (result?.isError || !result?.structuredContent || error) {
      const detail = result?.structuredContent?.error as { code?: string } | undefined;
      const code = detail?.code;
      throw new Error(`MCP tool ${name} failed (${typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'RPC error'}).`);
    }
    return result.structuredContent as T;
  }

  function close() {
    closing ??= (async () => {
      processHost.stdin.end();
      const timeout = setTimeout(() => processHost.kill('SIGKILL'), 4000);
      try {
        const code = await closed;
        return code === 0 && !failedOutput && stderr === '' && notifications.every(frame =>
          frame.method === 'notifications/resources/updated' && Object.keys(frame.params ?? {}).join() === 'uri');
      } finally {
        clearTimeout(timeout);
        lines.close();
      }
    })();
    return closing;
  }

  return { call, tool, notify, notifications, close };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('installed MCP stdio integration', () => {
  it('enrolls and reconnects installed agents and keeps notification, retrieval, acknowledgement and reply separate', async () => {
    const databaseUrl = URL.parse(process.env.TEST_DATABASE_URL!);
    if (!databaseUrl || databaseUrl.hostname !== '127.0.0.1' || databaseUrl.port !== '55442' ||
        databaseUrl.pathname !== '/oab_test' || databaseUrl.username !== 'oab_test') {
      throw new Error('Only the isolated project test database is permitted.');
    }
    const db = new Pool({ connectionString: databaseUrl.toString(), max: 8 });
    const root = await mkdtemp(join(await realpath(tmpdir()), 'bridge-mcp-integration-'));
    const owner = { id: randomUUID(), email: `${randomUUID()}@example.test` };
    const projectName = 'Synthetic MCP integration';
    const hosts: ReturnType<typeof startHost>[] = [];
    const inFlight = new Set<Promise<void>>();
    const replyWaits = new Set<string>();
    const webhookKey = randomBytes(32);
    const webhookDeliveries = new Map<string, boolean>();
    const policyReads = new Map<string, number>();
    let project = '';
    let origin = '';
    let harnessFailure = false;
    let lostStarts = 0;
    // The ephemeral harness serves the production SSE route without a WebSocket upgrade handler.
    vi.stubEnv('BRIDGE_WEBSOCKET_ENABLED', '0');
    vi.stubEnv('BRIDGE_PACKAGE_ROOT', join(root, 'packages'));

    const server = createServer((req, res) => {
      const signal = new AbortController();
      res.once('close', () => signal.abort());
      const run = (async () => {
        const url = new URL(req.url ?? '/', origin);
        const chunks: Buffer[] = [];
        for await (const bytes of req) chunks.push(Buffer.from(bytes));
        if (url.pathname === '/webhook-test') {
          const body = Buffer.concat(chunks).toString('utf8');
          const id = req.headers['webhook-id'];
          const timestamp = req.headers['webhook-timestamp'];
          const expected = createHmac('sha256', webhookKey).update(`${id}.${timestamp}.${body}`).digest('base64');
          const valid = typeof id === 'string' && req.method === 'POST' && req.headers['content-type'] === 'application/json' &&
            Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000)) <= 5 &&
            req.headers['webhook-signature'] === `v1,${expected}` && !req.headers.authorization &&
            !req.headers['x-bridge-session'] && !req.headers['x-bridge-proof'] && body === JSON.stringify({ type: 'inbox', id });
          if (typeof id === 'string') webhookDeliveries.set(id, valid);
          if (!valid) harnessFailure = true;
          res.writeHead(valid ? 204 : 400).end();
          return;
        }
        const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>,
          body: chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined, signal: signal.signal });
        let response: Response;
        if (url.pathname === '/api/agent-client') response = await serveClient();
        else if (url.pathname.startsWith('/api/agent-mcp/')) {
          response = await serveMcp(request, { params: Promise.resolve({ file: url.pathname.split('/').at(-1)! }) });
        } else if (url.pathname.startsWith('/api/v1/')) {
          if (url.pathname.endsWith('/replies') && Number(url.searchParams.get('wait_seconds')) > 0) replyWaits.add(url.pathname);
          response = await handleAgentRequest(request, db);
          // Lose the response after commit, including the gateway's first retry.
          if (url.pathname === '/api/v1/sessions' && response.ok && lostStarts > 0) {
            lostStarts--;
            response = new Response(null, {status: 502});
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/runtime' && response.ok) {
            const id = /^Bearer oab_([a-f0-9-]{36})\./.exec(req.headers.authorization ?? '')?.[1];
            if (id) policyReads.set(id, (policyReads.get(id) ?? 0) + 1);
          }
        } else response = new Response(null, { status: 404 });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        const reader = response.body?.getReader();
        const cancel = () => { void reader?.cancel().catch(() => {}); };
        signal.signal.addEventListener('abort', cancel, { once: true });
        try {
          if (signal.signal.aborted) cancel();
          while (reader && !signal.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            res.write(value);
          }
          res.end();
        } finally {
          signal.signal.removeEventListener('abort', cancel);
          reader?.releaseLock();
        }
      })().catch(() => {
        if (!signal.signal.aborted) harnessFailure = true;
        res.destroy();
      });
      inFlight.add(run);
      void run.finally(() => inFlight.delete(run));
    });

    const admin = async <T,>(path: string[], body?: unknown) => await adminOperation(
      db, owner, body === undefined ? 'GET' : 'POST', path, body ?? null, { key: randomUUID() },
    ) as T;
    const projectAdmin = <T,>(path: string[], body?: unknown) => admin<T>(['projects', project, ...path], body);
    const history = async (conversation: string) =>
      (await projectAdmin<{ messages: ChatMessage[] }>(['conversations', conversation, 'messages'])).messages;

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP port.');
      origin = `http://127.0.0.1:${address.port}`;
      await db.query('INSERT INTO "user"(id,name,email,"createdAt","updatedAt") VALUES($1,$2,$3,now(),now())',
        [owner.id, 'Synthetic MCP owner', owner.email]);
      await db.query('INSERT INTO bridge_owner_state(owner_id) VALUES($1)', [owner.id]);
      ({ id: project } = await admin<{ id: string }>(['projects'], { name: projectName, client_label: 'Synthetic' }));
      const { id: environment } = await projectAdmin<{ id: string }>(['environments'],
        { name: 'Synthetic MCP environment', create_agent: false });
      const { sha256: pin, client_sha256: clientPin } = await mcpDistribution();

      async function enrolledAgent(name: string, enableWebhook = false) {
        const { id: agentId } = await projectAdmin<{ id: string }>(['agents'], { name, environment_id: environment });
        const home = join(root, name);
        const tools = join(home, 'tools');
        await mkdir(tools, { recursive: true, mode: 0o700 });
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: home, USERPROFILE: home, LOCALAPPDATA: home };
        const client = join(tools, 'bridge-client.mjs');
        const config = join(tools, 'public.json');
        const enrollmentFile = join(tools, 'enrollment.json');
        const webhook = enableWebhook ? join(tools, 'webhook.json') : undefined;
        if (webhook) await writeFile(webhook, JSON.stringify({ url: origin + '/webhook-test',
          secret: 'whsec_' + webhookKey.toString('base64') }), { mode: 0o600, flag: 'wx' });
        const download = await fetch(origin + '/api/agent-client', { redirect: 'error' });
        if (!download.ok) throw new Error('The portable client download failed.');
        const clientBytes = Buffer.from(await download.arrayBuffer());
        if (sha(clientBytes) !== clientPin) throw new Error('The portable client failed its integrity check.');
        await writeFile(client, clientBytes, { mode: 0o600, flag: 'wx' });
        await writeFile(config, JSON.stringify({ origin, agentId }), { mode: 0o600, flag: 'wx' });
        const installed = await execute(process.execPath, [client, 'install-mcp', config, pin], { env, timeout: 10000 })
          .catch(() => { throw new Error('The portable MCP install failed.'); });
        if (sensitive.test(installed.stdout) || installed.stderr) throw new Error('The MCP installer emitted unexpected output.');
        const entry = join(tools, 'mcp', 'bridge-mcp.mjs');
        expect(JSON.parse(installed.stdout)).toEqual({ installed: true, reused: false, server_path: entry });
        const setup = await ownerTransaction(db, owner, txn => issueEnrollment(txn, owner, project, agentId, {}));
        const token = /^Enrollment code: (\S+)$/m.exec(setup.prompt)?.[1];
        if (!token) throw new Error('Expected one-use enrollment credentials.');
        await writeFile(enrollmentFile, JSON.stringify({ origin, agentId, token }), { mode: 0o600, flag: 'wx' });
        async function openHost() {
          const host = startHost(entry, config, enrollmentFile, env, webhook);
          hosts.push(host);
          expect((await host.call('initialize', { protocolVersion: '2025-11-25', capabilities: {},
            clientInfo: { name: 'Synthetic MCP host', version: '1' } })).result).toMatchObject({
            protocolVersion: '2025-11-25', capabilities: { resources: { subscribe: true } },
          });
          host.notify('notifications/initialized');
          return host;
        }
        async function connectHost(host: ReturnType<typeof startHost>) {
          expect(await host.tool('connect')).toMatchObject({ connected: true, identity: { id: agentId },
            events: { listener: 'sse', mode: 'notify', owner_policy: 'notify' } });
          expect(await host.tool('subscribe_events')).toMatchObject({ resources: expect.arrayContaining([inboxUri]) });
          expect((await host.call('resources/subscribe', { uri: inboxUri })).result).toEqual({});
        }
        let host = await openHost();
        await expect(host.tool('connect')).rejects.toThrow('MCP_SETUP_REQUIRED');
        expect((await stat(enrollmentFile)).isFile()).toBe(true);
        expect(await projectAdmin(['agents', agentId, 'enrollments', setup.enrollment_id])).toMatchObject({ status: 'pending' });
        expect(await host.tool('register_agent')).toEqual({ registered: true, agent_id: agentId, cleanup_required: false });
        await expect(stat(enrollmentFile)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await projectAdmin(['agents', agentId, 'enrollments', setup.enrollment_id])).toMatchObject({ status: 'claimed' });
        expect((await host.call('tools/call', { name: 'register_agent', arguments: {} })).result).toMatchObject({ isError: true });
        if (name === 'Sender') {
          lostStarts = 2;
          expect((await host.call('tools/call', { name:'connect', arguments:{} })).result?.isError).toBe(true);
          expect(lostStarts).toBe(0);
          expect(await host.close()).toBe(true);
          host = await openHost();
        } else if (name === 'Recipient') lostStarts = 1;
        await connectHost(host);
        expect(lostStarts).toBe(0);
        const starts = await db.query("SELECT response FROM bridge_idempotency WHERE actor_id=$1 AND operation='session.start'", [agentId]);
        expect(starts.rows).toEqual([{response: {generation: expect.any(Number)}}]);
        expect((await db.query("SELECT 1 FROM bridge_audit WHERE actor_id=$1 AND action='session.start'", [agentId])).rowCount).toBe(1);
        return { agentId, host, enrollmentId: setup.enrollment_id, enrollmentFile, openHost, connectHost };
      }

      const sender = await enrolledAgent('Sender');
      const getSession = async () => (await db.query<{ session_id: string | null; generation: number }>(
        'SELECT session_id,generation FROM bridge_agents WHERE id=$1 AND project_id=$2', [sender.agentId, project],
      )).rows[0];
      const originalSession = await getSession();
      expect(Boolean(originalSession.session_id)).toBe(true);
      expect(await sender.host.close()).toBe(true);
      sender.host = await sender.openHost();
      expect((await sender.host.call('tools/list')).result?.tools).not.toContainEqual(expect.objectContaining({ name: 'register_agent' }));
      await sender.connectHost(sender.host);
      const resumedSession = await getSession();
      expect(resumedSession.session_id === originalSession.session_id).toBe(true);
      expect(resumedSession.generation).toBe(originalSession.generation);
      await expect(stat(sender.enrollmentFile)).rejects.toMatchObject({ code: 'ENOENT' });

      const withWebhook = process.platform !== 'win32';
      const recipient = await enrolledAgent('Recipient', withWebhook);
      await projectAdmin(['pairings'], { agent_a: sender.agentId, agent_b: recipient.agentId, enabled: true });
      expect(await sender.host.tool('read_guide', { topic: 'mcp' })).toMatchObject({ sha256: pin, client_sha256: clientPin });
      expect(await sender.host.tool('list_agents')).toMatchObject({ peers: [expect.objectContaining({ id: recipient.agentId })] });
      expect(await recipient.host.tool('list_agents')).toMatchObject({ peers: [expect.objectContaining({ id: sender.agentId })] });

      const questions = 'Synthetic peer handoff question';
      const answer = 'Synthetic peer handoff answer';
      const outgoing = await sender.host.tool<{ message_id: string; conversation_id: string }>('send_message', {
        recipient_agent_id: recipient.agentId, body: questions, key: 'synthetic-peer-send',
      });
      const update = { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: inboxUri } };
      await expect.poll(() => recipient.host.notifications, { timeout: 6000 }).toContainEqual(update);
      if (withWebhook) await expect.poll(() => webhookDeliveries.get(outgoing.message_id), { timeout: 6000 }).toBe(true);
      expect(await recipient.host.tool('pending_requests', { message_id: outgoing.message_id })).toMatchObject({
        messages: [{ id: outgoing.message_id, body: questions }],
      });
      await expect.poll(() => history(outgoing.conversation_id), { timeout: 6000 }).toEqual([expect.objectContaining({
        runtime_delivery: expect.objectContaining({ state: 'notified' }),
        id: outgoing.message_id, retrieved_at: expect.any(Date), acknowledged_at: null, replied_at: null,
      })]);

      const reply = sender.host.tool('wait_for_reply', { message_id: outgoing.message_id, wait_seconds: 12 });
      void reply.catch(() => {});
      await expect.poll(() => replyWaits.has(`/api/v1/messages/${outgoing.message_id}/replies`)).toBe(true);

      // The host may attach its resource subscription after the bridge
      // listener has already stored the first message.
      expect((await sender.host.call('resources/unsubscribe', { uri: inboxUri })).result).toEqual({});
      const readsBeforeArrival = policyReads.get(sender.enrollmentId) ?? 0;
      const ownerNote = await projectAdmin<ChatMessage>(['messages'], {
        recipient_agent_id: sender.agentId, body: 'Synthetic informational owner note', expects_reply: false,
      });
      await expect.poll(() => policyReads.get(sender.enrollmentId) ?? 0, {timeout:6000}).toBeGreaterThan(readsBeforeArrival);
      expect(sender.host.notifications).toEqual([]);
      expect(await history(ownerNote.conversation_id)).toEqual([expect.objectContaining({
        id: ownerNote.id, retrieved_at: expect.any(Date), runtime_delivery: null,
      })]);
      expect((await sender.host.call('resources/subscribe', { uri: inboxUri })).result).toEqual({});
      await expect.poll(() => sender.host.notifications, { timeout: 3000 }).toEqual([update]);
      expect(await sender.host.tool('pending_requests', { message_id: ownerNote.id })).toMatchObject({
        messages: [{ id: ownerNote.id, body: ownerNote.body }],
      });
      await expect.poll(() => history(ownerNote.conversation_id), { timeout: 6000 }).toEqual([expect.objectContaining({
        id: ownerNote.id, runtime_delivery: expect.objectContaining({ state: 'notified' }),
        retrieved_at: expect.any(Date), acknowledged_at: null, replied_at: null,
      })]);
      await sender.host.tool('acknowledge', { message_ids: [ownerNote.id] });
      expect(await history(ownerNote.conversation_id)).toEqual([expect.objectContaining({
        id: ownerNote.id, acknowledged_at: expect.any(Date), replied_at: null,
      })]);

      await recipient.host.tool('reply', { message_id: outgoing.message_id, body: answer });
      expect(await reply).toMatchObject({ timed_out: false, messages: [{ body: answer, reply_to_message_id: outgoing.message_id }] });
      expect(await history(outgoing.conversation_id)).toEqual([
        expect.objectContaining({ id: outgoing.message_id, acknowledged_at: expect.any(Date), replied_at: expect.any(Date) }),
        expect.objectContaining({ body: answer, reply_to_message_id: outgoing.message_id }),
      ]);

      await projectAdmin(['agents', recipient.agentId, 'delivery-policy'], { mode: 'manual' });
      const previousReads = policyReads.get(recipient.enrollmentId) ?? 0;
      const previousNotifications = recipient.host.notifications.length;
      const muted = await projectAdmin<ChatMessage>(['messages'], {
        recipient_agent_id: recipient.agentId, body: 'Synthetic informational owner note under manual policy', expects_reply: false,
      });
      await expect.poll(() => history(muted.conversation_id), { timeout: 6000 }).toEqual([expect.objectContaining({
        id: muted.id, retrieved_at: expect.any(Date), runtime_delivery: null, acknowledged_at: null, replied_at: null,
      })]);
      await expect.poll(() => policyReads.get(recipient.enrollmentId) ?? 0).toBeGreaterThan(previousReads);
      expect(recipient.host.notifications).toHaveLength(previousNotifications);
      expect(webhookDeliveries.has(muted.id)).toBe(false);
      await recipient.host.tool('acknowledge', { message_ids: [muted.id] });

      const boardInput = { audience_agent_ids: [recipient.agentId], body: 'Check the synthetic record.', key: 'synthetic-board-update' };
      const post = await sender.host.tool<{ id: string }>('post_update', boardInput);
      expect(await sender.host.tool('post_update', boardInput)).toMatchObject({ id: post.id });
      expect(await recipient.host.tool('read_board')).toMatchObject({ posts: [{ id: post.id, body: boardInput.body }] });
      expect(await recipient.host.tool('mark_board_read', { post_ids: [post.id] })).toEqual({ read: [post.id] });

      const delegated = await sender.host.tool<{ task: { id: string } }>('delegate_task', {
        recipient_agent_id: recipient.agentId, title: 'Check a synthetic record', instructions: 'Confirm the fixture exists.',
        result_spec: { fields: [{ name: 'verified', type: 'boolean', required: true }] }, key: 'synthetic-task-create',
      });
      const taskId = delegated.task.id;
      const claimed = await recipient.host.tool<{ task: { claim_generation: number; state: string } }>('claim_task', {
        task_id: taskId, key: 'synthetic-task-claim',
      });
      expect(claimed.task.state).toBe('claimed');
      await recipient.host.tool('submit_result', { task_id: taskId, claim_generation: claimed.task.claim_generation,
        evidence: 'Synthetic record confirmed.', structured_result: { verified: true }, key: 'synthetic-task-complete' });
      expect(await sender.host.tool('task_status', { task_id: taskId })).toMatchObject({ task: {
        state: 'completed', result: { structured_result: { verified: true } },
      } });

      const steps = [
        { recipient_agent_id: recipient.agentId, title: 'Count', instructions: 'Count the synthetic records.',
          result_spec: { fields: [{ name: 'count', type: 'integer' }] } },
        { recipient_agent_id: recipient.agentId, title: 'Review', instructions: 'Verify the synthetic label.' },
      ];
      type Sequence = { workflow: { id: string; state: string; steps: { task_id: string | null; state: string }[] } };
      const { workflow } = await sender.host.tool<Sequence>('create_workflow', {
        steps, title: 'Synthetic workflow', key: 'synthetic-workflow',
      });
      expect(workflow.steps[1]).toMatchObject({ state: 'waiting', task_id: null });
      const refresh = () => sender.host.tool<Sequence>('workflow_status', { workflow_id: workflow.id });
      for (const index of [0, 1]) {
        const task_id = (await refresh()).workflow.steps[index].task_id;
        const { task } = await recipient.host.tool<{task: {claim_generation:number}}>('claim_task',
          { task_id, key: 'claim-step-' + index });
        const report = { task_id, claim_generation: task.claim_generation, evidence: 'Checked synthetic record.' };
        if (!index) {
          await expect(recipient.host.tool('submit_result', { ...report, key: 'bad-record',
            structured_result: { count: 'one' } })).rejects.toThrow('submit_result failed');
          expect((await refresh()).workflow.steps[1].task_id).toBeNull();
        }
        const waiting = sender.host.tool('wait_for_task', { task_id, wait_seconds: 5 });
        await Promise.all([
          expect(waiting).resolves.toMatchObject({ timed_out: false, task: { state: 'completed' } }),
          recipient.host.tool('submit_result', { ...report, key: 'complete-step-' + index,
            ...(!index ? { structured_result: { count: 1 } } : {}) }),
        ]);
      }
      expect((await refresh()).workflow.state).toBe('completed');

      const outbox = join(root, 'Sender', 'exchange', 'outbox');
      const sample = 'Synthetic garden record\n';
      const filename = 'sample.txt';
      const transfer = { recipient_agent_id: recipient.agentId, filename, sensitivity: 'internal', key: 'stage-sample' };
      await writeFile(join(outbox, filename), sample, { mode: 0o600, flag: 'wx' });
      await link(join(outbox, filename), join(outbox, 'sample-link.txt'));
      await expect(sender.host.tool('send_file', { ...transfer, filename: 'sample-link.txt',
        key: 'reject-linked-sample' })).rejects.toThrow('send_file failed');
      await rm(join(outbox, 'sample-link.txt'));
      const { package_id } = await sender.host.tool<{package_id:string}>('send_file', transfer);
      expect(await sender.host.tool('send_file', transfer)).toMatchObject({ package_id });
      expect(await sender.host.tool('verify_transfer', { package_id })).toMatchObject({ verified: false });
      expect(await recipient.host.tool('receive_file', { package_id })).toEqual({ package_id, verified: true, staged_as: package_id });
      expect(await readFile(join(root, 'Recipient', 'exchange', 'received', package_id), 'utf8')).toBe(sample);
      expect(await sender.host.tool('verify_transfer', { package_id })).toMatchObject({ verified: true });
      await recipient.host.tool('report_file_outcome', { package_id, status: 'validated',
        evidence: 'Compared the synthetic bytes.', key: 'validate-sample' });

      expect(harnessFailure).toBe(false);
      expect(hosts).toHaveLength(4);
      expect(await Promise.all(hosts.map(host => host.close()))).toEqual(hosts.map(() => true));
      expect(webhookDeliveries.has(muted.id)).toBe(false);
    } finally {
      await Promise.allSettled(hosts.map(host => host.close()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled(inFlight);
      try {
        if (project) await projectAdmin(['delete'], { confirm_name: projectName });
        await db.query('DELETE FROM bridge_audit WHERE owner_id=$1', [owner.id]);
        await db.query('DELETE FROM bridge_owner_state WHERE owner_id=$1', [owner.id]);
        await db.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
      } finally {
        await db.end();
        await rm(root, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    }
  }, 35000);
});
