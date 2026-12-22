import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminOperation } from '../src/lib/admin-service';
import { portalEvents } from '../src/lib/portal-events';
import { fixtureRequest, seedCredential } from './support/seed-credential';

type Agent = { id: string; token: string; session: string };

describe.skipIf(!process.env.TEST_DATABASE_URL)('live conversations', () => {
  const owner = { id: randomUUID(), email: randomUUID() + '@example.test' };
  const oldEnvelope = process.env.BRIDGE_ENVELOPE_KEY;
  const projects = new Map<string, string>();
  let db: Pool;
  let project: string;
  let a: Agent;
  let b: Agent;

  function admin(path: string[], body?: unknown, key: string = randomUUID(), query?: URLSearchParams) {
    return adminOperation(db, owner, body === undefined ? 'GET' : 'POST', path, body ?? null, { key, query }) as Promise<any>;
  }

  async function call(agent: Agent, path: string, body?: unknown, key: string = randomUUID()) {
    const response = await fixtureRequest(db, agent.token, agent.session, path, body, key);
    return { status: response.status, data: await response.json() };
  }

  async function createProject(name: string) {
    const { id } = await admin(['projects'], { name, client_label: 'Synthetic' });
    projects.set(id, name);
    return id as string;
  }

  async function start(agent: Agent) {
    const result = await call({ ...agent, session: '' }, 'sessions', {});
    expect(result.status).toBe(200);
    return { ...agent, session: result.data.session_id };
  }

  async function identity(projectId: string, name: string) {
    const scope = ['projects', projectId];
    const env = await admin([...scope, 'environments'], { name, create_agent: false });
    const { id } = await admin([...scope, 'agents'], { name, environment_id: env.id });
    const { token } = await seedCredential(db,id,null);
    return start({ id, token, session: '' });
  }

  async function inbox(agent: Agent) {
    const result = await call(agent, 'inbox?wait_seconds=0');
    expect(result.status).toBe(200);
    return result.data.messages as any[];
  }

  const chat = (body?: unknown, key?: string) => admin(['projects', project, 'agents', a.id, 'chat-test'], body, key);
  const messages = (id: string, cursor = '0') => admin(
    ['projects', project, 'conversations', id, 'messages'], undefined, undefined,
    new URLSearchParams({ after_change: cursor }),
  );
  const rooms = (projectId = project) => ['projects', projectId, 'discussions'];
  const roomInput = (participants = [a.id, b.id]) => ({
    objective: 'Review a synthetic report',
    participants,
    mode: 'review',
    max_turns: 2,
    duration_minutes: 5,
  });
  const control = (id: string, action: string, key?: string) =>
    admin([...rooms(), id, 'control'], { action }, key);
  const pair = (enabled: boolean) => admin(['projects', project, 'pairings'], {
    agent_a: a.id, agent_b: b.id, enabled,
  });

  async function notice(agent: Agent, roomId: string) {
    const matching = (await inbox(agent)).filter(m => m.type === 'discussion_turn' && m.resource_id === roomId);
    expect(matching).toHaveLength(1);
    return matching[0];
  }

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '55442' || url.pathname !== '/oab_test') {
      throw new Error('Isolated test database required');
    }
    db = new Pool({ connectionString: url.toString() });
    process.env.BRIDGE_ENVELOPE_KEY = randomBytes(32).toString('base64');
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())',
      [owner.id, 'Synthetic conversation owner', owner.email]);
    await db.query('INSERT INTO bridge_owner_state(owner_id,active) VALUES($1,true)', [owner.id]);
  });

  beforeEach(async () => {
    project = await createProject('Synthetic conversation project');
    a = await identity(project, 'Agent A');
    b = await identity(project, 'Agent B');
  });

  afterEach(async () => {
    for (const [id, name] of projects) {
      await admin(['projects', id, 'delete'], { confirm_name: name });
      projects.delete(id);
    }
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.query('DELETE FROM bridge_idempotency WHERE actor_id=$1', [owner.id]);
      await db.query('DELETE FROM bridge_audit WHERE owner_id=$1', [owner.id]);
      await db.query('DELETE FROM bridge_owner_state WHERE owner_id=$1', [owner.id]);
      await db.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
    } finally {
      await db.end();
      if (oldEnvelope === undefined) delete process.env.BRIDGE_ENVELOPE_KEY;
      else process.env.BRIDGE_ENVELOPE_KEY = oldEnvelope;
    }
  });

  it('wakes an opted-in poll only for permitted unread board updates',async()=>{
    const post=(recipient:string)=>admin(['projects',project,'board','posts'],{
      body:'Restricted update',audience_agent_ids:[recipient],
    });
    expect((await call(a,'inbox?board_since=bad')).status).toBe(422);
    const first=await post(a.id);
    expect((await call(a,'inbox')).data).not.toHaveProperty('board_post_id');
    expect((await call(a,'inbox?board_since=none')).data).toMatchObject({messages:[],board_post_id:first.id});
    expect((await call(b,'inbox?board_since=none')).data).not.toHaveProperty('board_post_id');
    const waiting=call(a,'inbox?wait_seconds=8&board_since='+first.id);
    await expect.poll(async()=> (await db.query(
      "SELECT contact_state->>'mode' AS mode FROM bridge_agents WHERE id=$1",[a.id])).rows[0].mode).toBe('long_poll');
    await post(b.id);
    const next=await post(a.id);
    const delivery=await waiting;
    expect(delivery.data).toMatchObject({messages:[],board_post_id:next.id});
    expect(JSON.stringify(delivery.data)).not.toContain('Restricted update');
    await call(a,'board/read',{post_ids:[first.id,next.id]});
    expect((await call(a,'inbox?board_since=none')).data).not.toHaveProperty('board_post_id');
  });

  it('identifies an idle open session without claiming that the agent can hear tests',async()=>{
    await db.query("UPDATE bridge_agents SET last_seen_at=now()-interval '5 minutes' WHERE id=$1",[a.id]);
    const state=await admin(['projects',project,'conversation-state']);
    expect(state.agents.find((agent:Agent)=>agent.id===a.id).status).toMatchObject({has_session:true,connection:'disconnected'});
    await expect(chat({})).rejects.toMatchObject({code:'AGENT_DISCONNECTED'});
    await inbox(a);
    expect((await chat({})).chat_test.state).toBe('pending');
  });

  it('refreshes only the selected project and its participants during chat', async () => {
    const other=await createProject('Another project');
    await identity(other,'Another agent');
    const {chat_test}=await chat({});
    const state=await admin(['projects',project,'conversation-state']);
    expect(Object.keys(state).sort()).toEqual(['agents','environments','pairings','pending_decisions','project']);
    expect(state.project.id).toBe(project);
    expect(state.agents.map((agent:Agent)=>agent.id).sort()).toEqual([a.id,b.id].sort());
    expect(state.agents.find((agent:Agent)=>agent.id===a.id)).toMatchObject({
      status:{connection:'connected'},chat_test:{state:'pending'},owner_conversation_id:chat_test.conversation_id,
    });
    expect(JSON.stringify(state)).not.toContain(a.token);
  });

  it('publishes retrieval, acknowledgement and reply changes for the same original message', async () => {
    const key: string = randomUUID();
    const { chat_test: pending } = await chat({}, key);
    expect(pending).toMatchObject({ state: 'pending', retrieved_at: null, replied_at: null });
    expect((await chat({}, key)).chat_test.id).toBe(pending.id);
    expect((await chat({})).chat_test.id).toBe(pending.id);
    const { rows: [source] } = await db.query(
      "SELECT id,conversation_id FROM bridge_messages WHERE recipient_agent_id=$1 AND type='chat_test'", [a.id],
    );
    expect(source.id).toBe(pending.id);
    expect(source.conversation_id).toBe(pending.conversation_id);
    const first = await messages(source.conversation_id);
    expect(first.next_change).toEqual(expect.any(String));
    const tests = (await inbox(a)).filter(m => m.type === 'chat_test');
    expect(tests.map(m => m.id)).toEqual([pending.id]);
    const challenge = tests[0].body.match(/Ready [0-9a-f]{8}\b/)?.[0];
    expect(challenge).toBeDefined();

    const retrieved = await messages(source.conversation_id, first.next_change);
    expect(retrieved.messages).toContainEqual(expect.objectContaining({ id: pending.id, retrieved_at: expect.anything() }));
    expect((await call(a, 'acknowledgements', { message_ids: [pending.id] })).status).toBe(200);
    const acknowledged = await messages(source.conversation_id, retrieved.next_change);
    expect(acknowledged.messages).toContainEqual(expect.objectContaining({ id: pending.id, acknowledged_at: expect.anything() }));
    expect((await chat()).chat_test.state).toBe('pending');

    const reply = { conversation_id: source.conversation_id, recipient_agent_id: a.id, type: 'note' };
    expect((await call(a, 'messages', { ...reply, body: 'Unrelated note' })).status).toBe(200);
    expect((await chat()).chat_test.state).toBe('pending');
    const sent = await call(a, 'messages', {
      ...reply, body: challenge, reply_to_message_id: pending.id, expects_reply: false,
    });
    expect(sent.status).toBe(200);
    expect((await chat()).chat_test).toMatchObject({
      id: pending.id, state: 'replied', replied_at: expect.anything(), elapsed_ms: expect.any(Number),
    });
    const delta = await messages(source.conversation_id, acknowledged.next_change);
    expect(delta.messages).toContainEqual(expect.objectContaining({ id: pending.id, replied_at: expect.anything() }));
    expect(delta.messages).toContainEqual(expect.objectContaining({ id: sent.data.id, reply_to_message_id: pending.id, expects_reply: false }));
    expect((await messages(source.conversation_id, delta.next_change)).messages).toEqual([]);
  });

  it.each(['plain','newline','quoted','period'])('matches the complete unlinked chat-test reply after retrieval (%s)', async format => {
    const { chat_test: pending } = await chat({});
    const { rows: [message] } = await db.query('SELECT conversation_id,body FROM bridge_messages WHERE id=$1', [pending.id]);
    const line = message.body.match(/Ready [0-9a-f]{8}\b/)[0];
    const body = format==='newline'?line+'\n':format==='quoted'?'“'+line+'”':format==='period'?line+'.':line;
    const input = { conversation_id: message.conversation_id, recipient_agent_id: a.id, type: 'note', body };
    expect((await call(a, 'messages', input)).status).toBe(200);
    expect((await chat()).chat_test).toMatchObject({ state: 'pending', retrieved_at: null });
    expect((await inbox(a)).map(item => item.id)).toContain(pending.id);
    const unrelated=await call(a,'messages',{...input,body:'I saw '+line});
    expect(unrelated.data.reply_to_message_id).toBeNull();
    expect((await call(a,'messages',{...input,body:line+' extra',reply_to_message_id:pending.id})).status).toBe(422);
    expect((await chat()).chat_test.state).toBe('pending');
    const accepted = await call(a, 'messages', input);
    expect(accepted.status).toBe(200);
    expect(accepted.data.reply_to_message_id).toBe(pending.id);
    expect((await chat()).chat_test.state).toBe('replied');
  });

  it('delivers a backlog over multiple stream frames and pages receipt changes by cursor', async () => {
    const send = (body: string) => admin(['projects', project, 'messages'], {recipient_agent_id:a.id, body});
    const first = await send('Sample 1');
    const id = first.conversation_id;
    const cursor = (await messages(id)).next_change;
    for (let i = 2; i <= 105; i++) await send('Sample ' + i);
    const page = await messages(id,cursor);
    expect(page.messages).toHaveLength(100);
    expect(page.has_more).toBe(true);
    const rest = await messages(id,page.next_change);
    expect(rest.messages).toHaveLength(4);
    expect(rest.has_more).toBe(false);
    expect(rest.messages.at(-1).body).toBe('Sample 105');
    const abort = new AbortController();
    const response = await fixtureRequest(db, a.token, a.session, 'events', undefined, undefined, abort.signal);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const received: string[] = [];
    try {
      while(received.length<105) {
        const {value,done} = await reader.read();
        if (done) break;
        const data = new TextDecoder().decode(value).split('\n').find(line=>line.startsWith('data: '));
        if(data) received.push(...JSON.parse(data.slice(6)).messages.map((entry:{id:string})=>entry.id));
      }
    } finally {
      abort.abort();
      await reader.cancel();
    }
    expect(received).toEqual([first.id,...page.messages.map((m:any)=>m.id),...rest.messages.map((m:any)=>m.id)]);
    const receipts = await messages(id,rest.next_change);
    const finalReceipts = await messages(id,receipts.next_change);
    const all = [...receipts.messages,...finalReceipts.messages];
    expect(all.every(m=>!!m.retrieved_at&&!m.acknowledged_at)).toBe(true);
    expect(all.map(m=>m.id).sort()).toEqual(received.sort());
    expect((await messages(id,finalReceipts.next_change)).messages).toEqual([]);
  },15000);

  it('accepts reply references only in the original conversation and from the recipient', async () => {
    const peer = (await call(a,'conversations',{recipient_agent_id:b.id})).data;
    const question = {conversation_id:peer.id,recipient_agent_id:b.id,type:'question',body:'Can you help?',expects_reply:true};
    const sent = await call(a,'messages',question);
    expect(sent.status).toBe(200);
    const other = await admin(['projects',project,'messages'],{recipient_agent_id:b.id,body:'Separate request'});
    const answer = {...question,recipient_agent_id:a.id,type:'note',body:'Yes',expects_reply:false,reply_to_message_id:sent.data.id};
    expect((await call(a,'messages',{...question,reply_to_message_id:sent.data.id})).status).toBe(404);
    expect((await call(b,'messages',{...answer,reply_to_message_id:other.id})).status).toBe(404);
    expect((await call(b,'messages',answer)).status).toBe(200);
    expect((await messages(peer.id)).messages.find((m:any)=>m.id===sent.data.id).replied_at).toBeTruthy();
    await pair(false);
    expect((await call(b,'messages',answer)).status).toBe(404);
  });

  it('streams only refresh signals and stops on loss of the viewing session', async () => {
    const abort = new AbortController();
    const request = new Request('http://127.0.0.1/api/admin/projects/'+project+'/live',{signal:abort.signal});
    let signedIn = true;
    const feed = await portalEvents(request,db,owner,project,async()=>{
      if(!signedIn)throw Error('Signed out');
      return owner;
    });
    const reader = feed.body!.getReader();
    const read = async()=>new TextDecoder().decode((await reader.read()).value);
    try {
      expect(await read()).toBe('retry: 750\ndata: refresh\n\n');
      await admin(['projects',project,'messages'],{recipient_agent_id:a.id,body:'Private content'});
      expect(await read()).toBe('data: refresh\n\n');
      signedIn=false;
      await admin(['projects',project,'messages'],{recipient_agent_id:a.id,body:'Another private message'});
      // A previous invalidation can already be buffered when the viewer signs out.
      for(let n=0;n<4;n++) {
        const {done,value}=await reader.read();
        if(done)return;
        expect(new TextDecoder().decode(value)).toBe('data: refresh\n\n');
      }
      throw Error('Viewer disconnected but feed remained active');
    } finally {
      abort.abort();
      await reader.cancel();
    }
  });

  it('rejects an expired chat test and a reply from the previous session', async () => {
    const { chat_test: old } = await chat({});
    const original = (await inbox(a)).find(m => m.id === old.id);
    const reply = (message: any) => ({
      conversation_id: message.conversation_id,
      recipient_agent_id: a.id,
      type: 'note',
      reply_to_message_id: message.id,
      body: message.body.match(/Ready [0-9a-f]{8}\b/)[0],
    });
    const stale = a;
    expect(await call(a, 'sessions/current/close', {})).toMatchObject({ status: 200, data: { closed: true } });
    a = await start(a);
    expect(a.session).not.toBe(stale.session);
    const { chat_test: current } = await chat({});
    expect(current.id).not.toBe(old.id);
    expect((await call(stale, 'messages', reply(original))).status).toBe(409);
    const currentInbox = await inbox(a);
    expect(currentInbox.map(m => m.id)).not.toContain(old.id);
    const message = currentInbox.find(m => m.id === current.id);
    expect(message).toBeDefined();
    await db.query("UPDATE bridge_messages SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [current.id]);
    expect((await call(a, 'messages', reply(original))).status).toBe(409);
    expect((await call(a, 'messages', reply(message))).status).toBe(409);
    expect((await chat()).chat_test).toMatchObject({ id: current.id, state: 'expired', replied_at: null });
  });

  it('skips exactly the intended speaker and never claims that a skipped agent replied',async()=>{
    const room=await admin(rooms(),roomInput());
    const previous=await notice(a,room.id);
    const dismiss=()=>call(a,'acknowledgements',{message_ids:[previous.id]});
    expect(await dismiss()).toMatchObject({status:409,data:{code:'TURN_REQUIRED'}});
    const path=[...rooms(),room.id,'control'];
    const input={action:'skip',expected_step:0},key=randomUUID();
    const change=await admin(path,input,key);
    expect(change).toMatchObject({skipped_turns:1,turn_count:0,waiting_for:b.id,status:'running'});
    expect(await admin(path,input,key)).toMatchObject({skipped_turns:1,waiting_for:b.id});
    await expect(admin(path,input)).rejects.toMatchObject({code:'TURN_CHANGED'});
    expect((await inbox(a)).some(m=>m.id===previous.id)).toBe(false);
    const turns='discussions/'+room.id+'/turns';
    expect(await call(a,turns,{notice_id:previous.id,body:'Late comment'})).toMatchObject({status:409,data:{code:'TURN_INACTIVE'}});
    expect(await dismiss()).toMatchObject({status:200,data:{acknowledged:[previous.id]}});
    expect((await db.query('SELECT replied_at FROM bridge_messages WHERE id=$1',[previous.id])).rows[0].replied_at).toBeNull();
    const invited=await notice(b,room.id);
    expect((await call(b,turns,{notice_id:invited.id,body:'One observation'})).status).toBe(200);
    const detail=await admin([...rooms(),room.id]);
    expect(detail).toMatchObject({turn_count:1,skipped_turns:1,waiting_for:a.id});
    expect(detail.turns).toEqual([expect.objectContaining({turn_number:1,author_id:b.id})]);
    expect((await notice(a,room.id)).id).not.toBe(previous.id);
    await expect(admin(path,{action:'skip',expected_step:1})).rejects.toMatchObject({code:'TURN_CHANGED'});
    await control(room.id,'pause');
    await expect(admin(path,{action:'skip',expected_step:2})).rejects.toMatchObject({code:'DISCUSSION_INACTIVE'});
    await control(room.id,'resume');
    expect((await admin([...rooms(),room.id])).waiting_for).toBe(a.id);
    await control(room.id,'stop');
    await expect(admin(path,{action:'skip',expected_step:2})).rejects.toMatchObject({code:'DISCUSSION_INACTIVE'});
  });

  it('fences turns across pause and resume and applies a retried turn once', async () => {
    const room = await admin(rooms(), roomInput());
    expect(room).toMatchObject({ status: 'running', turn_count: 0, max_turns: 2 });
    const [waiting, other] = room.waiting_for === a.id ? [a, b] : [b, a];
    expect(room.waiting_for).toBe(waiting.id);
    const path = 'discussions/' + room.id;
    const original = await notice(waiting, room.id);
    expect((await call(waiting,'acknowledgements',{message_ids:[original.id]})).status).toBe(409);
    expect((await notice(waiting,room.id)).id).toBe(original.id);
    expect((await inbox(other)).filter(m => m.resource_id === room.id)).toEqual([]);
    const turn = { notice_id: original.id, body: 'First assessment' };
    expect((await call(other, path + '/turns', turn)).status).toBeGreaterThanOrEqual(400);

    const pauseKey = randomUUID();
    expect((await control(room.id, 'pause', pauseKey)).status).toBe('paused');
    expect((await control(room.id, 'pause', pauseKey)).status).toBe('paused');
    expect((await call(waiting, path + '/turns', turn)).status).toBeGreaterThanOrEqual(400);
    expect((await control(room.id, 'resume')).status).toBe('running');
    const fresh = await notice(waiting, room.id);
    expect(fresh.id).not.toBe(original.id);
    expect((await call(waiting, path + '/turns', turn)).status).toBeGreaterThanOrEqual(400);

    const key: string = randomUUID();
    const input = { ...turn, notice_id: fresh.id };
    const accepted = await call(waiting, path + '/turns', input, key);
    expect(accepted.status).toBe(200);
    expect((await call(waiting, path + '/turns', input, key)).status).toBe(200);
    const detail = await admin([...rooms(), room.id]);
    expect(detail).toMatchObject({ turn_count: 1, waiting_for: other.id, turns: [{ body: turn.body }] });
    const next = await notice(other, room.id);
    expect((await call(other, path + '/turns', { notice_id: next.id, body: 'Second assessment' })).status).toBe(200);
    expect(await admin([...rooms(), room.id])).toMatchObject({ status: 'limit_reached', turn_count: 2 });
  });

  it('enforces room membership, project boundaries and pairing after creation', async () => {
    const outsider = await identity(project, 'Agent C');
    const foreignProject = await createProject('Foreign synthetic project');
    const foreign = await identity(foreignProject, 'Foreign agent');
    await expect(admin(rooms(), roomInput([a.id, foreign.id]))).rejects.toThrow();
    await pair(false);
    await expect(admin(rooms(), roomInput([a.id, outsider.id, b.id]))).rejects.toThrow();
    await pair(true);
    const room = await admin(rooms(), roomInput());
    const path = 'discussions/' + room.id;
    expect((await call(a, path)).status).toBe(200);
    expect((await call(outsider, path)).status).toBe(404);
    expect((await call(foreign, path)).status).toBe(404);
    await expect(admin([...rooms(foreignProject), room.id])).rejects.toThrow();

    const waiting = room.waiting_for === a.id ? a : b;
    const first = await notice(waiting, room.id);
    await pair(false);
    expect((await call(waiting, path + '/turns', { notice_id: first.id, body: 'Now blocked' })).status)
      .toBeGreaterThanOrEqual(400);
    expect(await admin([...rooms(), room.id])).toMatchObject({turn_count:0,status:'paused'});
    await pair(true);
    expect((await inbox(waiting)).some(message=>message.id===first.id)).toBe(false);
    await control(room.id,'resume');
    expect((await notice(waiting,room.id)).id).not.toBe(first.id);
    expect((await call(waiting,path+'/turns',{notice_id:first.id,body:'Stale turn'})).status).toBe(409);
  });

  it('accepts an explicit finish and rejects work after the room deadline', async () => {
    const finished = await admin(rooms(), roomInput());
    const waiting = finished.waiting_for === a.id ? a : b;
    const first = await notice(waiting, finished.id);
    expect((await call(waiting, 'discussions/' + finished.id + '/turns', {
      notice_id: first.id, body: 'Review complete', finish: true,
    })).status).toBe(200);
    expect(await admin([...rooms(), finished.id])).toMatchObject({ status: 'completed', turn_count: 1 });

    const expired = await admin(rooms(), roomInput());
    const next = expired.waiting_for === a.id ? a : b;
    const outstanding = await notice(next, expired.id);
    await db.query("UPDATE bridge_discussions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.id]);
    expect((await call(next, 'discussions/' + expired.id + '/turns', {
      notice_id: outstanding.id, body: 'Submitted late',
    })).status).toBeGreaterThanOrEqual(400);
    expect(await admin([...rooms(), expired.id])).toMatchObject({ turn_count: 0, turns: [] });
  });
});
