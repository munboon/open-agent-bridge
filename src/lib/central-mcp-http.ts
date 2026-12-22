// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { BridgeError, fail, json } from './protocol';

export const modernVersion = '2026-07-28';
export const sessionVersions = ['2025-11-25', '2025-06-18'];
const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const supported = [modernVersion, ...sessionVersions];
const rpcId = z.union([z.string(), z.number().int().safe()]);
const envelope = z.strictObject({
  jsonrpc: z.literal('2.0'), method: z.string().min(1).max(128), id: rpcId.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type Envelope = z.infer<typeof envelope>;
export type ResponseId = string | number | null;

export function mcpError(status: number, code: number, message: string, id: ResponseId = null, data?: object) {
  const response = json({jsonrpc:'2.0', id, error:{code, message, ...(data && { data })}}, status);
  if (status === 401) response.headers.set('WWW-Authenticate', 'Bridge-Signature realm="Open Agent Bridge"');
  if (status === 405) response.headers.set('Allow', 'POST, GET, DELETE');
  if (status === 429 || status === 503) response.headers.set('Retry-After', '5');
  return response;
}

export function mcpFailure(error: unknown, id: ResponseId) {
  if (error instanceof BridgeError) {
    const code = error.code === 'INVALID_JSON' ? -32700 : error.status === 400 ? -32600 : -32000;
    return mcpError(error.code === 'INVALID_JSON' ? 400 : error.status, code, error.message, id, {code:error.code});
  }
  if (error instanceof z.ZodError) return mcpError(400, -32602, 'Invalid parameters.', id);
  // Do not reflect headers, payloads, secrets or database diagnostics.
  return mcpError(503, -32603, 'The bridge could not complete this request.', id);
}

export function checkMcpOrigin(request: Request) {
  const origin = new URL(process.env.BETTER_AUTH_URL ?? 'http://127.0.0.1:3220');
  const url = new URL(request.url);
  const browserOrigin = request.headers.get('origin');
  // Host may include the public port even when the upstream socket is private.
  // Never infer a public origin from client-controlled forwarded headers.
  const host = request.headers.get('host') ?? url.host;
  if (host.toLowerCase() !== origin.host || (browserOrigin !== null && browserOrigin !== origin.origin))
    fail(403,'ORIGIN_DENIED','Use the configured bridge origin.');
  if (url.pathname !== '/mcp' || url.search) fail(404,'NOT_FOUND','Use the MCP endpoint without query parameters.');
  return origin.origin;
}

export function parseEnvelope(value: unknown) {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) fail(400,'INVALID_RPC','Use one JSON-RPC request or notification.');
  if (parsed.data.id === undefined && !parsed.data.method.startsWith('notifications/'))
    fail(400,'INVALID_RPC','An MCP request ID is required.');
  return parsed.data;
}

export function accepts(headers: Headers, type: string) {
  return (headers.get('accept') ?? '').toLowerCase().split(',').some(part => {
    const [media, ...params] = part.split(';').map(item => item.trim());
    return media === type && !params.some(param => /^q\s*=\s*0(?:\.0*)?$/.test(param));
  });
}

function matchesName(header: string | null, value: unknown) {
  if (typeof value !== 'string' || !header) return false;
  if (!header.startsWith('=?base64?') || !header.endsWith('?=')) return header === value;
  return header === '=?base64?' + Buffer.from(value).toString('base64') + '?=';
}

export function inspectRequest(headers: Headers, message?: Envelope) {
  const version = headers.get('mcp-protocol-version');
  const sessionId = headers.get('mcp-session-id');
  const id = message?.id ?? null;
  const params = message?.params;
  const meta = params?._meta as Record<string,unknown> | undefined;
  const modern = version === modernVersion || meta?.[protocolKey] !== undefined ||
    message?.method === 'server/discover' || message?.method === 'subscriptions/listen';
  if (version !== null && !supported.includes(version))
    return mcpError(400,-32022,'Unsupported protocol version.',id,{supported,requested:version.slice(0,32)});
  if (modern) {
    if (!message) return mcpError(405,-32600,'Use POST with this protocol version.');
    const name = ['tools/call','prompts/get'].includes(message.method) ? params?.name :
      message.method === 'resources/read' ? params?.uri : null;
    if (version !== modernVersion || version !== meta?.[protocolKey] || sessionId !== null ||
      headers.get('mcp-method') !== message.method ||
      (name === null ? headers.has('mcp-name') : !matchesName(headers.get('mcp-name'),name))) {
      return mcpError(400,-32020,'MCP headers do not match the request.',id);
    }
    if (!meta?.[capabilitiesKey] || typeof meta[capabilitiesKey] !== 'object' || Array.isArray(meta[capabilitiesKey]))
      return mcpError(400,-32602,'Client capabilities are required.',id);
    if (message.method === 'initialize') return mcpError(404,-32601,'Method not found.',id);
  } else if (message?.method === 'initialize' && sessionId !== null) {
    return mcpError(400,-32600,'Initialize without a session ID.',id);
  } else if (message?.method !== 'initialize' && !sessionId) {
    return mcpError(400,-32600,'Initialize an MCP session first.',id);
  }
  return { modern, version, sessionId };
}

export function noContent(status = 202) {
  return new Response(null,{ status, headers:{'Cache-Control':'no-store'} });
}
