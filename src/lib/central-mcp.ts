// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import type { Pool } from 'pg';
import { z } from 'zod';
import { accessFrom, agentTransaction, digest, recordAttempt, type AgentAccess } from './agent-auth';
import { claimEnrollment } from './agent-enrollment';
import {
  accepts, checkMcpOrigin, inspectRequest, mcpError, mcpFailure, parseEnvelope,
  type Envelope, type ResponseId,
} from './central-mcp-http';
import { sessionBinding, sessionRequest, statelessRequest } from './central-mcp-sessions';
import { fail, json, readSignedBody, uuid } from './protocol';
import { proofFrom } from './request-proof';

// Mirrors the standalone client's binding. Never import the client here.
// It owns local files and tools that must stay outside the server runtime.
function mcpBinding(origin: string, headers: Headers) {
  const names = ['mcp-session-id','mcp-protocol-version','mcp-method','mcp-name','last-event-id'];
  return 'mcp-' + digest(JSON.stringify([origin,...names.map(name => headers.get(name) ?? '')]));
}

const enrollment = z.strictObject({
  name: z.literal('register_agent'),
  arguments: z.strictObject({public_key:z.string().min(1).max(512),agent_id:uuid.optional()}),
  _meta: z.record(z.string(), z.unknown()),
});

// Registration is the only operation before a signed bridge session exists.
// A new credential proves possession with the proposed public key. A retry
// uses the existing binding, so another device cannot claim the same prompt.
async function register(database: Pool, access: AgentAccess, message: Envelope) {
  const {arguments: input} = enrollment.parse(message.params);
  const result = await agentTransaction(database, {...access, enrollment:true}, async (client, who) => {
    if (input.agent_id && input.agent_id !== who.id) fail(403,'AGENT_MISMATCH','Use the assigned agent identity.');
    return claimEnrollment(client,who,access,{public_key:input.public_key});
  },false);
  return json({
    jsonrpc:'2.0', id:message.id, result:{
      content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,resultType:'complete',
      _meta:{'io.modelcontextprotocol/serverInfo':{name:'open-agent-bridge',version:'0.1.0'}},
    },
  });
}

export async function handleCentralMcp(request: Request, database: Pool): Promise<Response> {
  let id: ResponseId = null;
  try {
    const origin = checkMcpOrigin(request);
    const { method, headers } = request;
    if (!['GET','POST','DELETE'].includes(method)) return mcpError(405,-32600,'Use a supported MCP method.');
    const access = accessFrom(request);
    await recordAttempt(database,access.token);
    if (!headers.has('x-bridge-proof') || headers.get('idempotency-key') !== mcpBinding(origin,headers))
      fail(401,'KEY_PROOF_REQUIRED','Sign this request with the agent installation.');
    let message: Envelope | undefined;
    if (method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(headers.get('content-type') ?? ''))
        fail(415,'CONTENT_TYPE','Use application/json.');
      const { raw, value } = await readSignedBody(request);
      access.proof = proofFrom(request,raw);
      message = parseEnvelope(value);
      id = message.id ?? null;
    } else {
      // Next.js can wrap a bodyless DELETE in an empty ReadableStream.
      // Reject actual bytes, including a chunked body with no declared size.
      if (request.body) {
        const reader = request.body.getReader();
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value.byteLength) {
              await reader.cancel();
              fail(400,'INVALID_REQUEST','Omit the message body.');
            }
          }
        } finally { reader.releaseLock(); }
      }
      access.proof = proofFrom(request,Buffer.alloc(0));
    }

    const transport = inspectRequest(headers,message);
    const registration = message?.method === 'tools/call' && message.params?.name === 'register_agent';
    if (method === 'POST' && (!accepts(headers,'application/json') || !accepts(headers,'text/event-stream')))
      fail(406,'NOT_ACCEPTABLE','Accept application/json and text/event-stream.');
    if (method === 'GET' && !accepts(headers,'text/event-stream')) fail(406,'NOT_ACCEPTABLE','Accept text/event-stream.');
    if (message && registration && !(transport instanceof Response) && transport.modern)
      return await register(database,access,message);

    const context = await agentTransaction(database, access, async (_client,who) => ({
      database,access,agentId:who.id,projectId:who.project_id,binding:sessionBinding(who),
    }));
    if (transport instanceof Response) return transport;
    if (transport.modern && message) return await statelessRequest(request,context,message);
    return await sessionRequest(request,context,message,transport.sessionId,transport.version);
  } catch (error) {
    return mcpFailure(error,id);
  }
}
