import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adminOperation } from '../src/lib/admin-service';
import { fixtureRequest, seedCredential } from './support/seed-credential';

type Agent = { id: string; token: string; session: string; credential: string };

describe.skipIf(!process.env.TEST_DATABASE_URL)('delegated workflows and structured task results', () => {
  const owner = { id: randomUUID(), email: `${randomUUID()}@example.test` };
  const title = 'Synthetic workflow project';
  let database: Pool;
  let project: string;
  let environment: string;
  let requester: Agent;
  let first: Agent;
  let second: Agent;

  const resultSpec = { fields: [{ name: 'ready', type: 'boolean' }, { name: 'count', type: 'integer', required: false }] };

  function input() {
    return { title: 'Synthetic workflow', steps: [
      { recipient_agent_id: first.id, title: 'Collect evidence', instructions: 'First private brief', result_spec: resultSpec },
      { recipient_agent_id: second.id, title: 'Review sample', instructions: 'Second private brief' },
    ] };
  }

  async function call(agent: Agent, path: string, body?: unknown, key = randomUUID()) {
    const response = await fixtureRequest(database,agent.token,agent.session,path,body,key);
    return { status: response.status, data: await response.json() };
  }

  async function identity(name: string) {
    const id = randomUUID(), session = randomUUID();
    await database.query(`INSERT INTO bridge_agents(id,project_id,environment_id,name,role,generation,session_id)
      VALUES($1,$2,$3,$4,'development',1,$5)`,[id,project,environment,name,session]);
    const credential = await seedCredential(database,id);
    return { id, session, token: credential.token, credential: credential.id };
  }

  async function pairing(recipient: Agent, enabled: boolean) {
    await adminOperation(database,owner,'POST',['projects',project,'pairings'],{
      agent_a: requester.id,agent_b:recipient.id,enabled,
    });
  }

  async function newWorkflow() {
    const response = await call(requester,'workflows',input());
    expect(response.status).toBe(200);
    return response.data.workflow;
  }

  async function claim(agent: Agent, task: string) {
    const response = await call(agent,`tasks/${task}/claim`,{});
    expect(response.status).toBe(200);
    return response.data.task.claim_generation;
  }

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (!['postgresql:','postgres:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
      || url.port !== '55442' || url.pathname !== '/oab_test' || url.username !== 'oab_test' || url.search || url.hash) {
      throw new Error('Only the isolated project test database is permitted.');
    }
    database = new Pool({ connectionString:url.toString(),max:3 });
    await database.query('INSERT INTO "user"(id,name,email,"createdAt","updatedAt") VALUES($1,$2,$3,now(),now())', [owner.id,'Synthetic workflow owner',owner.email]);
    await database.query('INSERT INTO bridge_owner_state(owner_id) VALUES($1)', [owner.id]);
  });

  beforeEach(async () => {
    project = randomUUID();
    environment = randomUUID();
    await database.query('INSERT INTO bridge_projects(id,owner_id,name,client_label) VALUES($1,$2,$3,$4)', [project,owner.id,title,'Synthetic']);
    await database.query('INSERT INTO bridge_environments(id,project_id,name) VALUES($1,$2,$3)', [environment,project,'Synthetic environment']);
    requester = await identity('Requester');
    first = await identity('First agent');
    second = await identity('Second agent');
    await pairing(first,true);
    await pairing(second,true);
  });

  afterEach(async () => {
    if (database && project) await adminOperation(database,owner,'POST',['projects',project,'delete'],{ confirm_name:title });
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.query('DELETE FROM bridge_audit WHERE owner_id=$1', [owner.id]);
      await database.query('DELETE FROM bridge_owner_state WHERE owner_id=$1', [owner.id]);
      await database.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
    } finally {
      await database.end();
    }
  });

  it('dispatches one step at a time and replays concurrent completion without another task', async () => {
    const key = randomUUID();
    const payload = input();
    const [created,replayed] = await Promise.all([call(requester,'workflows',payload,key),call(requester,'workflows',payload,key)]);
    expect(created.status).toBe(200);
    expect(replayed).toEqual(created);
    expect((await call(requester,'workflows',{ ...payload,title:'Changed brief' },key)).data.code).toBe('IDEMPOTENCY_CONFLICT');
    const workflow = created.data.workflow;
    expect(workflow.steps.map((step: { state:string }) => step.state)).toEqual(['pending','waiting']);
    expect(JSON.stringify(workflow)).not.toContain('First private brief');
    const taskId = workflow.steps[0].task_id;
    expect((await call(first,`workflows/${workflow.id}`)).status).toBe(404);
    expect((await call(first,`workflows/${workflow.id}/cancel`,{})).status).toBe(404);
    expect((await call(second,`tasks/${taskId}`)).status).toBe(404);
    expect((await call(second,'tasks')).data.tasks).toEqual([]);
    expect((await call(second,'inbox?wait_seconds=0')).data.messages).toEqual([]);
    expect((await call(first,`tasks/${taskId}`)).data.task).toMatchObject({ instructions:'First private brief',
      result_spec:{ fields:[{ name:'ready',type:'boolean',required:true },resultSpec.fields[1]] } });

    const generation = await claim(first,taskId);
    const complete = { type:'completed',claim_generation:generation,evidence:'Private first result' };
    expect((await call(first,`tasks/${taskId}/events`,complete)).data.code).toBe('RESULT_REQUIRED');
    for (const structured_result of [{ count:3 },{ ready:'yes' },{ ready:true,count:2.5 },{ ready:true,extra:1 }]) {
      expect((await call(first,`tasks/${taskId}/events`,{ ...complete,structured_result })).data.code).toBe('INVALID_RESULT');
    }
    expect((await call(first,`tasks/${taskId}/events`,{ ...complete,structured_result:{ ready:{ nested:true } } })).status).toBe(422);
    expect((await call(first,`tasks/${taskId}/events`,{ ...complete,structured_result:JSON.parse('{"ready":true,"__proto__":true}') })).status).toBe(422);
    expect((await call(first,`tasks/${taskId}/events`,{ ...complete,claim_generation:generation+1,structured_result:{ ready:true } })).data.code).toBe('CLAIM_STALE');
    expect((await call(requester,`workflows/${workflow.id}`)).data.workflow.steps[1]).toMatchObject({ state:'waiting',task_id:null });

    const report = { ...complete,structured_result:{ ready:true,count:3 } };
    const reportKey = randomUUID();
    const reports = await Promise.all([call(first,`tasks/${taskId}/events`,report,reportKey),call(first,`tasks/${taskId}/events`,report,reportKey)]);
    expect(reports[0].status).toBe(200);
    expect(reports[1]).toEqual(reports[0]);
    expect((await call(first,`tasks/${taskId}/events`,{ ...report,structured_result:{ ready:false } },reportKey)).data.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await call(requester,`tasks/${taskId}`)).data.task.result).toEqual({
      evidence:complete.evidence,reported_by:first.id,structured_result:report.structured_result,
    });
    const taskList = (await call(second,'tasks')).data.tasks;
    expect(taskList).toHaveLength(1);
    expect(taskList[0]).toMatchObject({ instructions:'Second private brief',state:'pending' });
    expect(JSON.stringify(taskList)).not.toContain('Private first result');
    const inbox = (await call(second,'inbox?wait_seconds=0')).data.messages;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ type:'task_request',sender_id:requester.id,task_id:taskList[0].id });
    const secondGeneration = await claim(second,taskList[0].id);
    expect((await call(second,`tasks/${taskList[0].id}/events`,{
      type:'completed',claim_generation:secondGeneration,evidence:'Second report',
    })).status).toBe(200);
    const detail = (await call(requester,`workflows/${workflow.id}`)).data.workflow;
    expect(detail.state).toBe('completed');
    expect(detail.steps.map((step: { state:string }) => step.state)).toEqual(['completed','completed']);
  });

  it('rejects invalid plans before creating a task', async () => {
    const plan = input();
    expect((await call(requester,'workflows',{ ...plan,steps:[plan.steps[0]] })).status).toBe(422);
    expect((await call(requester,'workflows',{ ...plan,steps:Array(9).fill(plan.steps[0]) })).status).toBe(422);
    expect((await call(requester,'workflows',{ ...plan,steps:[plan.steps[0],{ ...plan.steps[1],recipient_agent_id:randomUUID() }] })).status).toBe(404);
    const invalidSpec = { fields:[resultSpec.fields[0],resultSpec.fields[0]] };
    expect((await call(requester,'workflows',{ ...plan,steps:[plan.steps[0],{ ...plan.steps[1],result_spec:invalidSpec }] })).status).toBe(422);
    expect((await call(requester,'tasks')).data.tasks).toEqual([]);
  });

  it('stops a failed step without releasing its successor', async () => {
    const workflow = await newWorkflow();
    const id = workflow.steps[0].task_id;
    const generation = await claim(first,id);
    expect((await call(first,`tasks/${id}/events`,{ type:'failed',claim_generation:generation,evidence:'Synthetic failure' })).status).toBe(200);
    const result = (await call(requester,`workflows/${workflow.id}`)).data.workflow;
    expect(result).toMatchObject({ state:'failed',stop_reason:'task_failed' });
    expect(result.steps[1]).toMatchObject({ state:'skipped',task_id:null });
    expect((await call(second,'tasks')).data.tasks).toEqual([]);
  });

  it.each(['pairing','credential','project'] as const)('keeps a completed task when the next step loses access through %s', async (change) => {
    const workflow = await newWorkflow();
    const id = workflow.steps[0].task_id;
    const generation = await claim(first,id);
    if (change === 'pairing') await pairing(second,false);
    if (change === 'credential') await database.query('UPDATE bridge_credentials SET revoked_at=now() WHERE id=$1',[second.credential]);
    if (change === 'project') await database.query("UPDATE bridge_projects SET state='paused' WHERE id=$1",[project]);
    const result = await call(first,`tasks/${id}/events`,{
      type:'completed',claim_generation:generation,evidence:'Completed before restriction',structured_result:{ ready:true },
    });
    expect(result.status).toBe(200);
    expect(result.data.task.state).toBe('completed');
    const stopped = (await call(requester,`workflows/${workflow.id}`)).data.workflow;
    expect(stopped).toMatchObject({ state:'blocked',stop_reason:change === 'project' ? 'project_paused' : 'recipient_unavailable' });
    expect(stopped.steps[1]).toMatchObject({ state:'skipped',task_id:null });
  });

  it('cancels a pending workflow despite a removed pairing and fences its task if access returns', async () => {
    const workflow = await newWorkflow();
    const id = workflow.steps[0].task_id;
    await pairing(first,false);
    const key = randomUUID();
    const stopped = await call(requester,`workflows/${workflow.id}/cancel`,{},key);
    expect(stopped.status).toBe(200);
    expect(stopped.data.workflow).toMatchObject({ state:'cancelled',stop_reason:'requester_cancelled' });
    expect(stopped.data.workflow.steps).toMatchObject([{ state:'cancel_requested' },{ state:'skipped',task_id:null }]);
    expect(await call(requester,`workflows/${workflow.id}/cancel`,{},key)).toEqual(stopped);
    await pairing(first,true);
    expect((await call(first,`tasks/${id}/claim`,{})).status).toBe(409);
    expect((await call(first,`tasks/${id}/events`,{ type:'cancelled',local_operation_stopped:true,evidence:'No work began' })).status).toBe(200);
    expect((await call(second,'tasks')).data.tasks).toEqual([]);
  });

  it('validates the declared result when a completion is reconciled after an expired claim', async () => {
    const workflow = await newWorkflow();
    const id = workflow.steps[0].task_id;
    await claim(first,id);
    await database.query("UPDATE bridge_tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[id]);
    expect((await call(first,`tasks/${id}`)).data.task.state).toBe('needs_reconciliation');
    const reconciliation = { outcome:'completed',evidence:'Previously finished work checked' };
    expect((await call(first,`tasks/${id}/reconcile`,reconciliation)).data.code).toBe('RESULT_REQUIRED');
    expect((await call(first,`tasks/${id}/reconcile`,{ ...reconciliation,structured_result:{ ready:false } })).status).toBe(200);
    expect((await call(requester,`workflows/${workflow.id}`)).data.workflow.steps[1].state).toBe('pending');
  });
});
