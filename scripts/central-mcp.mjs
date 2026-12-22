// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
// Forward the host's JSON-RPC messages to the signed central MCP endpoint.
import {setTimeout as delay} from 'node:timers/promises';
import {runStdio} from './mcp-protocol.mjs';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18'];
const protocolVersion = 'io.modelcontextprotocol/protocolVersion';
const clientCapabilities = 'io.modelcontextprotocol/clientCapabilities';
const maxResponseBytes = 4 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256);
const rpcError = (id, code, message) => ({jsonrpc: '2.0', id, error: {code, message}});
const mediaType = response => response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();

function headerName(value) {
  if (/^[\x20-\x7e]+$/.test(value) && value.trim() === value &&
      !(value.startsWith('=?base64?') && value.endsWith('?='))) return value;
  return '=?base64?' + Buffer.from(value).toString('base64') + '?=';
}

async function readJson(response) {
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let size = 0;
  let text = '';
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxResponseBytes) throw Error();
    text += decoder.decode(chunk, {stream: true});
  }
  return JSON.parse(text + decoder.decode());
}

async function readEvents(response, onMessage, {
  onId = () => {}, onRetry = () => {}, onChunk = () => {},
} = {}) {
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let line = '';
  let lines = [];
  let size = 0;
  let id;
  for await (const chunk of response.body) {
    onChunk();
    let offset = 0;
    while (offset < chunk.length) {
      const next = chunk.indexOf(10, offset);
      const end = next === -1 ? chunk.length : next + 1;
      size += end - offset;
      if (size > maxResponseBytes) throw Error();
      line += decoder.decode(chunk.subarray(offset, end), {stream: true});
      offset = end;
      if (next === -1) continue;
      const field = line.replace(/\r?\n$/, '');
      line = '';
      if (!field) {
        if (lines.length && onMessage(JSON.parse(lines.join('\n')))) return;
        if (id !== undefined) onId(id);
        id = undefined;
        lines = [];
        size = 0;
      } else if (field.startsWith('data:')) {
        lines.push(field.slice(5).replace(/^ /, ''));
      } else if (field.startsWith('id:')) {
        const value = field.slice(3).replace(/^ /, '');
        if (/^[\x20-\x7e]{0,256}$/.test(value)) id = value;
      } else if (/^retry: ?\d{1,6}$/.test(field)) {
        onRetry(Math.max(1000, Math.min(30000, Number(field.slice(6)))));
      }
    }
  }
}

