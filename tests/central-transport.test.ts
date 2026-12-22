// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import {generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {centralFetch, mcpBinding} from '../scripts/bridge-client.mjs';
import {handleCentralMcp} from '../src/lib/central-mcp';
import {accepts, inspectRequest, modernVersion, parseEnvelope} from '../src/lib/central-mcp-http';

const origin = 'https://bridge.example.test';
const endpoint = origin + '/mcp';
const meta = {
  'io.modelcontextprotocol/protocolVersion': modernVersion,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const headers = {
  'MCP-Protocol-Version': modernVersion, 'Mcp-Method':'resources/read', 'Mcp-Name':'bridge://agent/status',
};
const message = {
  jsonrpc:'2.0', id:1, method:'resources/read', params:{_meta:meta,uri:headers['Mcp-Name']},
} as const;
function identity() {
  return {
    origin,agentId:randomUUID(), session:randomUUID(), token:randomBytes(32).toString('hex'),
    privateKey:generateKeyPairSync('ed25519').privateKey, device:{installation:randomUUID()},
  };
}

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

describe('shared signed HTTP endpoint',()=>{
  it('refuses anonymous discovery, cross-origin requests, and credential-bearing URLs before routing',async()=>{
    vi.stubEnv('BETTER_AUTH_URL',origin);
    const pool={} as Pool;
    for (const method of ['GET','POST','DELETE']) {
      const result=await handleCentralMcp(new Request(endpoint,{method}),pool);
      expect(result.status).toBe(401);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(result.headers.get('www-authenticate')).toContain('Bridge-Signature');
      expect(await result.text()).not.toMatch(/tools|agents|credentials|session_id/);
    }
    for (const [name, value] of [['Origin','null'],['Origin','https://different.example.test'],['Host','other.example.test']])
      expect((await handleCentralMcp(new Request(endpoint,{headers:{[name]:value}}),pool)).status).toBe(403);
    expect((await handleCentralMcp(new Request(endpoint+'?access=unexpected'),pool)).status).toBe(404);
    expect((await handleCentralMcp(new Request(endpoint,{method:'OPTIONS'}),pool)).status).toBe(405);
  });

  it('rejects destinations outside the enrolled endpoint without calling fetch',async()=>{
    const send=vi.fn();
    vi.stubGlobal('fetch',send);
    for (const target of ['https://elsewhere.example.test/mcp','//elsewhere.example.test/mcp','/mcp?query=1','/mcp#x','/api/v1','/mcp/'])
      await expect(centralFetch(identity(),target)).rejects.toThrow();
    await expect(centralFetch(identity(),endpoint,{method:'POST',body:'['})).rejects.toThrow();
    await expect(centralFetch({...identity(), origin:'http://192.0.2.1'}, '/mcp')).rejects.toThrow(/HTTPS/);
    expect(send).not.toHaveBeenCalled();
  });

  it('binds routing headers to one signature and isolates credentials from host headers',async()=>{
    const config=identity();
    const observed:Headers[]=[];
    vi.stubGlobal('fetch',async (input:string,init:RequestInit)=>{
      expect(input).toBe(endpoint);
      expect(init.redirect).toBe('error');
      expect(init.credentials).toBe('omit');
      observed.push(new Headers(init.headers));
      return new Response(null,{status:202});
    });
    const request=()=>new Request(endpoint,{method:'POST',headers:{...headers,Authorization:'untrusted',Cookie:'do-not-forward','X-Bridge-Device':'wrong'},body:JSON.stringify(message)});
    await centralFetch(config,request());
    await centralFetch(config,request());
    const [first,other]=observed;
    expect(first.get('Authorization')==='Bearer '+config.token).toBe(true);
    expect(first.has('cookie')).toBe(false);
    expect(first.get('x-bridge-device')===JSON.stringify(config.device)).toBe(true);
    expect(first.get('x-bridge-nonce')===other.get('x-bridge-nonce')).toBe(false);
    expect(first.get('idempotency-key')===mcpBinding(origin,first)).toBe(true);
    for (const key of ['mcp-session-id','mcp-protocol-version','mcp-method','mcp-name','last-event-id']) {
      const altered=new Headers(first);
      altered.set(key,'changed');
      expect(mcpBinding(origin,altered)===mcpBinding(origin,first)).toBe(false);
    }
  });

  it('validates a stateless request and its mirrored resource name, including encoded names',async()=>{
    const parsed=parseEnvelope(message);
    for(const name of [message.params.uri,'=?base64?'+Buffer.from(message.params.uri).toString('base64')+'?=']){
      expect(inspectRequest(new Headers({...headers,'Mcp-Name':name}),parsed)).toMatchObject({modern:true,sessionId:null});
    }
    for (const [name,value] of [['Mcp-Name','other'],['Mcp-Method','tools/call'],['Mcp-Session-Id','unexpected'],['Mcp-Name','=?base64?invalid?=']]) {
      const result=inspectRequest(new Headers({...headers,[name]:value}),parsed) as Response;
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({error:{code:-32020}});
    }
    const unsupported=inspectRequest(new Headers({...headers,'MCP-Protocol-Version':'2099-12-31'}),parsed) as Response;
    expect(await unsupported.json()).toMatchObject({error:{code:-32022}});
    expect(accepts(new Headers({accept:'application/json, text/event-stream; q=0.0'}),'text/event-stream')).toBe(false);
    expect(()=>parseEnvelope([message])).toThrow();
    expect(()=>parseEnvelope({...message,id:null})).toThrow();
    expect(()=>parseEnvelope({jsonrpc:'2.0',method:'tools/call'})).toThrow();
  });
});
