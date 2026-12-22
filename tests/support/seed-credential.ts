// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import type { Pool } from 'pg';
import { signedHeaders } from '../../scripts/bridge-client.mjs';
import { accessDays, accessExpiry } from '../../src/lib/access-duration';
import { handleAgentRequest } from '../../src/lib/agent-api';
import { newCredential, type AgentAccess } from '../../src/lib/agent-auth';
import { proofFrom } from '../../src/lib/request-proof';

const devices = new Map<string, {privateKey:KeyObject; device:{os:string;machine:string;installation:string}}>();
const origin = 'http://127.0.0.1';

/** Create an already enrolled test installation. Use issueEnrollment to test registration itself. */
export async function seedCredential(database: Pool, agentId: string, days: number | null = 30) {
  const url = URL.parse(database.options.connectionString ?? '');
  if (!url || !['postgresql:','postgres:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
    || url.port !== '55442' || url.username !== 'oab_test' || url.pathname !== '/oab_test' || url.search || url.hash) {
    throw new Error('Only the isolated project test database is permitted.');
  }
  const credential = newCredential();
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const device = {os:'linux',machine:randomBytes(32).toString('hex'),installation:randomUUID()};
  const expires_at = accessExpiry(accessDays.parse(days));
  await database.query(`WITH agent AS (
    UPDATE bridge_agents SET key_bound=true WHERE id=$2 RETURNING id
  ) INSERT INTO bridge_credentials(id,agent_id,digest,expires_at,enrollment_expires_at,public_key,bound_at,device_required,device_binding)
    VALUES($1,(SELECT id FROM agent),$3,$4,now()+interval '30 minutes',$5,now(),true,$6)`,
    [credential.id,agentId,credential.digest,expires_at,publicKey.export({format:'pem',type:'spki'}),JSON.stringify(device)]);
  devices.set(credential.token,{privateKey,device});
  return { id:credential.id,token:credential.token,expires_at };
}

export function fixtureHeaders(token:string,session:string|null|undefined,method:string,target:string,raw='',key=''):Record<string,string> {
  const identity = devices.get(token);
  if (identity) return signedHeaders({...identity,token,session},method,target,raw,key);
  return {Authorization:'Bearer '+token,'Content-Type':'application/json',
    ...(session?{'X-Bridge-Session':session}:{}),...(key?{'Idempotency-Key':key}:{})};
}

export function fixtureAccess(token:string,session?:string|null):AgentAccess {
  const target='/api/v1/bootstrap';
  const headers=fixtureHeaders(token,session,'GET',target);
  return {token,session,proof:proofFrom(new Request(origin+target,{headers}),Buffer.alloc(0))};
}

/** Use the actual HTTP handler, including challenge, proof validation, fencing and admission. */
export async function fixtureRequest(database:Pool,token:string,session:string|null|undefined,path:string,
  body?:unknown,key?:string,signal?:AbortSignal):Promise<Response> {
  const target=path.startsWith('/api/v1/')?path:'/api/v1/'+path;
  if(target==='/api/v1/sessions' && body && typeof body==='object' && !('challenge' in body) && devices.has(token)){
    const response=await fixtureRequest(database,token,session,'sessions/challenge',{},undefined,signal);
    if(!response.ok)return response;
    body={...body,challenge:(await response.json()).challenge};
  }
  const method=body===undefined?'GET':'POST';
  const raw=JSON.stringify(body);
  const headers=fixtureHeaders(token,session,method,target,raw,key);
  return handleAgentRequest(new Request(origin+target,{method,headers,body:raw,signal}),database);
}
