import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runtimeStatus } from '../src/lib/agent-status';
import { fixtureRequest, seedCredential } from './support/seed-credential';

type Agent = {id:string; token:string; session:string};

it('expires runtime presence independently of the saved delivery policy',()=>{
  const now = new Date('2026-09-10T04:00:00Z');
  const runtime = {adapter:'mcp',mode:'notify',state:'listening',reported_at:now.toISOString(),
    expires_at:new Date(now.getTime()+60000).toISOString()} as const;
  const source = {has_session:true,available:true,generation:2,runtime_state:{...runtime,generation:2}};
  expect(runtimeStatus(source,now)).toEqual({runtime,delivery_policy:'notify'});
  expect(runtimeStatus({...source,generation:3,delivery_policy:'steer'},now)).toEqual({runtime:null,delivery_policy:'steer'});
  expect(runtimeStatus({...source,has_session:false},now).runtime).toBeNull();
  expect(runtimeStatus({...source,available:false},now).runtime).toBeNull();
  expect(runtimeStatus(source,new Date(runtime.expires_at)).runtime).toBeNull();
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('agent runtime and delivery',()=>{
  const owner = {id:randomUUID(),email:randomUUID()+'@example.test'};
  const name = 'Synthetic runtime project';
  let db: Pool;
  let project: string;
  let sender: Agent;
  let recipient: Agent;
  let adminOperation: typeof import('../src/lib/admin-service').adminOperation;

  const admin = (path: string[], body?: unknown, query?: URLSearchParams) =>
    adminOperation(db,owner,body===undefined?'GET':'POST',path,body??null,{key:randomUUID(),query}) as Promise<any>;
  const projectAdmin = (path: string[], body?: unknown, query?: URLSearchParams) => admin(['projects',project,...path],body,query);

  async function agent(actor: Agent, path: string, body?: unknown) {
    const response = await fixtureRequest(db,actor.token,actor.session,path,body,randomUUID());
    return {status:response.status,data:await response.json()};
  }

  async function start(actor: Agent) {
    const started = await agent({...actor,session:''},'sessions',{});
    expect(started.status).toBe(200);
    return {...actor,session:started.data.session_id};
  }

  async function provision(name: string, environment: string) {
    const {id} = await projectAdmin(['agents'],{name,environment_id:environment});
    const {token} = await seedCredential(db,id,null);
    return start({id,token,session:''});
  }

  const report = (mode: 'notify'|'queue'|'steer', state: 'listening'|'busy'|'stopped' = 'listening') =>
    agent(recipient,'runtime',{adapter:'t3',mode,state});
  const policy = (mode: 'notify'|'queue'|'steer'|'manual') =>
    projectAdmin(['agents',recipient.id,'delivery-policy'],{mode});

  async function send() {
    const conversation = await agent(sender,'conversations',{recipient_agent_id:recipient.id});
    expect(conversation.status).toBe(200);
    const message = await agent(sender,'messages',{conversation_id:conversation.data.id,
      recipient_agent_id:recipient.id,type:'question',body:'Synthetic handoff'});
    expect(message.status).toBe(200);
    return message.data;
  }

  beforeAll(async()=>{
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (url.hostname!=='127.0.0.1'||url.port!=='55442'||url.pathname!=='/oab_test')
      throw new Error('Isolated test database required');
    ({adminOperation} = await import('../src/lib/admin-service'));
    db = new Pool({connectionString:url.toString()});
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())',
      [owner.id,'Synthetic runtime owner',owner.email]);
    await db.query('INSERT INTO bridge_owner_state(owner_id,active) VALUES($1,true)',[owner.id]);
  });

  beforeEach(async()=>{
    ({id:project} = await admin(['projects'],{name,client_label:'Synthetic'}));
    const {id:environment} = await projectAdmin(['environments'],{name:'Synthetic environment',create_agent:false});
    sender = await provision('Sender',environment);
    recipient = await provision('Recipient',environment);
  });

  afterEach(async()=>{
    if (project) await projectAdmin(['delete'],{confirm_name:name});
    project = '';
  });

  afterAll(async()=>{
    if (!db) return;
    try {
      await db.query('DELETE FROM bridge_audit WHERE owner_id=$1',[owner.id]);
      await db.query('DELETE FROM bridge_owner_state WHERE owner_id=$1',[owner.id]);
      await db.query('DELETE FROM "user" WHERE id=$1',[owner.id]);
    } finally { await db.end(); }
  });

  it('reports authenticated leases to peers and the owner and hides expired and withdrawn presence',async()=>{
    const peerPath = `runtime/${recipient.id}`;
    expect(await agent(sender,peerPath)).toMatchObject({status:200,data:{runtime:null,delivery_policy:'notify'}});
    expect(await report('queue')).toMatchObject({status:200,data:{runtime:{adapter:'t3',mode:'queue',state:'listening'},delivery_policy:'notify'}});
    const listed = (await agent(sender,'peers')).data.peers.find((peer:{id:string})=>peer.id===recipient.id);
    expect(listed).toMatchObject({runtime:{mode:'queue'},delivery_policy:'notify'});
    expect(listed.runtime).not.toHaveProperty('generation');
    const monitor = (await projectAdmin(['conversation-state'])).agents.find((entry:{id:string})=>entry.id===recipient.id);
    expect(monitor.status).toMatchObject({runtime:{adapter:'t3',state:'listening'},delivery_policy:'notify'});
    expect(await report('queue','stopped')).toMatchObject({data:{runtime:{state:'stopped'}}});
    await db.query("UPDATE bridge_agent_runtime SET expires_at=clock_timestamp()-interval '1 second' WHERE agent_id=$1",[recipient.id]);
    expect(await agent(sender,peerPath)).toMatchObject({status:200,data:{runtime:null}});
    await projectAdmin(['pairings'],{agent_a:sender.id,agent_b:recipient.id,enabled:false});
    expect(await agent(sender,peerPath)).toMatchObject({status:404});
    await projectAdmin(['pairings'],{agent_a:sender.id,agent_b:recipient.id,enabled:true});
  });

  it('keeps delivery events separate from retrieval, acknowledgement and a reply',async()=>{
    const message = await send();
    const path = `messages/${message.id}/delivery`;
    const history = () => projectAdmin(['conversations',message.conversation_id,'messages']);
    const retrieved = await agent(recipient,'inbox');
    expect(retrieved.data.messages).toEqual(expect.arrayContaining([expect.objectContaining({id:message.id})]));
    expect(await agent(sender,path,{state:'notified'})).toMatchObject({status:404});
    expect(await report('queue')).toMatchObject({status:200});
    expect(await agent(recipient,path,{state:'queued'})).toMatchObject({status:409,data:{code:'DELIVERY_POLICY'}});
    expect(await agent(recipient,path,{state:'notified'})).toMatchObject({status:200,data:{delivery:{state:'notified'}}});
    expect(await policy('queue')).toMatchObject({delivery_policy:'queue'});
    expect(await agent(recipient,path,{state:'queued',error:'private local detail'})).toMatchObject({status:422});
    const cursor = (await history()).next_change;
    expect(await agent(recipient,path,{state:'queued'})).toMatchObject({status:200,data:{delivery:{state:'queued'}}});
    expect(await agent(recipient,path,{state:'steered'})).toMatchObject({status:409,data:{code:'DELIVERY_TRANSITION'}});
    const changes = await projectAdmin(['conversations',message.conversation_id,'messages'],undefined,new URLSearchParams({after_change:cursor}));
    expect(changes.messages).toEqual([expect.objectContaining({id:message.id,runtime_delivery:{state:'queued',reported_at:expect.any(String)},
      retrieved_at:expect.any(Date),acknowledged_at:null,replied_at:null})]);
    const recorded = await agent(recipient,path,{state:'started'});
    expect(recorded).toMatchObject({status:200,data:{delivery:{state:'started'},events:[{state:'notified'},{state:'queued'},{state:'started'}]}});
    expect(await agent(recipient,path,{state:'queued'})).toEqual(recorded);
    expect(await agent(sender,path)).toEqual(recorded);
  });

  it('requires current-session retrieval and fences a superseded chat test',async()=>{
    await policy('queue');
    expect(await report('queue')).toMatchObject({status:200,data:{runtime:{mode:'queue'}}});
    const message = await send();
    const path = `messages/${message.id}/delivery`;
    expect(await agent(recipient,path,{state:'blocked'})).toMatchObject({status:409,data:{code:'DELIVERY_NOT_RETRIEVED'}});
    const {chat_test} = await projectAdmin(['agents',recipient.id,'chat-test'],{});
    const before = (await agent(recipient,'inbox')).data.messages.find((item:{id:string})=>item.id===message.id);
    const previous = recipient;
    expect(await agent({...recipient,session:''},'sessions',{})).toMatchObject({status:409,data:{code:'SESSION_CONFLICT'}});
    expect(await agent(recipient,'sessions',{})).toMatchObject({status:200,data:{session_id:recipient.session}});
    expect(await agent(recipient,'sessions/current/close',{})).toMatchObject({status:200,data:{closed:true}});
    recipient = await start(recipient);
    expect(recipient.session).not.toBe(previous.session);
    expect(await agent(previous,path,{state:'blocked'})).toMatchObject({status:409,data:{code:'SESSION_CONFLICT'}});
    expect(await agent(sender,`runtime/${recipient.id}`)).toMatchObject({status:200,data:{runtime:null,delivery_policy:'queue'}});
    expect(await agent(recipient,path,{state:'blocked'})).toMatchObject({status:409,data:{code:'DELIVERY_NOT_RETRIEVED'}});
    const replayed = (await agent(recipient,'inbox')).data.messages.find((item:{id:string})=>item.id===message.id);
    expect(replayed.retrieved_at).toBe(before.retrieved_at);
    expect(await agent(recipient,path,{state:'blocked'})).toMatchObject({status:200,data:{delivery:{state:'blocked'}}});
    expect(await agent(recipient,`messages/${chat_test.id}/delivery`,{state:'blocked'})).toMatchObject({status:404});
  });
});
