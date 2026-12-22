// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { centralFetch, request, mcpBinding, signedHeaders } from '../scripts/bridge-client.mjs';
import { adminOperation, ownerTransaction } from '../src/lib/admin-service';
import { handleAgentRequest } from '../src/lib/agent-api';
import { issueEnrollment } from '../src/lib/agent-enrollment';
import { handleCentralMcp } from '../src/lib/central-mcp';

const origin = 'http://127.0.0.1';
const version = '2025-11-25';
const inbox = 'bridge://agent/inbox';
const credentialPattern = /oab_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|"(?:privateKey|token|secret|x-bridge-proof)"\s*:/i;

type Identity = {
  origin: string;
  agentId: string;
  token: string;
  privateKey: string;
  device: { os: string; machine: string; installation: string };
  session?: string;
};

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown> };
type MessageReceipt = { message_id: string; conversation_id: string };

describe.skipIf(!process.env.TEST_DATABASE_URL)('shared MCP integration', () => {
  it('exchanges messages with signed agents and fences their sessions and permissions', async () => {
    const url = URL.parse(process.env.TEST_DATABASE_URL!);
    if (!url || !['postgresql:', 'postgres:'].includes(url.protocol) || url.hostname !== '127.0.0.1' ||
      url.port !== '55442' || url.username !== 'oab_test' || url.pathname !== '/oab_test' || url.search || url.hash) {
      throw new Error('Only the isolated project test database is permitted.');
    }

    const db = new Pool({ connectionString: url.toString(), max: 8 });
    const owner = { id: randomUUID(), email: randomUUID() + '@example.test' };
    const projectName = 'Synthetic shared MCP integration';
    const lifetime = new AbortController();
    const pending = new Set<Promise<unknown>>();
    const sessions: Array<() => Promise<Response>> = [];
    let project: string | undefined;
    let nextId = 0;

    vi.stubEnv('BETTER_AUTH_URL', origin);
    vi.stubEnv('OAB_TRANSPORT', 'fetch');
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const target = new URL(input);
      if (target.origin !== origin) throw new Error('Unexpected test request origin.');
      const headers = new Headers(init?.headers);
      headers.set('Host', target.host);
      const incoming = new Request(target, { ...init, headers });
      if (target.pathname === '/mcp') return handleCentralMcp(incoming, db);
      if (target.pathname.startsWith('/api/v1/')) return handleAgentRequest(incoming, db);
      throw new Error('Unexpected test request path.');
    });

    const admin = async <T>(path: string[], body?: object) => await adminOperation(
      db, owner, body === undefined ? 'GET' : 'POST', path, body ?? null, { key: randomUUID() },
    ) as T;
    const projectAdmin = <T>(path: string[], body?: object) => admin<T>(['projects', project!, ...path], body);

    async function start(identity: Identity) {
      const challenge = await request(identity, 'POST', 'sessions/challenge', {}, '', lifetime.signal);
      const started = await request(identity, 'POST', 'sessions', { challenge: challenge.challenge }, randomUUID(), lifetime.signal);
      return { ...identity, session: started.session_id as string };
    }

    function modern(identity: Identity, method: string, params: Record<string, unknown> = {}, signal = lifetime.signal) {
      const version = '2026-07-28';
      const name = method === 'resources/read' ? params.uri : params.name;
      const _meta = {
        'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
      };
      return centralFetch(identity, '/mcp', {
        method: 'POST', signal,
        headers: { 'MCP-Protocol-Version': version, 'Mcp-Method':method, ...(name ? {'Mcp-Name':name} : {}) },
        body: JSON.stringify({ jsonrpc:'2.0', id:++nextId, method, params: { ...params, _meta } }),
      });
    }

    async function provision(name: string, environment: string) {
      const { id: agentId } = await projectAdmin<{ id: string }>(['agents'], { name, environment_id: environment });
      const enrollment = await ownerTransaction(db, owner, txn => issueEnrollment(txn, owner, project!, agentId, {}));
      const token = /^Enrollment code: (\S+)$/m.exec(enrollment.prompt)?.[1];
      if (!token) throw new Error('Expected a one-use enrollment code.');
      const keys = generateKeyPairSync('ed25519');
      const identity: Identity = {
        origin, agentId, token, privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        device: { os: 'linux', machine: randomBytes(32).toString('hex'), installation: randomUUID() },
      };
      const register = {name:'register_agent', arguments:{
        agent_id:agentId, public_key:keys.publicKey.export({ format:'pem', type:'spki' }).toString(),
      }};
      expect((await modern(identity,'tools/list')).status).toBe(401);
      expect((await modern(identity,'tools/call',{ ...register, arguments:{ ...register.arguments, agent_id:randomUUID() } })).status).toBe(403);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await readFrame(await modern(identity,'tools/call',register))).toMatchObject({
          result:{structuredContent:{registered:true, agent_id:agentId}},
        });
      }
      // A second installation cannot re-use the credential after registration.
      const otherKey=generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString();
      expect((await modern({...identity, privateKey:otherKey},'tools/call',register)).status).toBe(401);
      expect((await modern(identity,'tools/list')).status).toBe(409);
      return { identity: await start(identity), credentialId: enrollment.enrollment_id };
    }

    async function readEvent(response: Response, matches: (frame: Record<string, unknown>) => boolean, signal: AbortSignal) {
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      let buffer = '';
      try {
        signal.throwIfAborted();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) throw new Error('MCP event stream closed before the expected frame.');
          buffer = (buffer + value).replaceAll('\r\n', '\n');
          let index: number;
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const event = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const data = event.split('\n').filter(line => line.startsWith('data:'));
            if (!data.length) continue;
            const text = data.map(line => line.slice(5).trimStart()).join('\n');
            expect(credentialPattern.test(text)).toBe(false);
            const frame = JSON.parse(text);
            if (matches(frame)) return frame;
          }
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        await reader.cancel();
      }
    }

    async function readFrame(response: Response, status = 200) {
      expect(response.status).toBe(status);
      const text = await response.text();
      expect(credentialPattern.test(text)).toBe(false);
      return JSON.parse(text);
    }

    function transport(identity: Identity, sessionId?: string) {
      return (method: string, message?: object, signal = lifetime.signal) => {
        const result = centralFetch(identity, '/mcp', {
          method, signal, body: message ? JSON.stringify(message) : undefined,
          headers: {
            Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': version,
            ...(sessionId && { 'MCP-Session-Id': sessionId }),
          },
        }) as Promise<Response>;
        pending.add(result);
        void result.then(() => pending.delete(result), () => pending.delete(result));
        return result;
      };
    }

    async function open(identity: Identity) {
      const init = await transport(identity)('POST', {
        jsonrpc: '2.0', id: ++nextId, method: 'initialize',
        params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'Synthetic MCP host', version: '1' } },
      });
      const sessionId = init.headers.get('MCP-Session-Id');
      expect(Boolean(sessionId)).toBe(true);
      expect(await readFrame(init)).toMatchObject({ result: { protocolVersion: version } });
      const send = transport(identity, sessionId!);
      sessions.push(() => send('DELETE', undefined, AbortSignal.timeout(2000)));
      const notify = await send('POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(notify.status).toBe(202);
      const rpc = (method: string, params: object = {}, signal?: AbortSignal) =>
        send('POST', { jsonrpc: '2.0', id: ++nextId, method, params }, signal);
      const call = async (name: string, args: object = {}, signal?: AbortSignal): Promise<ToolResult> =>
        (await readFrame(await rpc('tools/call', { name, arguments: args }, signal))).result;
      async function tool<T = Record<string, unknown>>(name: string, args?: object, signal?: AbortSignal) {
        const result = await call(name, args, signal);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toBeDefined();
        return result.structuredContent as T;
      }
      return { send, rpc, tool, call, sessionId: sessionId! };
    }

    try {
      await db.query('INSERT INTO "user"(id,name,email,"createdAt","updatedAt") VALUES($1,$2,$3,now(),now())',
        [owner.id, 'Synthetic shared MCP owner', owner.email]);
      await db.query('INSERT INTO bridge_owner_state(owner_id) VALUES($1)', [owner.id]);
      ({ id: project } = await admin<{ id: string }>(['projects'], { name: projectName, client_label: 'Synthetic' }));
      const { id: environment } = await projectAdmin<{ id: string }>(['environments'],
        { name: 'Synthetic MCP environment', create_agent: false });
      const sender = await provision('Sender', environment);
      const recipient = await provision('Recipient', environment);
      const outsider = await provision('Unpaired', environment);
      await projectAdmin(['pairings'], { agent_a: sender.identity.agentId, agent_b: recipient.identity.agentId, enabled: true });
      await projectAdmin(['pairings'], { agent_a: sender.identity.agentId, agent_b: outsider.identity.agentId, enabled: false });
      await projectAdmin(['pairings'], { agent_a: recipient.identity.agentId, agent_b: outsider.identity.agentId, enabled: false });
      const sending = await open(sender.identity);
      const receiving = await open(recipient.identity);
      const unpaired = await open(outsider.identity);

      // The URL and credential are insufficient without the signed envelope,
      // active bridge session and matching MCP transport binding.
      const bearer = new Request(origin + '/mcp', {headers:{
        Authorization:'Bearer ' + sender.identity.token, 'X-Bridge-Session':sender.identity.session!,
        'Mcp-Session-Id':sending.sessionId, Accept:'text/event-stream',
      }});
      expect((await handleCentralMcp(bearer,db)).status).toBe(401);
      const moved = {...sender.identity,device:{...sender.identity.device,installation:randomUUID()}};
      expect((await modern(moved,'tools/list')).status).toBe(403);
      const signed = (method:string, payload?:string) => {
        const headers = new Headers({'MCP-Protocol-Version':version,'Mcp-Session-Id':sending.sessionId,Accept:'application/json, text/event-stream'});
        const proof = signedHeaders(sender.identity,method,'/mcp',payload,mcpBinding(origin,headers));
        for(const [key,value] of Object.entries(proof)) headers.set(key,String(value));
        return headers;
      };
      const payload = JSON.stringify({jsonrpc:'2.0',id:++nextId,method:'ping'});
      const headers = signed('POST',payload);
      const replay = (body:string) => handleCentralMcp(new Request(origin+'/mcp',{method:'POST',headers,body}),db);
      expect((await replay(payload+' ')).status).toBe(401);
      headers.set('Mcp-Session-Id',receiving.sessionId);
      expect((await replay(payload)).status).toBe(401);
      headers.set('Mcp-Session-Id',sending.sessionId);
      expect((await replay(payload)).status).toBe(200);
      expect(await readFrame(await replay(payload),401)).toMatchObject({error:{data:{code:'KEY_PROOF_REPLAY'}}});
      const discovery = await modern(sender.identity,'server/discover');
      expect(discovery.headers.has('Mcp-Session-Id')).toBe(false);
      expect(await readFrame(discovery)).toMatchObject({result:{supportedVersions:['2026-07-28']}});
      const connected = await modern(sender.identity,'tools/call',{name:'connect',arguments:{}});
      expect(await readFrame(connected)).toMatchObject({result:{structuredContent:{connected:true,identity:{id:sender.identity.agentId}}}});
      const modernSignal = AbortSignal.any([lifetime.signal,AbortSignal.timeout(5000)]);
      const live = await modern(sender.identity,'subscriptions/listen',{notifications:{resourceSubscriptions:[inbox]}},modernSignal);
      expect(live.headers.get('content-type')).toMatch(/^text\/event-stream/);
      expect(await readEvent(live,()=>true,modernSignal)).toMatchObject({
        method:'notifications/subscriptions/acknowledged',params:{notifications:{resourceSubscriptions:[inbox]}},
      });

      expect(await sending.tool('connect')).toMatchObject({ connected: true, identity: { id: sender.identity.agentId } });
      const tools = (await readFrame(await sending.rpc('tools/list'))).result.tools as Array<{ name: string }>;
      const names = tools.map(tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(['send_message', 'pending_requests', 'reply', 'acknowledge']));
      expect(names.filter(name => name === 'send_file' || name === 'receive_file')).toEqual([]);
      expect(await sending.tool('agent_capabilities')).toMatchObject({ file_exchange: false });

      const note = { recipient_agent_id: recipient.identity.agentId, body: 'Review the synthetic record.', key: randomUUID() };
      await projectAdmin(['agents', recipient.identity.agentId, 'delivery-policy'], { mode: 'notify' });
      expect(await readFrame(await receiving.rpc('resources/subscribe', { uri: inbox }))).toMatchObject({ result: {} });
      const streamSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(7000)]);
      const stream = await receiving.send('GET', undefined, streamSignal);
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toMatch(/^text\/event-stream/);
      const hint = readEvent(stream, frame => frame.method === 'notifications/resources/updated', streamSignal);
      void hint.catch(() => {});
      const message = await sending.tool<MessageReceipt>('send_message', note);
      expect(await hint).toEqual({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: inbox } });
      const other = await sending.tool<MessageReceipt>('send_message', { ...note, body: 'Keep this note pending.', key: randomUUID() });
      const reply = { message_id: message.message_id, body: 'Reviewed the synthetic record.' };

      expect(await receiving.call('reply', reply)).toMatchObject({ isError: true });
      expect(await unpaired.call('conversation_history', { conversation_id: message.conversation_id })).toMatchObject({ isError: true });
      expect(await unpaired.call('acknowledge', { message_ids: [message.message_id] })).toMatchObject({ isError: true });
      expect(await receiving.tool('pending_requests')).toMatchObject({ messages: [
        expect.objectContaining({ id: message.message_id, body: note.body }),
        expect.objectContaining({ id: other.message_id }),
      ] });
      expect(await receiving.call('reply', { ...reply, followup_key: randomUUID() })).toMatchObject({ isError: true });

      const waitSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(7000)]);
      const waiting = sending.tool('wait_for_reply', { message_id: message.message_id, wait_seconds: 12 }, waitSignal);
      void waiting.catch(() => {});
      const unrelated = await receiving.tool<MessageReceipt>('send_message', {
        recipient_agent_id: sender.identity.agentId, body: 'Independent synthetic update.', key: randomUUID(), expects_reply: false,
      });
      const receipt = await receiving.tool<MessageReceipt>('reply', reply);
      expect(await receiving.tool('reply', reply)).toEqual(receipt);
      expect(await waiting).toMatchObject({ timed_out: false, messages: [
        { id: receipt.message_id, body: reply.body, reply_to_message_id: message.message_id },
      ] });
      const followup = { ...reply, body: 'Added a synthetic revision.', followup_key: randomUUID() };
      const additional = await receiving.tool<MessageReceipt>('reply', followup);
      expect(additional.message_id).not.toBe(receipt.message_id);
      expect(await receiving.tool('reply', followup)).toEqual(additional);
      expect(await sending.tool('wait_for_reply', { message_id: message.message_id, wait_seconds: 0 })).toMatchObject({
        messages: [{ id: receipt.message_id }, { id: additional.message_id }],
      });
      expect(await receiving.tool('pending_requests')).toMatchObject({ messages: [{ id: other.message_id }] });
      expect(await sending.tool('pending_requests', { message_id: unrelated.message_id })).toMatchObject({
        messages: [{ id: unrelated.message_id }],
      });

      await projectAdmin(['agents', recipient.identity.agentId, 'delivery-policy'], { mode: 'manual' });
      expect(await receiving.tool('subscribe_events')).toMatchObject({
        listener: 'mcp', mode: 'manual', owner_policy: 'manual', resources: ['bridge://agent/status'],
      });
      expect(await readFrame(await receiving.rpc('resources/read', { uri: inbox }))).toMatchObject({
        result: { contents: [expect.objectContaining({ uri: inbox })] },
      });

      const hijacked = await transport(outsider.identity, receiving.sessionId)('POST', {
        jsonrpc: '2.0', id: ++nextId, method: 'tools/list',
      });
      expect(await readFrame(hijacked, 404)).toMatchObject({ error: { data: { code: 'SESSION_NOT_FOUND' } } });

      await request(recipient.identity, 'POST', 'sessions/current/close', {}, randomUUID(), lifetime.signal);
      const restarted = await open(await start({ ...recipient.identity, session: undefined }));
      const stale = await receiving.rpc('tools/list');
      expect(await readFrame(stale, 409)).toMatchObject({ error: { data: { code: 'SESSION_CONFLICT' } } });
      expect(await restarted.call('acknowledge', { message_ids: [other.message_id] })).toMatchObject({ isError: true });
      expect(await restarted.tool('pending_requests', { message_id: other.message_id })).toMatchObject({
        messages: [{ id: other.message_id }],
      });
      await restarted.tool('acknowledge', { message_ids: [other.message_id] });
      expect(await restarted.tool('pending_requests', { message_id: other.message_id })).toMatchObject({ messages: [] });

      // Next.js wraps empty DELETE requests in a zero-byte stream.
      const remove = (body: string) => handleCentralMcp(new Request(origin+'/mcp',{
        method:'DELETE',headers:signed('DELETE'),body,
      }),db);
      expect((await remove('unexpected')).status).toBe(400);
      expect((await remove('')).status).toBe(204);
      expect((await sending.rpc('tools/list')).status).toBe(404);

      await projectAdmin(['credentials', sender.credentialId, 'revoke'], {});
      const revoked = await sending.rpc('tools/list');
      expect(await readFrame(revoked, 401)).toMatchObject({ error: { data: { code: 'UNAUTHORIZED' } } });
    } finally {
      lifetime.abort();
      await Promise.allSettled(pending);
      await Promise.allSettled(sessions.map(async close => {
        const response = await close();
        await response.body?.cancel();
      }));
      try {
        if (project) await projectAdmin(['delete'], { confirm_name: projectName });
        await db.query('DELETE FROM bridge_audit WHERE owner_id=$1', [owner.id]);
        await db.query('DELETE FROM bridge_owner_state WHERE owner_id=$1', [owner.id]);
        await db.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
      } finally {
        await db.end();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }
  }, 25000);
});
