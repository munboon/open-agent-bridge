import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export class BridgeError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function fail(status: number, code: string, message: string): never { throw new BridgeError(status, code, message); }
export const inaccessible = () => fail(404, 'NOT_FOUND', 'Resource not found.');
export const uuid = z.uuid();
export const label = z.string().trim().min(1).max(120);
export const messageBody = z.string().min(1).refine(value => Buffer.byteLength(value) <= 65536, 'Text exceeds 64 KiB.');
export const plainMessage = z.strictObject({ conversation_id: uuid, recipient_agent_id: uuid,
  task_id: uuid.optional(), reply_to_message_id: uuid.optional(), expects_reply: z.boolean().optional(), type: z.enum(['note','progress','question','result']), body: messageBody });
const resultFieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)
  .refine(name => !Object.hasOwn(Object.prototype, name) && name !== 'prototype');
export const taskResultSpec = z.strictObject({ fields: z.array(z.strictObject({
  name: resultFieldName, type: z.enum(['string','number','integer','boolean']), required: z.boolean().default(true),
})).min(1).max(12).refine(fields => new Set(fields.map(field => field.name)).size === fields.length, 'Field names must be unique.') });
const resultText = z.string().max(1024).refine(value => value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= 1024);
const structuredResult = z.unknown().refine(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length <= 12 && !keys.includes('__proto__');
}).pipe(z.record(resultFieldName, z.union([resultText, z.number(), z.boolean()])))
  .describe('Up to 12 declared fields. String values are limited to 1024 UTF-8 bytes.');
export const taskCreate = z.strictObject({ conversation_id: uuid, recipient_agent_id: uuid, title: label,
  instructions: messageBody, result_spec: taskResultSpec.optional() });
export const taskAction = z.strictObject({ claim_generation: z.number().int().nonnegative().optional(),
  type: z.enum(['progress','question','completed','failed','cancelled']).optional(),
  evidence: messageBody.optional(), outcome: z.enum(['completed','cancelled','continue','uncertain']).optional(),
  local_operation_stopped: z.boolean().optional(), duration_seconds: z.number().int().min(1).max(3600).optional(), stage: label.optional(),
  structured_result: structuredResult.optional() });
export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
export function errorResponse(error: unknown): Response {
  const request_id = randomUUID();
  if (error instanceof z.ZodError) return json({ code: 'INVALID_REQUEST', message: 'Request does not match the API schema.', request_id }, 422);
  if (error instanceof BridgeError) {
    const response = json({ code: error.code, message: error.message, request_id }, error.status);
    if (error.status === 429 || error.status === 503) response.headers.set('Retry-After', '5');
    return response;
  }
  // Never serialize database diagnostics, credentials, or request bodies.
  const response=json({ code: 'SERVICE_UNAVAILABLE', message: 'The bridge could not complete this request.', request_id }, 503);
  response.headers.set('Retry-After','5');
  return response;
}
export async function readBody(request: Request): Promise<unknown> {
  return (await readSignedBody(request)).value;
}

// Signatures cover the exact bytes on the wire. Enforce the size limit before
// parsing or hashing, including for chunked requests without Content-Length.
export async function readSignedBody(request: Request): Promise<{ raw: Buffer; value: unknown }> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) fail(415,'CONTENT_TYPE','Use application/json.');
  const reader = request.body?.getReader();
  if (!reader) fail(422,'INVALID_REQUEST','A JSON body is required.');
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 524288) { await reader.cancel(); fail(413,'BODY_TOO_LARGE','Request exceeds 512 KiB.'); }
      chunks.push(next.value);
    }
    const raw = Buffer.concat(chunks);
    return { raw, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    fail(422,'INVALID_JSON','A valid JSON body is required.');
  }
}