export async function runCentralStdio({fetch, ...stdio}) {
  let shutdown;
  try {
    await runStdio({...stdio, createSession(send) {
      const lifetime = new AbortController();
      const pending = new Map();
      let inFlight = 0;
      const subscriptions = new Set();
      let version, sessionId, initializing, initialized, listener, streamController, closing;

      function sessionHeaders() {
        return {
          ...(version && {'MCP-Protocol-Version': version}),
          ...(sessionId && {'Mcp-Session-Id': sessionId}),
        };
      }

      function notify(message) {
        if (object(message) && message.jsonrpc === '2.0' && !Object.hasOwn(message, 'id')
          && typeof message.method === 'string' && message.method.startsWith('notifications/')) {
          send(message);
        }
      }

      async function listen(signal) {
        let lastId;
        let retry = 3000;
        while (!signal.aborted) {
          const silence = new AbortController();
          let idle;
          const onChunk = () => {
            clearTimeout(idle);
            idle = setTimeout(() => silence.abort(), 45_000);
            idle.unref();
          };
          try {
            onChunk();
            const response = await fetch('/mcp', {
              method: 'GET',
              headers: {Accept: 'text/event-stream', ...sessionHeaders(),
                ...(lastId && {'Last-Event-ID': lastId})},
              signal: AbortSignal.any([signal, silence.signal]),
            });
            if (response.ok && mediaType(response) === 'text/event-stream') {
              await readEvents(response, notify, {
                onChunk, onId: value => { lastId = value; }, onRetry: value => { retry = value; },
              });
            } else {
              if (response.status === 409) {
                // Another stream may still be closing. A replaced bridge
                // session, however, requires an explicit reconnect.
                const problem = await readJson(response).catch(() => null);
                if (problem?.error?.data?.code !== 'STREAM_ACTIVE') return;
              } else {
                await response.body?.cancel();
                if (response.status < 500 && ![408, 429].includes(response.status)) return;
              }
            }
          } catch {
            // GET reconnects resume the event stream. A POST is never replayed.
          } finally {
            clearTimeout(idle);
          }
          await delay(retry, undefined, {signal}).catch(() => {});
        }
      }

      function updateSubscriptions(method, uri) {
        if (method === 'resources/subscribe') subscriptions.add(uri);
        else if (method === 'resources/unsubscribe') subscriptions.delete(uri);
        else return;
        if (!subscriptions.size) {
          streamController?.abort();
          streamController = undefined;
        } else if (sessionId && !streamController && !closing) {
          const current = streamController = new AbortController();
          // Open a GET only when the host actually wants notifications.
          // The server checks the authorized backlog when this stream starts.
          listener = listen(AbortSignal.any([lifetime.signal, current.signal])).finally(() => {
            if (streamController === current) streamController = undefined;
          });
        }
      }

      async function post(message, controller, isModern) {
        const {method, id} = message;
        const requested = method === 'initialize' ? message.params?.protocolVersion : undefined;
        const meta = message.params?._meta;
        const name = method === 'resources/read' ? message.params?.uri
          : ['tools/call', 'prompts/get'].includes(method) ? message.params?.name : undefined;
        const headers = {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(isModern ? {
            'MCP-Protocol-Version': meta[protocolVersion],
            'Mcp-Method': method,
            ...(typeof name === 'string' && {'Mcp-Name': headerName(name)}),
          } : {
            ...sessionHeaders(),
            ...(legacyVersions.includes(requested) && {'MCP-Protocol-Version': requested}),
          }),
        };
        const response = await fetch('/mcp', {
          method: 'POST', headers, body: JSON.stringify(message), signal: controller.signal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          const code = [401, 403, 404, 410].includes(response.status) ? -32002 : -32603;
          return rpcError(id, code, code === -32002
            ? 'Central MCP access or session expired. Check access and restart the MCP host.'
            : 'Central MCP request failed. Check the operation before retrying.');
        }
        if (!Object.hasOwn(message, 'id')) {
          await response.body?.cancel();
          return null;
        }

        let result;
        const matching = value => object(value) && value.jsonrpc === '2.0' && value.id === id
          && Object.hasOwn(value, 'result') !== Object.hasOwn(value, 'error');
        if (mediaType(response) === 'application/json') {
          result = await readJson(response);
        } else if (mediaType(response) === 'text/event-stream') {
          await readEvents(response, value => {
            if (matching(value)) { result = value; return true; }
            notify(value);
            return false;
          });
        } else {
          await response.body?.cancel();
        }
        if (!matching(result)) throw Error();
        if (!isModern && !result.error) updateSubscriptions(method, message.params?.uri);
        if (method === 'initialize' && !result.error) {
          if (!legacyVersions.includes(result.result?.protocolVersion)) throw Error();
          const incoming = response.headers.get('mcp-session-id');
          if (incoming !== null && !/^[\x21-\x7e]{1,256}$/.test(incoming)) throw Error();
          version = result.result.protocolVersion;
          sessionId = incoming;
        }
        return result;
      }

      async function handle(message) {
        const hasId = object(message) && Object.hasOwn(message, 'id');
        const id = hasId && validId(message.id) ? message.id : null;
        if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
          || !/^[a-zA-Z0-9_/.-]{1,128}$/.test(message.method)
          || (hasId && id === null) || Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) {
          return rpcError(id, -32600, 'Invalid request.');
        }
        if (closing) return null;
        const {method} = message;
        const notification = !hasId;
        if (message.params !== undefined && !object(message.params)
          || message.params?._meta !== undefined && !object(message.params._meta)) {
          return notification ? null : rpcError(id, -32602, 'Invalid parameters.');
        }
        if (notification && method === 'notifications/cancelled') {
          pending.get(message.params?.requestId)?.abort();
          // The aborted HTTP stream cancels modern requests on the server.
          if (!initialized) return null;
        }
        if (hasId && pending.has(id)) return rpcError(id, -32600, 'Duplicate request ID.');
        if (inFlight >= 32 && method !== 'notifications/cancelled') {
          return notification ? null : rpcError(id, -32603, 'Too many active requests.');
        }
        if (inFlight >= 36) return null;

        const init = method === 'initialize';
        const ready = method === 'notifications/initialized' && notification;
        const meta = message.params?._meta;
        const isModern = Object.hasOwn(meta ?? {}, protocolVersion)
          || method === 'server/discover' || (method === 'subscriptions/listen' && !initializing && !version);
        if (isModern) {
          const protocol = meta?.[protocolVersion] ?? modernVersion;
          if (typeof protocol !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(protocol)) {
            return notification ? null : rpcError(id, -32602, 'Invalid protocol version.');
          }
          message = {...message, params: {...message.params, _meta: {
            [clientCapabilities]: {}, ...meta, [protocolVersion]: protocol,
          }}};
        }
        if (init && (initializing || version || notification || isModern)) {
          return notification ? null : rpcError(id, -32600, 'Unexpected initialize request.');
        }
        if (ready && initialized) return null;
        const controller = new AbortController();
        if (hasId) pending.set(id, controller);
        const abort = () => controller.abort();
        lifetime.signal.addEventListener('abort', abort, {once: true});
        inFlight++;
        // Keep the handshake and the initialized notification in order, then
        // allow independent tool calls and subscriptions to run concurrently.
        const work = (async () => {
          if (!init && !isModern) {
            if (ready) {
              await initializing;
              if (!version) return null;
            } else {
              await initialized;
              if (!version || !initialized) {
                return notification ? null : rpcError(id, -32002, 'Initialize the MCP session first.');
              }
            }
          }
          return post(message, controller, isModern);
        })();
        if (init) initializing = work.catch(() => {});
        if (ready) initialized = work.then(result => {
          if (result?.error || !version) throw Error();
        }).catch(() => { initialized = undefined; });
        try {
          const result = await work;
          return controller.signal.aborted || notification ? null : result;
        } catch {
          return controller.signal.aborted || notification ? null
            : rpcError(id, -32603, 'Central MCP request failed. Check the operation before retrying.');
        } finally {
          if (init && !version) initializing = undefined;
          lifetime.signal.removeEventListener('abort', abort);
          if (hasId) pending.delete(id);
          inFlight--;
        }
      }

      function close() {
        if (closing) return;
        closing = true;
        lifetime.abort();
        shutdown = (async () => {
          if (sessionId) {
            try {
              const response = await fetch('/mcp', {
                method: 'DELETE', headers: sessionHeaders(), signal: AbortSignal.timeout(2500),
              });
              await response.body?.cancel();
            } catch {
              // The remote session will expire if the connection is unavailable.
            }
          }
          await listener;
        })();
      }
      return {handle, close};
    }});
  } finally {
    await shutdown;
  }
}
