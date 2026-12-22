// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { createMcpSession } from '../../scripts/mcp-protocol.mjs';
import { digest, type AgentIdentity } from './agent-auth';
import { watchMcpEvents } from './central-mcp-events';
import { type Envelope, mcpError, noContent } from './central-mcp-http';
import { createCentralTools, type CentralToolContext } from './central-mcp-tools';
import { fail, json } from './protocol';

export type ConnectionContext = CentralToolContext & {
  projectId: string;
  binding: string;
};
type Frame = Record<string, unknown>;
type Stream = { refresh?: () => void; send: (value: Frame) => void; stop: () => void };
const requestContext = new AsyncLocalStorage<ConnectionContext>();
const tools = createCentralTools(() => {
  const context = requestContext.getStore();
  if (!context) fail(401,'UNAUTHORIZED','A signed request is required.');
  return context;
});

// The transport handle never substitutes for authentication. Keep neither
// credentials nor a previous request's tool context in the session registry.
export function sessionBinding(who: AgentIdentity) {
  return digest(JSON.stringify([who.project_id, who.id, who.credential_id, who.generation, who.session_id]));
}

function connection() {
  let touched = Date.now();
  let stream: Stream | undefined;
  const protocol = createMcpSession({
    ...tools,
    send: value => stream?.send(value),
    onSubscriptionsChanged: () => stream?.refresh?.(),
  });
  return {
    protocol,
    get stream() { return stream; },
    set stream(value: Stream | undefined) { stream = value; touched = Date.now(); },
    get idle() { return !stream && Date.now() - touched >= idleMs; },
    touch() { touched = Date.now(); },
    close() { stream?.stop(); protocol.close(); },
  };
}
type Connection = ReturnType<typeof connection>;
type Session = { conn: Connection; version: string; binding: string };
const idleMs = 30 * 60_000;
const registries = new WeakMap<Pool, Map<string, Session>>();
function sessions(database: Pool) {
  let registry = registries.get(database);
  if (!registry) {
    registry = new Map();
    registries.set(database, registry);
  }
  for (const [key, session] of registry) {
    if (session.conn.idle) {
      session.conn.close();
      registry.delete(key);
    }
  }
  return registry;
}

const streams = new Map<string, number>();
const encoder = new TextEncoder();
function eventStream(request: Request, context: ConnectionContext, conn: Connection, message?: Envelope) {
  const { binding } = context;
  const active = streams.get(binding) ?? 0;
  if (conn.stream) fail(409,'STREAM_ACTIVE','An event stream is already open for this session.');
  if (active >= 4 || streams.size >= 128) fail(429,'STREAM_CAPACITY','Close an existing subscription and try again.');
  request.signal.throwIfAborted();
  streams.set(binding, active + 1);
  const lifetime = new AbortController();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        request.signal.removeEventListener('abort',stop);
        if (conn.stream?.stop === stop) conn.stream = undefined;
        if (message) conn.protocol.close();
        const remaining = (streams.get(binding) ?? 1) - 1;
        if (remaining) streams.set(binding,remaining);
        else streams.delete(binding);
        try { controller.close(); } catch { /* The reader may have cancelled first. */ }
      };
      function write(data: string) {
        if (lifetime.signal.aborted) return;
        // A slow client recovers from a fresh authorized inbox read.
        if (!controller.desiredSize || controller.desiredSize < 0) return stop();
        controller.enqueue(encoder.encode(data));
      }
      const send = (value: Frame) => write('event: message\ndata: ' + JSON.stringify(value) + '\n\n');
      conn.stream = {send, stop};
      request.signal.addEventListener('abort',stop,{once:true});
      if (message) {
        // A modern subscription is scoped to this POST. Closing its response
        // cancels only that call, with no server-side session to recover.
        void conn.protocol.handle(message, lifetime.signal).then(result => {
          if (result) send(result);
          stop();
        },stop);
      }
      void watchMcpEvents({
        ...context, signal:lifetime.signal, subscribed:conn.protocol.isSubscribed,
        onReady(wake) { if (conn.stream?.stop === stop) conn.stream.refresh = wake; },
        notify:uri => conn.protocol.notify(uri),
        heartbeat:() => write(': keep-alive\n\n'),
      }).then(stop,stop);
    },
    cancel() { stop(); },
  }, {highWaterMark:32});
  return new Response(body, {headers:{
    'Content-Type':'text/event-stream; charset=utf-8',
    'Cache-Control':'no-store, no-transform',
    'X-Accel-Buffering':'no',
    'X-Content-Type-Options':'nosniff',
  }});
}

async function invoke(request: Request, context: ConnectionContext, conn: Connection, message: Envelope) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(145_000)]);
  return requestContext.run(context, () => conn.protocol.handle(message, signal));
}

export async function sessionRequest(request: Request, context: ConnectionContext,
  message: Envelope | undefined, id: string | null, version: string | null) {
  const registry = sessions(context.database);
  if (message?.method === 'initialize') {
    const owned = [...registry.values()].filter(s => s.binding === context.binding);
    if (owned.length >= 8 || registry.size >= 512) fail(429,'SESSION_CAPACITY','Close an existing MCP session.');
    const conn = connection();
    const value = await invoke(request,context,conn,message);
    const response = json(value);
    if (value && 'result' in value && value.result?.protocolVersion) {
      const handle = randomBytes(32).toString('base64url');
      registry.set(handle, {conn, binding:context.binding, version:value.result.protocolVersion});
      response.headers.set('Mcp-Session-Id',handle);
    } else conn.close();
    return response;
  }
  const session = id && registry.get(id);
  if (!session || session.binding !== context.binding) fail(404,'SESSION_NOT_FOUND','Initialize a new MCP session.');
  if (version !== null && version !== session.version) fail(400,'VERSION_MISMATCH','Use the negotiated protocol version.');
  session.conn.touch();
  if (request.method === 'DELETE') {
    registry.delete(id!);
    session.conn.close();
    return noContent(204);
  }
  if (request.method === 'GET') return eventStream(request,context,session.conn);
  const response = await invoke(request,context,session.conn,message!);
  return response === null ? noContent() : json(response);
}

export async function statelessRequest(request: Request, context: ConnectionContext, message: Envelope) {
  const conn = connection();
  if (message.method === 'subscriptions/listen') return eventStream(request,context,conn,message);
  try {
    const response = await invoke(request,context,conn,message);
    if (!response) return noContent();
    if ('error' in response && response.error?.code === -32601)
      return mcpError(404,-32601,'Method not found.',message.id);
    return json(response);
  } finally { conn.close(); }
}
