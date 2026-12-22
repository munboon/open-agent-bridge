import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminOperation } from '../src/lib/admin-service';
import { fixtureRequest, seedCredential } from './support/seed-credential';

type Agent = { id: string; token: string; session: string };
type Owner = { id: string; email: string };
type Project = { id: string; environment: string; owner: Owner };

describe.skipIf(!process.env.TEST_DATABASE_URL)('approval requests and targeted agent waits', () => {
  const owner = { id:randomUUID(),email:`${randomUUID()}@example.test` };
  const otherOwner = { id:randomUUID(),email:`${randomUUID()}@example.test` };
  const title = 'Synthetic decision and wait project';
  const question = { kind:'approval',question:'May I share the synthetic review finding?' };
  const projects: Project[] = [];
  const waits: { controller:AbortController; result:Promise<unknown> }[] = [];
  let database: Pool;
  let project: Project;
  let requester: Agent;
  let peer: Agent;
  let bystander: Agent;

  function admin(scope: Project, path: string[], body?: unknown, key = randomUUID(), actor = scope.owner) {
    return adminOperation(database,actor,body === undefined ? 'GET' : 'POST',
      ['projects',scope.id,...path],body,{ key }) as Promise<any>;
  }

  async function call(agent: Agent, path: string, body?: unknown, options: { key?:string; signal?:AbortSignal } = {}) {
    const response = await fixtureRequest(database,agent.token,agent.session,path,body,options.key ?? randomUUID(),options.signal);
    return { status:response.status,data:await response.json() };
  }

  async function createProject(actor: Owner) {
    const scope = { id:randomUUID(),environment:randomUUID(),owner:actor };
    await database.query('INSERT INTO bridge_projects(id,owner_id,name,client_label) VALUES($1,$2,$3,$4)',
      [scope.id,actor.id,title,'Synthetic']);
    projects.push(scope);
    await database.query('INSERT INTO bridge_environments(id,project_id,name) VALUES($1,$2,$3)',
      [scope.environment,scope.id,'Synthetic environment']);
    return scope;
  }

  async function identity(scope: Project, name: string) {
    const id = randomUUID(), session = randomUUID();
    await database.query(`INSERT INTO bridge_agents(id,project_id,environment_id,name,role,generation,session_id)
      VALUES($1,$2,$3,$4,'development',1,$5)`,[id,scope.id,scope.environment,name,session]);
    const { token } = await seedCredential(database,id);
    return { id,session,token };
  }

  async function decision(input: unknown = question) {
    const response = await call(requester,'decisions',input);
    expect(response.status).toBe(200);
    expect(response.data.decision.state).toBe('pending');
    return response.data.decision.id as string;
  }

  async function connect() {
    const response = await call(requester,'conversations',{ recipient_agent_id:peer.id });
    expect(response.status).toBe(200);
    return response.data.id as string;
  }

  async function message(conversation: string, from: Agent, to: Agent, body: string, replyTo?: string) {
    const response = await call(from,'messages',{
      conversation_id:conversation,recipient_agent_id:to.id,body,type:replyTo ? 'result' : 'note',reply_to_message_id:replyTo,
    });
    expect(response.status).toBe(200);
    return response.data;
  }

  function wait(agent: Agent, path: string) {
    const controller = new AbortController();
    const result = call(agent,path,undefined,{ signal:controller.signal });
    waits.push({ controller,result });
    return result;
  }

  async function expectPending(result: Promise<unknown>) {
    expect(await Promise.race([result.then(()=>false),delay(150,true)])).toBe(true);
  }

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (!['postgresql:','postgres:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
      || url.port !== '55442' || url.pathname !== '/oab_test' || url.username !== 'oab_test' || url.search || url.hash) {
      throw new Error('Only the isolated project test database is permitted.');
    }
    database = new Pool({ connectionString:url.toString(),max:4 });
    for (const actor of [owner,otherOwner]) {
      await database.query('INSERT INTO "user"(id,name,email,"createdAt","updatedAt") VALUES($1,$2,$3,now(),now())',
        [actor.id,'Synthetic decision and wait owner',actor.email]);
      await database.query('INSERT INTO bridge_owner_state(owner_id) VALUES($1)',[actor.id]);
    }
  });

  beforeEach(async () => {
    project = await createProject(owner);
    requester = await identity(project,'Requester');
    peer = await identity(project,'Peer');
    bystander = await identity(project,'Bystander');
    await admin(project,['pairings'],{ agent_a:requester.id,agent_b:peer.id,enabled:true });
  });

  afterEach(async () => {
    const active = waits.splice(0);
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(wait => wait.result));
    for (const scope of projects.splice(0)) await admin(scope,['delete'],{ confirm_name:title });
  });

  afterAll(async () => {
    if (!database) return;
    try {
      for (const actor of [owner,otherOwner]) {
        await database.query('DELETE FROM bridge_audit WHERE owner_id=$1',[actor.id]);
        await database.query('DELETE FROM bridge_owner_state WHERE owner_id=$1',[actor.id]);
        await database.query('DELETE FROM "user" WHERE id=$1',[actor.id]);
      }
    } finally {
      await database.end();
    }
  });

  describe('decisions', () => {
    it('publishes a private request, replays it, and returns one approval notice', async () => {
      const key = randomUUID();
      const created = await call(requester,'decisions',question,{ key });
      expect(created.status).toBe(200);
      const id = created.data.decision.id;
      expect(await call(requester,'decisions',question,{ key })).toEqual(created);
      expect((await call(requester,'decisions',{ ...question,question:'Changed request' },{ key })).data.code).toBe('IDEMPOTENCY_CONFLICT');
      expect((await admin(project,['decisions'])).pending_decisions).toMatchObject([{ id,kind:'approval',requester_id:requester.id,question:question.question }]);
      expect((await call(peer,`decisions/${id}`)).status).toBe(404);
      expect((await call(requester,`decisions/${id}`,{ decision:'approved' })).status).toBe(404);
      const approval = { decision:'approved',reason:'Share the synthetic summary.' };
      const resolutionKey = randomUUID();
      const approved = await admin(project,['decisions',id],approval,resolutionKey);
      expect(approved.decision).toMatchObject({ id,state:'approved',discussion_id:null });
      expect(await admin(project,['decisions',id],approval,resolutionKey)).toEqual(JSON.parse(JSON.stringify(approved)));
      await expect(admin(project,['decisions',id],{ decision:'declined' })).rejects.toMatchObject({ code:'DECISION_INACTIVE' });
      expect((await admin(project,['decisions'])).pending_decisions).toEqual([]);
      expect((await call(requester,`decisions/${id}`)).data.decision).toMatchObject({ id,state:'approved',reason:approval.reason });
      const notices = (await call(requester,'pending')).data.messages;
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ type:'owner_decision',resource_id:id,expects_reply:false });
      expect(notices[0].body).toContain('does not grant local execution or deployment authority');
      expect((await call(peer,'pending')).data.messages).toEqual([]);
    });

    it('declines a discussion request without creating a room', async () => {
      const id = await decision({ kind:'discussion',proposal:{ objective:'Consider a synthetic review',participants:[requester.id,peer.id] } });
      const reason = 'Keep the sample within this project.';
      expect((await admin(project,['decisions',id],{ decision:'declined',reason })).decision.state).toBe('declined');
      expect((await call(requester,`decisions/${id}`)).data.decision).toMatchObject({ state:'declined',reason,discussion_id:null });
      expect((await admin(project,['discussions'])).discussions).toEqual([]);
    });

    it('fences pending requests and existing notices when the requester replaces its session', async () => {
      const stale = await decision();
      const answered = await decision({ ...question,question:'Separate synthetic question' });
      await admin(project,['decisions',answered],{ decision:'approved' });
      expect((await call(requester,'sessions/current/close',{})).status).toBe(200);
      expect((await admin(project,['decisions'])).pending_decisions).toEqual([]);
      const newSession = await fixtureRequest(database,requester.token,null,'sessions',{},randomUUID());
      expect(newSession.status).toBe(200);
      const replacement = { ...requester,session:(await newSession.json()).session_id };
      expect((await call(requester,`decisions/${stale}`)).data.code).toBe('SESSION_CONFLICT');
      expect((await call(replacement,`decisions/${stale}`)).status).toBe(404);
      await expect(admin(project,['decisions',stale],{ decision:'approved' })).rejects.toMatchObject({ code:'DECISION_INACTIVE' });
      expect((await call(replacement,'pending')).data.messages).toEqual([]);
    });

    it('keeps decision requests inside their owner and project', async () => {
      const id = await decision();
      const foreign = await createProject(otherOwner);
      const outsider = await identity(foreign,'Foreign requester');
      expect((await call(outsider,`decisions/${id}`)).status).toBe(404);
      await expect(admin(project,['decisions'],undefined,undefined,otherOwner)).rejects.toMatchObject({ code:'NOT_FOUND' });
      await expect(admin(foreign,['decisions',id],{ decision:'approved' })).rejects.toMatchObject({ code:'NOT_FOUND' });
      expect((await admin(foreign,['decisions'])).pending_decisions).toEqual([]);
      expect((await call(requester,`decisions/${id}`)).data.decision.state).toBe('pending');
    });

    it('starts a bounded discussion only after owner approval and rechecks pair access', async () => {
      const proposal = { objective:'Review the synthetic findings',participants:[requester.id,peer.id],mode:'review',max_turns:2,duration_minutes:1 };
      expect((await call(bystander,'decisions',{ kind:'discussion',proposal })).status).toBe(404);
      expect((await call(requester,'decisions',{ kind:'discussion',proposal:{ ...proposal,max_turns:51 } })).status).toBe(422);
      const id = await decision({ kind:'discussion',proposal });
      expect((await admin(project,['discussions'])).discussions).toEqual([]);
      expect((await call(requester,'pending')).data.messages).toEqual([]);
      await admin(project,['pairings'],{ agent_a:requester.id,agent_b:peer.id,enabled:false });
      await expect(admin(project,['decisions',id],{ decision:'approved' })).rejects.toMatchObject({ code:'DISCUSSION_ACCESS' });
      expect((await call(requester,`decisions/${id}`)).data.decision.state).toBe('pending');
      await admin(project,['pairings'],{ agent_a:requester.id,agent_b:peer.id,enabled:true });
      const approved = await admin(project,['decisions',id],{ decision:'approved' });
      const room = approved.decision.discussion_id;
      const { data } = await call(requester,`discussions/${room}`);
      expect(data).toMatchObject({ objective:proposal.objective,participants:proposal.participants,max_turns:2,status:'running' });
      expect(new Date(data.expires_at).getTime()-new Date(data.created_at).getTime()).toBeLessThanOrEqual(61000);
      expect((await call(bystander,`discussions/${room}`)).status).toBe(404);
      for (const agent of [requester,peer]) {
        const notices = (await call(agent,'pending')).data.messages.filter((notice: { type:string })=>notice.type==='discussion_turn');
        expect(notices).toHaveLength(1);
        expect((await call(agent,`discussions/${room}/turns`,{ notice_id:notices[0].id,body:'Synthetic review turn' })).status).toBe(200);
      }
      expect((await call(requester,`discussions/${room}`)).data).toMatchObject({ status:'limit_reached',turn_count:2,waiting_for:null });
    });
  });

  describe('targeted waits', () => {
    it('waits for a specific linked reply and leaves unrelated messages untouched', async () => {
      const conversation = await connect();
      const parent = await message(conversation,requester,peer,'The request I am waiting on');
      const other = await message(conversation,requester,peer,'Another request');
      const path = `messages/${parent.id}/replies`;
      expect((await call(peer,path)).status).toBe(404);
      expect((await call(bystander,path)).status).toBe(404);
      const pending = wait(requester,path+'?wait_seconds=8');
      await expectPending(pending);
      const unrelated = await message(conversation,peer,requester,'Reply to another request',other.id);
      await expectPending(pending);
      const reply = await message(conversation,peer,requester,'The linked reply',parent.id);
      const result = await pending;
      expect(result).toMatchObject({ status:200,data:{ timed_out:false,has_more:false,messages:[{ id:reply.id,reply_to_message_id:parent.id,acknowledged_at:null }] } });
      expect(result.data.messages).toHaveLength(1);
      expect(result.data.messages[0].retrieved_at).toEqual(expect.any(String));
      expect((await database.query('SELECT retrieved_at,acknowledged_at FROM bridge_messages WHERE id=$1',[unrelated.id])).rows[0]).toEqual({ retrieved_at:null,acknowledged_at:null });
      const page = await call(requester,`${path}?after_sequence=${result.data.next_sequence}`);
      expect(page.data).toMatchObject({ messages:[],has_more:false,next_sequence:result.data.next_sequence });
    });

    it('rejects a live reply wait when the owner blocks the pairing', async () => {
      const conversation = await connect();
      const parent = await message(conversation,requester,peer,'Waiting while the pairing changes');
      const pending = wait(requester,`messages/${parent.id}/replies?wait_seconds=8`);
      await expectPending(pending);
      await admin(project,['pairings'],{ agent_a:requester.id,agent_b:peer.id,enabled:false });
      expect(await pending).toMatchObject({ status:404,data:{ code:'NOT_FOUND' } });
      expect((await call(requester,`messages/${parent.id}/replies`)).status).toBe(404);
    });

    it('reports task completion to a participant and denies an unauthorized task wait', async () => {
      const conversation = await connect();
      const created = await call(requester,'tasks',{ conversation_id:conversation,recipient_agent_id:peer.id,title:'Synthetic task',instructions:'Report the result' });
      expect(created.status).toBe(200);
      const id = created.data.task.id;
      expect((await call(bystander,`tasks/${id}?wait_seconds=1`)).status).toBe(404);
      const claimed = await call(peer,`tasks/${id}/claim`,{});
      expect(claimed.status).toBe(200);
      const pending = wait(requester,`tasks/${id}?wait_seconds=8`);
      await expectPending(pending);
      expect((await call(peer,`tasks/${id}/events`,{
        type:'completed',claim_generation:claimed.data.task.claim_generation,evidence:'Synthetic completion checked',
      })).status).toBe(200);
      expect(await pending).toMatchObject({ status:200,data:{ timed_out:false,task:{ id,state:'completed',result:{ evidence:'Synthetic completion checked' } } } });
    });

    it('times out reply and task waits and retrieves only a requested pending message', async () => {
      const conversation = await connect();
      const parent = await message(conversation,requester,peer,'No linked reply is sent');
      const incoming = await message(conversation,peer,requester,'An unread message');
      const created = await call(requester,'tasks',{ conversation_id:conversation,recipient_agent_id:peer.id,title:'Waiting task',instructions:'Wait for a claim' });
      expect(created.status).toBe(200);
      const id = created.data.task.id;
      const [reply,task] = await Promise.all([
        wait(requester,`messages/${parent.id}/replies?wait_seconds=1`),wait(requester,`tasks/${id}?wait_seconds=1`),
      ]);
      expect(reply).toMatchObject({ status:200,data:{ timed_out:true,messages:[] } });
      expect(task).toMatchObject({ status:200,data:{ timed_out:true,task:{ id,state:'pending' } } });
      expect((await call(peer,`pending?message_id=${incoming.id}`)).data.messages).toEqual([]);
      const fetched = await call(requester,`pending?message_id=${incoming.id}`);
      expect(fetched.data.messages).toHaveLength(1);
      expect(fetched.data.messages[0]).toMatchObject({ id:incoming.id,acknowledged_at:null });
      expect(fetched.data.messages[0].retrieved_at).toEqual(expect.any(String));
    });
  });
});
