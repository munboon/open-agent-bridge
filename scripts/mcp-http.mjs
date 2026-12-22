// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMcpSession } from './mcp-protocol.mjs';

const endpoint = '/mcp';
const supportedVersions = new Set(['2025-06-18', '2025-11-25']);
const maxRequestBytes = 256 * 1024;
const maxResponseBytes = 2 * 1024 * 1024;
const maxSessions = 8;
const maxPendingPosts = 8;
const idleSessionMs = 15 * 60_000;
const maxSessionMs = 8 * 60 * 60_000;
// The transport must outlive the tool's requested wait, including renewals.
// Keep ordinary POSTs bounded and reject attempts to stretch the limit.
const waitingTools = new Set(['pending_requests', 'send_message', 'reply', 'wait_for_reply', 'wait_for_task']);
export function requestDeadlineMs(message) {
  const seconds = message?.params?.arguments?.wait_seconds;
  if (message?.method !== 'tools/call' || !waitingTools.has(message.params?.name)
      || !Number.isInteger(seconds) || seconds < 0 || seconds > 120) return 40_000;
  return Math.max(40_000, seconds * 1000 + 20_000);
}
const heartbeatMs = 15_000;
// Leave room for discovery, subscriptions and a short series of read/reply pairs.
const rateBurst = 64;
const refillPerMs = 2 / 1000;
const secretFormat = /^[A-Za-z0-9_-]{43}$/;
const jsonType = 'application/json';
const eventType = 'text/event-stream';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readFileBounded(path, limit, name, privateFile = true) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error();
    if (privateFile && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) throw new Error();

    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
      if (!bytesRead) return buffer.subarray(0, size);
      size += bytesRead;
    }
    throw new Error();
  } catch {
    const requirement = privateFile ? 'Use an owner-only regular file.' : 'Use a regular file.';
    throw new Error(`Cannot read the MCP HTTP ${name}. ${requirement}`);
  } finally {
    await handle?.close();
  }
}

function decodeUtf8(buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}

function hostAuthority(host) {
  return isIP(host) === 6 ? `[${host}]` : host;
}

function isListenerHost(host) {
  if (typeof host !== 'string' || host.length > 253) return false;
  if (!isIP(host) && !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  // Reject alternate numeric spellings that HTTP clients may normalize differently.
  try {
    return new URL(`https://${hostAuthority(host)}`).hostname === hostAuthority(host);
  } catch {
    return false;
  }
}

function validOrigin(origin) {
  if (typeof origin !== 'string') return false;
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin;
  } catch {
    return false;
  }
}

async function loadConfig(configPath) {
  if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW) {
    throw new Error('MCP HTTP requires POSIX file ownership checks.');
  }
  if (typeof configPath !== 'string' || !configPath) throw new Error('An MCP HTTP config file is required.');
  const path = resolve(configPath);
  const configBytes = await readFileBounded(path, 16 * 1024, 'config');
  let config;
  try {
    config = JSON.parse(decodeUtf8(configBytes));
  } catch {
    throw new Error('Invalid MCP HTTP config JSON.');
  }

  if (!isObject(config) || Object.keys(config).some((key) =>
    !['host', 'port', 'tokenFile', 'tls', 'allowedOrigins'].includes(key))) {
    throw new Error('Invalid MCP HTTP config fields.');
  }
  const { host = '127.0.0.1', port = 8765, tokenFile, tls, allowedOrigins = [] } = config;
  if (!isListenerHost(host) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid MCP HTTP listener address.');
  }
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length > 16 || !allowedOrigins.every(validOrigin)) {
    throw new Error('MCP HTTP allowedOrigins must contain up to 16 exact HTTP or HTTPS origins.');
  }

  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!loopback && tls === undefined) throw new Error('A non-loopback MCP HTTP listener requires TLS.');
  const bindAddress = host === 'localhost' ? '127.0.0.1' : isIP(host) ? host : (await lookup(host)).address;
  if (['0.0.0.0', '::', '::ffff:0:0', '::ffff:0.0.0.0'].includes(bindAddress)) {
    throw new Error('MCP HTTP requires a specific bind address.');
  }

  function filePath(value, name) {
    if (typeof value !== 'string' || !value || value.includes('\0')) {
      throw new Error(`Invalid MCP HTTP ${name} path.`);
    }
    return resolve(dirname(path), value);
  }

  const token = (await readFileBounded(filePath(tokenFile, 'token file'), 256, 'token file'))
    .toString('utf8').replace(/\r?\n$/, '');
  if (!secretFormat.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token) {
    throw new Error('The MCP HTTP token must encode 32 random bytes as base64url.');
  }
  let tlsOptions;
  if (tls !== undefined) {
    if (!isObject(tls) || Object.keys(tls).some((key) => !['certFile', 'keyFile'].includes(key))) {
      throw new Error('Invalid MCP HTTP TLS config.');
    }
    const cert = await readFileBounded(filePath(tls.certFile, 'TLS certificate'), 256 * 1024, 'TLS certificate', false);
    const key = await readFileBounded(filePath(tls.keyFile, 'TLS key'), 64 * 1024, 'TLS key');
    tlsOptions = { cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10_000 };
  }

  return { host, bindAddress, port, allowedOrigins: new Set(allowedOrigins), token: Buffer.from(token), tlsOptions };
}

