import {randomUUID} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import {connectionGuide, issueEnrollment, notificationGuide} from '../src/lib/agent-enrollment';
import type {Transaction} from '../src/lib/db';

function fixture(){
  const query=vi.fn().mockResolvedValueOnce({rows:[{active:true,state:'active',name:'Synthetic agent',role:'development'}]}).mockResolvedValue({rows:[]});
  return {client:{query} as unknown as Transaction, query, owner:{id:randomUUID(),email:'owner@example.test'}, projectId:randomUUID(), agentId:randomUUID()};
}

describe('prompt enrollment',()=>{
  it.each([undefined,'auto','none'] as const)('issues a single code with notifications=%s',async notifications=>{
    const {client,query,owner,projectId,agentId}=fixture();
    const setup=await issueEnrollment(client,owner,projectId,agentId,{notifications});
    const codes=[...setup.prompt.matchAll(/^Enrollment code: (\S+)$/gm)];
    expect(codes.length).toBe(1);
    expect(setup.prompt.split(codes[0][1]).length).toBe(2);
    expect(JSON.stringify(query.mock.calls).includes(codes[0][1])).toBe(false);
    const prompt=setup.prompt.replaceAll(codes[0][1],'[redacted]');
    expect(prompt).toMatch(/install-mcp <config> [a-f0-9]{64}/);
    const origin = new URL(process.env.BETTER_AUTH_URL ?? 'http://127.0.0.1:3220').origin;
    expect(setup.mcp_url).toBe(origin+'/mcp');
    expect(prompt).toContain('MCP URL: '+setup.mcp_url);
    expect(prompt).toContain('node mcp/bridge-mcp.mjs central <config> --enrollment-file <input-file>');
    expect(prompt).toContain('signer calls register_agent');
    expect(prompt).toContain('Call connect');
    expect(prompt).not.toMatch(/--http-config|:8765/);
    expect(prompt).toContain('wait_for_reply');
    expect(prompt.includes('Skip resource subscriptions')).toBe(notifications==='none');
    expect(prompt).not.toMatch(/workspace|project directory/i);
    expect(prompt).toContain('wait <config> [seconds]');
    expect(prompt).toContain('wait <config> 120');
    expect(prompt).toContain('--wait 90');
    expect(prompt).toContain('Answer simple questions once');
    expect(prompt).toContain('reply <config> <id> <text> --followup <stable-key>');
    expect(prompt).toContain('Never start a second listener');
    expect(prompt).toContain('uses the local listener when available');
    expect(prompt).toContain('compose a real model response with reply');
    expect(prompt.includes('--events jsonl')).toBe(notifications!=='none');
    expect(prompt).not.toContain('--codex-thread');
    expect(connectionGuide).toContain('board-catchup');
    expect(notificationGuide).toContain('--codex-thread');
  });

  it('rejects an unknown notification preference before database writes',async()=>{
    const {client,query,owner,projectId,agentId}=fixture();
    await expect(issueEnrollment(client,owner,projectId,agentId,{notifications:'always'})).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
});
