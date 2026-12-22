// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deviceBinding } from '../scripts/bridge-client.mjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entrypoint = fileURLToPath(new URL('../scripts/bridge-mcp.mjs', import.meta.url));
const agentId = '00000000-0000-4000-8000-000000000001';
const peerId = '00000000-0000-4000-8000-000000000002';
const conversationId = '00000000-0000-4000-8000-000000000003';
const messageId = '00000000-0000-4000-8000-000000000004';
const createdAt = '2026-01-01T00:00:00.000Z';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const token = randomUUID();
const session = randomUUID();
const keys = generateKeyPairSync('ed25519');
const internalMarker = 'synthetic-internal-response-detail';
const baseMessage = { recipient_agent_id: peerId, body: 'Example question', key: 'example-send-001' };

type Call = { method: string; target: string; nonce: string; key: string; body: unknown; verified: boolean };
type Plan = (call: Call) => [status: number, body: unknown];

function verifyCall(request: IncomingMessage, body: string) {
  const method = request.method ?? '';
  const target = request.url ?? '';
  const nonce = String(request.headers['x-bridge-nonce'] ?? '');
  const time = String(request.headers['x-bridge-time'] ?? '');
  const key = String(request.headers['idempotency-key'] ?? '');
  const proof = String(request.headers['x-bridge-proof'] ?? '');
  const device = String(request.headers['x-bridge-device'] ?? '');
  const signed = ['open-agent-bridge-request-v2', method, target, time, nonce, sha(token), session, key, sha(body), sha(device)].join('\n');
  const verified = request.headers.authorization === 'Bearer ' + token
    && request.headers['x-bridge-session'] === session && device.length > 0
    && Number.isFinite(Number(time)) && Math.abs(Date.now() - Number(time)) < 60_000
    && /^[\w-]{32}$/.test(nonce)
    && verify(null, Buffer.from(signed), keys.publicKey, Buffer.from(proof, 'base64url'));
  return { method, target, nonce, key, verified, body: body ? JSON.parse(body) as unknown : null };
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

describe('MCP foreground CLI', () => {
  let home: string;
  let storage: string;
  let configFile: string;
  let origin: string;
  let server: ReturnType<typeof createServer> | undefined;
  let calls: Call[];
  let plan: Plan;

  async function writeIdentity(savedSession?: string) {
    await writeFile(join(storage, 'identity.json'), JSON.stringify({
      origin, agentId, token, session: savedSession, device: await deviceBinding(origin, randomUUID()),
      privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }), { mode: 0o600 });
  }

  beforeEach(async () => {
    home = await mkdtemp(join(await realpath(tmpdir()), 'bridge-mcp-foreground-'));
    calls = [];
    plan = () => [404, { code: 'UNEXPECTED_TEST_REQUEST', message: internalMarker }];
    server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const call = verifyCall(request, Buffer.concat(chunks).toString('utf8'));
        calls.push(call);
        if (!call.verified) return sendJson(response, 401, { code: 'KEY_PROOF_INVALID' });
        sendJson(response, ...plan(call));
      })().catch(() => sendJson(response, 500, { code: 'FIXTURE_ERROR' }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port.');
    origin = 'http://127.0.0.1:' + address.port;
    const base = process.platform === 'win32' ? join(home, 'OpenAgentBridge') : join(home, '.config', 'open-agent-bridge');
    storage = join(base, sha(origin + '\n' + agentId));
    configFile = join(home, 'public.json');
    await mkdir(storage, { recursive: true, mode: 0o700 });
    await writeFile(configFile, JSON.stringify({ origin, agentId }), { mode: 0o600 });
    await writeIdentity(session);
  });

  afterEach(async () => {
    if (server) {
      const active = server;
      server = undefined;
      await new Promise<void>((resolve) => {
        active.close(() => resolve());
        active.closeAllConnections();
      });
    }
    if (home) await rm(home, { force: true, recursive: true });
  });

  async function invoke(tool: string, input: string | Buffer = '', options: string[] = []) {
    const child = spawn(process.execPath, [entrypoint, 'call', configFile, tool, ...options], {
      env: { NODE_ENV: 'test', SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMPDIR: home },
      stdio: 'pipe', timeout: 5000, killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (part: string) => { stdout += part; });
    child.stderr.setEncoding('utf8').on('data', (part: string) => { stderr += part; });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') child.kill('SIGKILL');
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end(input);
    const result = await exit;
    expect(result.signal).toBeNull();
    expect((stdout + stderr).includes(token) || (stdout + stderr).includes(session)).toBe(false);
    return { code: result.code, stdout, stderr };
  }

  function expectSuccess(result: Awaited<ReturnType<typeof invoke>>, value: unknown) {
    expect(result).toEqual({ code: 0, stdout: JSON.stringify(value) + '\n', stderr: '' });
  }

  it.skipIf(process.platform === 'win32')('exits on cancellation even when the host leaves stdin open', async () => {
    // Wait for the real CLI to start reading. A fixed delay can signal Node before it installs its handlers.
    const ready = `process.stdin.on('newListener', function started(event) {
      if (event !== 'readable' || !process.listenerCount('SIGTERM')) return;
      process.stdin.off('newListener', started);
      process.send('reading');
    })`;
    const child = spawn(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(ready),
      entrypoint, 'call', configFile, 'list_agents',
    ], {
      env: { NODE_ENV: 'test', HOME: home, TMPDIR: home },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'], timeout: 3500, killSignal: 'SIGKILL',
    });
    const output: Buffer[] = [];
    child.stdout?.on('data', part => output.push(part));
    child.stderr?.on('data', part => output.push(part));
    child.once('message', () => child.kill('SIGTERM'));
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    expect(exit).toEqual({ code: 1, signal: null });
    expect(output).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('uses a saved signed session without bootstrapping or touching an existing listener', async () => {
    const peers = { agents: [{ id: peerId, name: 'Example peer' }] };
    plan = ({ method, target }) => method === 'GET' && target === '/api/v1/peers?limit=10'
      ? [200, peers] : [404, { code: 'UNEXPECTED_TEST_REQUEST' }];
    const listenerLock = join(storage, 'listener.lock', 'owner.json');
    const listenerIndex = join(storage, 'listener-inbox.json');
    const lock = JSON.stringify({ pid: process.pid });
    const index = JSON.stringify({ pid: process.pid, session: sha(session), run: randomUUID(), ids: [] });
    await mkdir(join(storage, 'listener.lock'), { mode: 0o700 });
    await writeFile(listenerLock, lock, { mode: 0o600 });
    await writeFile(listenerIndex, index, { mode: 0o600 });
    const identityBefore = await readFile(join(storage, 'identity.json'));
    const filesBefore = (await readdir(storage)).sort();

    expectSuccess(await invoke('list_agents'), peers);

    expect(calls).toEqual([expect.objectContaining({
      method: 'GET', target: '/api/v1/peers?limit=10', key: '', verified: true,
    })]);
    expect((await readFile(join(storage, 'identity.json'))).equals(identityBefore)).toBe(true);
    expect(await readFile(listenerLock, 'utf8')).toBe(lock);
    expect(await readFile(listenerIndex, 'utf8')).toBe(index);
    expect((await readdir(storage)).sort()).toEqual(filesBefore);
  });

  it('refuses to start a connection implicitly when the identity has no saved session', async () => {
    await writeIdentity();
    const result = await invoke('list_agents', '{}');
    expect(result.code).toBe(1);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      error: { code: 'MCP_SETUP_REQUIRED', message: 'Run connect with this identity first.' },
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects malformed, non-object, oversized, and schema-invalid input without a signed request', async () => {
    const malformed = await invoke('list_agents', '{"unexpected": "' + internalMarker);
    expect(malformed).toEqual({
      code: 1, stdout: '', stderr: 'Supply valid UTF-8 JSON on stdin.\n',
    });
    const invalidUtf8 = Buffer.from(JSON.stringify({ ...baseMessage, body: 'replace_byte' }));
    invalidUtf8[invalidUtf8.indexOf('replace_byte')] = 0xff;
    expect(await invoke('send_message', invalidUtf8)).toEqual(malformed);
    const nonObject = await invoke('list_agents', '[]');
    expect(nonObject).toEqual({
      code: 1, stdout: '', stderr: 'Check the tool name, enabled tools and JSON arguments.\n',
    });
    const tooLarge = await invoke('list_agents', Buffer.alloc(512 * 1024 + 1, 0x20));
    expect(tooLarge).toEqual({
      code: 1, stdout: '', stderr: 'Supply one JSON object of at most 512 KiB on stdin.\n',
    });
    const invalid = await invoke('send_message', JSON.stringify({ ...baseMessage, wait_seconds: 121, unexpected: internalMarker }));
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toBe('');
    expect(JSON.parse(invalid.stdout)).toMatchObject({ error: { code: 'INVALID_ARGUMENTS' } });
    expect(invalid.stdout).not.toContain(internalMarker);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['--enrollment-file', 'unused.json'], ['--http-config', 'unused.json'], ['--t3', 'unused.json'],
    ['--webhook', 'unused.json'], ['--steer'], ['--manual'],
  ])('rejects the server-only %s flag', async (...option) => {
    const result = await invoke('list_agents', '{}', option);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('For a single tool, pipe JSON to call');
    expect(calls).toHaveLength(0);
  });

  it('rejects server-only tools, unknown tools, and tools outside the enabled group', async () => {
    for (const tool of ['register_agent', 'subscribe_events']) {
      const result = await invoke(tool, '{}');
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Registration and subscriptions require stdio.');
    }
    for (const tool of ['unknown_tool', 'send_message']) {
      const result = await invoke(tool, JSON.stringify(baseMessage), ['--tools', 'tasks']);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Check the tool name, enabled tools and JSON arguments.\n');
    }
    expect(calls).toHaveLength(0);
  });

  it('keeps request signatures, payloads, and idempotency stable across retries with optional waits', async () => {
    plan = ({ method, target }) => {
      if (method === 'POST' && target === '/api/v1/conversations') return [200, { id: conversationId }];
      if (method === 'POST' && target === '/api/v1/messages') return [200, { id: messageId, created_at: createdAt }];
      if (method === 'GET' && target.startsWith('/api/v1/messages/' + messageId + '/replies?')) {
        return [200, { messages: [], timed_out: true }];
      }
      return [404, { code: 'UNEXPECTED_TEST_REQUEST' }];
    };
    const receipt = { sent: true, conversation_id: conversationId, message_id: messageId, created_at: createdAt };

    expectSuccess(await invoke('send_message', JSON.stringify(baseMessage)), receipt);
    expect(calls.map(({ target }) => target)).toEqual(['/api/v1/conversations', '/api/v1/messages']);
    expectSuccess(await invoke('send_message', JSON.stringify({ ...baseMessage, wait_seconds: 25 })),
      { ...receipt, replies: { messages: [], timed_out: true } });

    expect(calls.map(({ target }) => target)).toEqual([
      '/api/v1/conversations', '/api/v1/messages', '/api/v1/conversations', '/api/v1/messages',
      '/api/v1/messages/' + messageId + '/replies?limit=10&wait_seconds=20',
      '/api/v1/messages/' + messageId + '/replies?limit=10&wait_seconds=5',
    ]);
    for (const [first, retry] of [[calls[0], calls[2]], [calls[1], calls[3]]]) {
      expect(first.key).not.toBe('');
      expect(retry.key).toBe(first.key);
      expect(retry.body).toEqual(first.body);
    }
    expect(calls[1].body).toMatchObject({ type: 'question', expects_reply: true, body: baseMessage.body });
    expect(calls.every(({ verified }) => verified)).toBe(true);
    expect(new Set(calls.map(({ nonce }) => nonce)).size).toBe(calls.length);

    const changed = await invoke('send_message', JSON.stringify({ ...baseMessage, body: 'Different question' }));
    expect(changed.code).toBe(1);
    expect(JSON.parse(changed.stdout)).toMatchObject({
      error: { message: 'This stable key has a different saved payload. Restore it for a retry or use a new key for a new update.' },
    });
    expect(calls.slice(6).map(({ target }) => target)).toEqual(['/api/v1/conversations']);
  });

  it('preserves an explicit false value and refuses to wait for a one-way message', async () => {
    plan = ({ target }) => target === '/api/v1/conversations' ? [200, { id: conversationId }]
      : [200, { id: messageId, created_at: createdAt }];
    const note = { ...baseMessage, expects_reply: false };
    const invalid = await invoke('send_message', JSON.stringify({ ...note, wait_seconds: 5 }));
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ error: { code: 'INVALID_WAIT' } });
    expect(calls).toHaveLength(0);

    expectSuccess(await invoke('send_message', JSON.stringify(note)), {
      sent: true, conversation_id: conversationId, message_id: messageId, created_at: createdAt,
    });
    expect(calls[1].body).toMatchObject({ type: 'note', expects_reply: false });
    expect(calls).toHaveLength(2);
  });

  it('redacts upstream errors and preserves a successful send if its reply wait fails', async () => {
    plan = ({ target }) => {
      if (target === '/api/v1/conversations') return [200, { id: conversationId }];
      if (target === '/api/v1/messages') return [200, { id: messageId, created_at: createdAt }];
      return [403, { code: 'SESSION_CONFLICT', message: internalMarker, details: { token, session } }];
    };

    const denied = await invoke('list_agents', '{}');
    expect(denied.code).toBe(1);
    expect(denied.stderr).toBe('');
    expect(denied.stdout).not.toContain(internalMarker);
    const message = 'Bridge request failed (HTTP 403). Use the saved session or ask the owner for a replacement setup prompt.';
    expect(JSON.parse(denied.stdout)).toEqual({ error: { code: 'SESSION_CONFLICT', message } });
    expectSuccess(await invoke('send_message', JSON.stringify({ ...baseMessage, wait_seconds: 5 })), {
      sent: true, conversation_id: conversationId, message_id: messageId, created_at: createdAt, wait_error: message,
    });
  });

  it('rejects a tool result that exceeds the serialized byte limit', async () => {
    plan = () => [200, { data: 'é'.repeat(2 * 1024 * 1024) }];
    const result = await invoke('list_agents', '{}');
    expect(result.code).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr).toBe('Tool result too large. Use a smaller page and check the original operation before retrying.\n');
    expect(calls).toHaveLength(1);
  });
});