function authorized(value, expected) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(value ?? '')?.[1];
  return token !== undefined && timingSafeEqual(Buffer.from(token), expected);
}

function accepts(header, mediaType) {
  return (header ?? '').split(',').some((entry) => {
    const [type, ...parameters] = entry.trim().toLowerCase().split(';');
    return type.trim() === mediaType && !parameters.some((parameter) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter));
  });
}

function finish(response, status, body = '', headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  if (status >= 400) response.setHeader('Connection', 'close');
  response.writeHead(status, headers);
  response.end(body);
}

function json(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > maxResponseBytes) return finish(response, 500, 'MCP response exceeds the size limit.');
  finish(response, status, body, { 'Content-Type': jsonType, ...headers });
}

function requestError(response, code, message) {
  json(response, 400, { jsonrpc: '2.0', id: null, error: { code, message } });
}

async function readMessage(request, response) {
  if (Number(request.headers['content-length']) > maxRequestBytes) {
    finish(response, 413, 'MCP request exceeds the size limit.');
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBytes) {
      finish(response, 413, 'MCP request exceeds the size limit.');
      return;
    }
    chunks.push(chunk);
  }
  let message;
  try {
    message = JSON.parse(decodeUtf8(Buffer.concat(chunks, size)));
  } catch {
    requestError(response, -32700, 'Invalid JSON.');
    return;
  }
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    requestError(response, -32600, 'Expected one JSON-RPC 2.0 message.');
    return;
  }
  return message;
}

function sendEvent(stream, event) {
  if (!stream || stream.destroyed || stream.writableEnded) return;
  if (!stream.write(event)) stream.destroy();
}

const singletonHeaders = [
  'host', 'origin', 'authorization', 'content-type', 'content-encoding', 'mcp-session-id', 'mcp-protocol-version',
];

export async function startMcpHttp({ serverOptions, configPath, signal }) {
  signal?.throwIfAborted();
  const config = await loadConfig(configPath);
  signal?.throwIfAborted();

  const sessions = new Map();
  const sockets = new Set();
  let address;
  let allowedHosts;
  let pendingPosts = 0;
  let remaining = rateBurst;
  let lastRequest = performance.now();
  let closing;
  let heartbeat;

  const httpOptions = {
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 8 * 1024,
    requireHostHeader: true,
  };

  function consumeQuota() {
    const now = performance.now();
    remaining = Math.min(rateBurst, remaining + (now - lastRequest) * refillPerMs);
    lastRequest = now;
    if (remaining < 1) return false;
    remaining -= 1;
    return true;
  }

  function dropSession(session) {
    sessions.delete(session.id);
    session.closed = true;
    session.stream?.end();
    session.protocol.close();
  }

  function expired(session, now) {
    return now - session.lastActive >= idleSessionMs || now - session.created >= maxSessionMs;
  }

  function newSession(origin) {
    const id = randomBytes(32).toString('base64url');
    const now = performance.now();
    const session = { id, origin, created: now, lastActive: now, version: null, stream: null, closed: false };
    session.protocol = createMcpSession({
      ...serverOptions,
      send(message) {
        if (session.stream && !session.closed) {
          const data = JSON.stringify(message);
          if (Buffer.byteLength(data) <= maxResponseBytes) sendEvent(session.stream, `event: message\ndata: ${data}\n\n`);
        }
      },
    });
    sessions.set(id, session);
    return session;
  }

  async function handlePost(response, session, message, initialize) {
    pendingPosts++;
    let timer;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    if (response.destroyed) disconnect();
    const pending = Promise.resolve().then(() => session.protocol.handle(message, controller.signal)).finally(() => {
      pendingPosts--;
    });
    try {
      const result = await Promise.race([
        pending,
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), requestDeadlineMs(message)); }),
      ]);
      if (session.closed) return finish(response, 404, 'Unknown MCP session.');
      if (result === undefined) {
        controller.abort();
        if (initialize) dropSession(session);
        return finish(response, 504, 'MCP request timed out.');
      }
      if (initialize) {
        if (response.destroyed) return dropSession(session);
        const version = result?.result?.protocolVersion;
        if (supportedVersions.has(version)) {
          session.version = version;
          return json(response, 200, result, { 'Mcp-Session-Id': session.id });
        }
        dropSession(session);
        if (result?.error) return json(response, 200, result);
        return finish(response, 400, 'Unable to negotiate an MCP HTTP protocol version.');
      }
      if (result === null) return finish(response, 202);
      json(response, 200, result);
    } catch {
      if (initialize && !session.closed) dropSession(session);
      finish(response, 500, 'MCP request failed.');
    } finally {
      clearTimeout(timer);
      response.off('close', disconnect);
    }
  }

  async function route(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const headers = request.headers;
    if (singletonHeaders.some((name) => (request.headersDistinct[name]?.length ?? 0) > 1)) {
      return finish(response, 400, 'Duplicate MCP HTTP header.');
    }
    if (!allowedHosts?.has(headers.host) || (headers.origin !== undefined && !config.allowedOrigins.has(headers.origin))) {
      return finish(response, 403, 'MCP HTTP host or origin is not allowed.');
    }
    if (request.url !== endpoint) return finish(response, 404);
    if (!authorized(headers.authorization, config.token)) {
      return finish(response, 401, 'MCP HTTP bearer authentication is required.', { 'WWW-Authenticate': 'Bearer' });
    }
    if (!consumeQuota()) return finish(response, 429, 'MCP HTTP request limit reached.', { 'Retry-After': '1' });

    const method = request.method;
    if (!['POST', 'GET', 'DELETE'].includes(method)) {
      return finish(response, 405, '', { Allow: 'POST, GET, DELETE' });
    }
    const version = headers['mcp-protocol-version'];
    if (version !== undefined && !supportedVersions.has(version)) {
      return finish(response, 400, 'Unsupported MCP HTTP protocol version.');
    }
    const sessionId = headers['mcp-session-id'];
    let session;
    if (sessionId !== undefined) {
      if (!secretFormat.test(sessionId)) return finish(response, 400, 'Invalid MCP session ID.');
      session = sessions.get(sessionId);
      if (session && expired(session, performance.now())) {
        dropSession(session);
        session = undefined;
      }
      if (!session?.version) return finish(response, 404, 'Unknown MCP session.');
      if (session.origin !== headers.origin) return finish(response, 403, 'MCP session origin does not match.');
      if (version !== session.version) return finish(response, 400, 'MCP protocol version does not match the session.');
    }

    if (method !== 'POST') {
      if (!session) return finish(response, 400, 'An MCP session ID is required.');
      if (headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) !== 0) {
        return finish(response, 400, 'This MCP HTTP method does not accept a body.');
      }
      if (method === 'DELETE') {
        dropSession(session);
        return finish(response, 204);
      }
      if (!accepts(headers.accept, eventType)) return finish(response, 406, 'GET requires Accept: text/event-stream.');
      if (session.stream) return finish(response, 409, 'The MCP session already has an event stream.');
      session.lastActive = performance.now();
      session.stream = response;
      response.once('close', () => {
        if (session.stream === response) session.stream = null;
      });
      response.writeHead(200, { 'Content-Type': eventType });
      sendEvent(response, 'retry: 3000\n\n');
      session.protocol.resumeSubscriptions();
      return;
    }

    if (!accepts(headers.accept, jsonType) || !accepts(headers.accept, eventType)) {
      return finish(response, 406, 'POST requires Accept: application/json, text/event-stream.');
    }
    if (headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== jsonType ||
        (headers['content-encoding'] !== undefined && headers['content-encoding'] !== 'identity')) {
      return finish(response, 415, 'POST requires an uncompressed JSON body.');
    }
    const message = await readMessage(request, response);
    if (!message || closing || response.destroyed) return;
    if (message.method === 'server/discover' ||
        Object.hasOwn(message.params?._meta ?? {}, 'io.modelcontextprotocol/protocolVersion')) {
      return finish(response, 400, 'This MCP HTTP endpoint requires session-based MCP.');
    }
    const initialize = message.method === 'initialize';
    if (session?.closed) return finish(response, 404, 'Unknown MCP session.');
    if (initialize && (!Object.hasOwn(message, 'id') || session ||
        (version !== undefined && version !== message.params?.protocolVersion))) {
      return finish(response, 400, 'Invalid MCP initialization headers.');
    }
    if (!initialize && !session) return finish(response, 400, 'An MCP session ID is required.');
    if (typeof message.method !== 'string') return requestError(response, -32600, 'Expected an MCP request or notification.');
    if (!Object.hasOwn(message, 'id')) {
      await session.protocol.handle(message);
      return finish(response, 202);
    }
    if (pendingPosts >= maxPendingPosts || (initialize && sessions.size >= maxSessions)) {
      return finish(response, 503, 'MCP HTTP capacity reached.', { 'Retry-After': '5' });
    }
    if (initialize) session = newSession(headers.origin);
    session.lastActive = performance.now();
    await handlePost(response, session, message, initialize);
  }

  const listener = (request, response) => {
    route(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else finish(response, 500, 'MCP HTTP request failed.');
    });
  };
  let server;
  try {
    server = config.tlsOptions
      ? createHttpsServer({ ...httpOptions, ...config.tlsOptions }, listener)
      : createHttpServer(httpOptions, listener);
  } catch {
    throw new Error('Cannot configure the MCP HTTP listener. Check the TLS certificate and key.');
  }
  server.maxConnections = 32;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  // Reject Expect before Node can send a 100 Continue response.
  server.on('checkContinue', (_request, response) => finish(response, 417));
  server.on('checkExpectation', (_request, response) => finish(response, 417));

  function close() {
    if (closing) return closing;
    clearInterval(heartbeat);
    signal?.removeEventListener('abort', close);
    closing = new Promise((resolve) => server.close(() => resolve()));
    for (const session of sessions.values()) dropSession(session);
    for (const socket of sockets) socket.destroy();
    return closing;
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: config.bindAddress, port: config.port }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('Cannot determine the MCP HTTP listener address.');
    const authority = `${hostAuthority(config.host)}:${bound.port}`;
    const origin = new URL(`${config.tlsOptions ? 'https' : 'http'}://${authority}`);
    allowedHosts = new Set([origin.host, authority]);
    address = { host: config.host, port: bound.port, url: origin.origin + endpoint };
    if (signal?.aborted) {
      await close();
      signal.throwIfAborted();
    }
  } catch (error) {
    await close();
    throw error;
  }

  heartbeat = setInterval(() => {
    const now = performance.now();
    for (const session of sessions.values()) {
      if (expired(session, now)) dropSession(session);
      else sendEvent(session.stream, ': keepalive\n\n');
    }
  }, heartbeatMs);
  heartbeat.unref();
  signal?.addEventListener('abort', close, { once: true });

  return {
    address,
    notify(uri) {
      let delivered = false;
      const now = performance.now();
      for (const session of sessions.values()) {
        if (expired(session, now)) {
          dropSession(session);
          continue;
        }
        const stream = session.stream;
        if (stream && !stream.destroyed && !stream.writableEnded &&
            session.protocol.notify(uri) && !stream.destroyed) {
          delivered = true;
        }
      }
      return delivered;
    },
    close,
  };
}
