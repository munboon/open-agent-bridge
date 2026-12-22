import {promptTemplateIds,roleWorkInstructions} from '../src/lib/agent-instructions';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { provisionProject as configuredProject } from '../src/lib/project-kit';
import { adminOperation, ownerTransaction } from '../src/lib/admin-service';
import { handleAgentRequest } from '../src/lib/agent-api';
import { assignmentGuide, issueEnrollment } from '../src/lib/agent-enrollment';
import { signedHeaders } from '../scripts/bridge-client.mjs';
import { fixtureRequest, seedCredential } from './support/seed-credential';

const pair=[{name:'Development',agents:[{name:'Developer',prompt_template:'development'}]},{name:'Deployment',agents:[{name:'Deployment Agent',prompt_template:'deployment'}]}];
const provisionProject=(database:Pool,owner:{id:string;email:string},body:Record<string,unknown>)=>configuredProject(database,owner,{...body,environments:pair},randomUUID());

function identityFromPrompt(id:string,prompt:string) {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  return {id,origin:/^Bridge origin: (\S+)$/m.exec(prompt)![1],token:/^Enrollment code: (\S+)$/m.exec(prompt)![1],
    device:{os:'linux',machine:'a'.repeat(64),installation:randomUUID()},session:undefined as string|undefined,
    publicKey:publicKey.export({format:'pem',type:'spki'}).toString(),privateKey:privateKey.export({format:'pem',type:'pkcs8'}).toString()};
}
type SignedAgent=ReturnType<typeof identityFromPrompt>;

describe.skipIf(!process.env.TEST_DATABASE_URL)('configured portal provisioning', () => {
  let database: Pool;
  const owner = { id: randomUUID(), email: `provision-${randomUUID()}@example.test` };
  function setup(projectId:string,agentId:string,body:unknown={}) {
    return ownerTransaction(database,owner,client=>issueEnrollment(client,owner,projectId,agentId,body));
  }
  async function call(agent:SignedAgent,path:string,body?:unknown) {
    const target='/api/v1/'+path,method=body===undefined?'GET':'POST',raw=body===undefined?'':JSON.stringify(body);
    const response=await handleAgentRequest(new Request(agent.origin+target,{
      method,headers:signedHeaders(agent,method,target,raw,randomUUID()),body:body===undefined?undefined:raw,
    }),database);
    return {status:response.status,data:await response.json()};
  }
  async function connect(agent:SignedAgent) {
    const challenge=await call(agent,'sessions/challenge',{});
    expect(challenge.status).toBe(200);
    const session=await call(agent,'sessions',{challenge:challenge.data.challenge});
    expect(session.status).toBe(200);
    agent.session=session.data.session_id;
  }
  async function claim(agent:SignedAgent) {
    const registered=await call(agent,'enrollments/claim',{public_key:agent.publicKey});
    expect(registered.status).toBe(200);
    expect(registered.data).toMatchObject({registered:true,agent_id:agent.id});
    await connect(agent);
    return agent;
  }
  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '55442' || url.pathname !== '/oab_test') throw Error('Isolated test DB required');
    database = new Pool({ connectionString: url.toString() });
    await database.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())', [owner.id,'Synthetic provisioning',owner.email]);
    await database.query('INSERT INTO bridge_owner_state(owner_id,active) VALUES($1,true)', [owner.id]);
  });
  afterAll(async () => {
    if (!database) return;
    const projects = await database.query('SELECT id,name FROM bridge_projects WHERE owner_id=$1', [owner.id]);
    for (const project of projects.rows) await adminOperation(database,owner,'POST',['projects',project.id,'delete'],{confirm_name:project.name});
    await database.query('DELETE FROM bridge_audit WHERE owner_id=$1', [owner.id]);
    await database.query('DELETE FROM bridge_owner_state WHERE owner_id=$1', [owner.id]);
    await database.query('DELETE FROM "user" WHERE id=$1', [owner.id]);
    await database.end();
  });
  it('creates only explicitly named environments and agents and safely retries setup',async()=>{
    const input={name:'Research team',client_label:'Synthetic',environments:[{name:'Office',agents:[{name:'Analyst',prompt_template:'discovery'},{name:'Reviewer',prompt_template:'discovery'}]},{name:'Archive',agents:[{name:'Archivist',prompt_template:'discovery'}]}]};
    const key=randomUUID();const result=await configuredProject(database,owner,input,key);expect(await configuredProject(database,owner,input,key)).toEqual(result);
    const environments=(await database.query('SELECT name FROM bridge_environments WHERE project_id=$1 ORDER BY name',[result.projectId])).rows;expect(environments.map(e=>e.name)).toEqual(['Archive','Office']);
    const agents=(await database.query('SELECT name,prompt_template FROM bridge_agents WHERE project_id=$1 ORDER BY name',[result.projectId])).rows;expect(agents.map(a=>a.name)).toEqual(['Analyst','Archivist','Reviewer']);expect(agents.every(a=>a.prompt_template==='discovery')).toBe(true);
    await expect(configuredProject(database,owner,{name:'Incomplete',client_label:'Synthetic'},randomUUID())).rejects.toThrow();
    await expect(configuredProject(database,owner,{...input,environments:[input.environments[0],input.environments[0]]},randomUUID())).rejects.toThrow();
    const environment=await adminOperation(database,owner,'POST',['projects',result.projectId,'environments'],{name:'Empty environment',create_agent:false}) as any;
    expect((await database.query('SELECT id FROM bridge_agents WHERE environment_id=$1',[environment.id])).rowCount).toBe(0);
  });
  it('assigns stable short portal IDs and enforces project scope when resolving threads',async()=>{
    const {projectId}=await provisionProject(database,owner,{name:'Portal addresses',client_label:'Synthetic'});
    const snap:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(snap.project.public_id).toMatch(/^[a-f0-9]{10}$/);
    expect(snap.agents[0].public_id).toMatch(/^[a-f0-9]{10}$/);
    const token='a'+snap.agents[0].public_id;
    expect(await adminOperation(database,owner,'GET',['projects',projectId,'portal-thread',token],null)).toEqual({selection:'owner:'+snap.agents[0].id});
    const other=await provisionProject(database,owner,{name:'Other address',client_label:'Synthetic'});
    await expect(adminOperation(database,owner,'GET',['projects',other.projectId,'portal-thread',token],null)).rejects.toMatchObject({status:404});
    await database.query('UPDATE bridge_projects SET name=$2 WHERE id=$1',[projectId,'Renamed']);
    expect((await adminOperation(database,owner,'GET',['projects',projectId],null) as any).project.public_id).toBe(snap.project.public_id);
  });
  it('shows the chat shortcut for every role and preserves an explicit opt-out through replacement',async()=>{
    const {projectId}=await provisionProject(database,owner,{name:'Display checkbox',client_label:'Synthetic'});
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const agent=snapshot.agents.find((a:any)=>a.role==='deployment');
    expect(snapshot.agents.every((a:any)=>a.chat_visible===true)).toBe(true);
    const first=await setup(projectId,agent.id);
    await claim(identityFromPrompt(agent.id,first.prompt));
    const instructionsPath=['projects',projectId,'agents',agent.id,'instructions'];
    const current:any=await adminOperation(database,owner,'GET',instructionsPath,null);
    expect(current.chat_visible).toBe(true);
    await adminOperation(database,owner,'POST',instructionsPath,{
      chat_visible:false,prompt_template:agent.prompt_template,work_instructions:null,expected_revision:current.revision,
    });
    const replacement=await setup(projectId,agent.id,{replace:true});
    await claim(identityFromPrompt(agent.id,replacement.prompt));
    const updated:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(updated.agents.find((a:any)=>a.id===agent.id).chat_visible).toBe(false);
  });
  it('starts with setup needed and claims separate one-time prompts for each identity',async()=>{
    const start=Date.now();
    const {projectId}=await provisionProject(database,owner,{name:'Ready project',client_label:'Synthetic'});
    const initial:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(initial.environments).toHaveLength(2);
    expect(initial.agents.map((a:any)=>a.name).sort()).toEqual(['Deployment Agent','Developer']);
    expect(initial.credentials).toEqual([]);
    for(const agent of initial.agents) {
      expect(agent.active).toBe(true);
      expect(agent.status).toMatchObject({connection:'setup_needed',provisioned:false});
    }
    const [first,second]=initial.agents;
    const base=['projects',projectId,'agents',first.id];
    await expect(adminOperation(database,owner,'GET',[...base,'kit'],null)).rejects.toMatchObject({status:405,code:'METHOD_NOT_ALLOWED'});
    for(const retired of ['kit','credentials','takeover']) {
      await expect(adminOperation(database,owner,'POST',[...base,retired],{})).rejects.toMatchObject({status:404,code:'NOT_FOUND'});
    }
    await expect(setup(randomUUID(),first.id)).rejects.toMatchObject({code:'NOT_FOUND'});
    const firstSetup=await setup(projectId,first.id,{expires_days:60});
    const secondSetup=await setup(projectId,second.id,{expires_days:60});
    const firstAgent=identityFromPrompt(first.id,firstSetup.prompt);
    const secondAgent=identityFromPrompt(second.id,secondSetup.prompt);
    expect(firstSetup.enrollment_id).not.toBe(secondSetup.enrollment_id);
    const before:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(before.credentials).toHaveLength(2);
    expect(before.agents.every((a:any)=>a.status.access_mode==='pending')).toBe(true);
    expect(Date.parse(firstSetup.access_expires_at!)-start).toBeGreaterThanOrEqual(60*86400000);
    const {status:pendingStatus}=await call(firstAgent,'bootstrap');
    expect(pendingStatus).toBe(401);
    await claim(firstAgent);
    const beforeSecond:any=await adminOperation(database,owner,'GET',[...base,'enrollments',firstSetup.enrollment_id],null);
    expect(beforeSecond.status).toBe('claimed');
    expect((await call(secondAgent,'bootstrap')).status).toBe(401);
    await claim(secondAgent);
    for(const [agent,identity] of [[first,firstAgent],[second,secondAgent]] as const) {
      const bootstrap=await call(identity,'bootstrap');
      expect(bootstrap.status).toBe(200);
      expect(bootstrap.data.identity).toMatchObject({id:agent.id,name:agent.name,role:agent.role,
        project_id:projectId,environment_id:agent.environment_id});
      const preview:any=await adminOperation(database,owner,'GET',['projects',projectId,'agents',agent.id,'instructions'],null);
      expect(preview.instructions).toBe(assignmentGuide(agent));
      expect(preview.runtime).toMatch(/^Start one listener/);
      expect(preview.startup).toMatch(/^Connect with the saved identity/);
      expect(JSON.stringify(preview).includes(identity.token)).toBe(false);
      await expect(adminOperation(database,{id:randomUUID(),email:'other@example.test'},'GET',
        ['projects',projectId,'agents',agent.id,'instructions'],null)).rejects.toMatchObject({code:'OWNER_DISABLED'});
    }
    expect((await call({...firstAgent,privateKey:secondAgent.privateKey},'bootstrap')).status).toBe(401);
    const updated:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(updated.agents.every((a:any)=>a.status.provisioned&&a.status.access_mode==='signed')).toBe(true);
    expect(JSON.stringify(updated).includes(firstAgent.token)||JSON.stringify(updated).includes(secondAgent.token)).toBe(false);
  });
  it('connects signed office, UAT and production identities and retains owner pairing blocks',async()=>{
    const {projectId}=await provisionProject(database,owner,{name:'Environment network',client_label:'Synthetic'});
    const admin=(path:string[],body:unknown)=>adminOperation(database,owner,'POST',['projects',projectId,...path],body);
    const read=()=>adminOperation(database,owner,'GET',['projects',projectId],null) as Promise<any>;
    const initial=await read();
    const developer=initial.agents.find((a:any)=>a.role==='development');
    const uat=initial.agents.find((a:any)=>a.role==='deployment');
    const env:any=await admin(['environments'],{name:'Production'});
    const production=(await read()).agents.find((a:any)=>a.environment_id===env.id);
    expect(production.name).toBe('Production Agent');
    expect(production.status).toMatchObject({connection:'setup_needed',provisioned:false});
    await admin(['agents',production.id,'name'],{name:'Production Deployment'});
    await admin(['agents',developer.id,'name'],{name:'Open Developer'});
    await admin(['agents',uat.id,'name'],{name:'UAT Deployment'});
    const reviewer:any=await admin(['agents'],{name:'Production reviewer',role:'development',environment_id:env.id});
    const entries:SignedAgent[]=[];
    for(const [agent,name] of [[developer,'Open Developer'],[uat,'UAT Deployment'],[production,'Production Deployment'],[reviewer,'Production reviewer']] as const) {
      const enrollment=await setup(projectId,agent.id);
      const entry=await claim(identityFromPrompt(agent.id,enrollment.prompt));
      expect((await call(entry,'bootstrap')).data.identity).toMatchObject({id:agent.id,name,environment_id:agent.environment_id});
      entries.push(entry);
    }
    for(const entry of entries) {
      const {data:{peers}}=await call(entry,'peers');
      expect(peers.map((p:any)=>p.id).sort()).toEqual(entries.filter(e=>e.id!==entry.id).map(e=>e.id).sort());
      expect(peers.every((p:any)=>p.environment_id&&p.environment_name)).toBe(true);
    }
    const [office,u,p]=entries;
    const conversation=await call(u,'conversations',{recipient_agent_id:p.id});
    expect(conversation.status).toBe(200);
    const sent=await call(u,'messages',{conversation_id:conversation.data.id,recipient_agent_id:p.id,type:'note',body:'UAT verification complete'});
    expect(sent.status).toBe(200);
    expect((await call(p,'inbox?wait_seconds=0')).data.messages.map((m:any)=>m.id)).toContain(sent.data.id);
    await admin(['agents',developer.id,'name'],{name:'Renamed Office'});
    expect((await call(office,'bootstrap')).data.identity.name).toBe('Renamed Office');
    await admin(['pairings'],{agent_a:u.id,agent_b:p.id,enabled:false});
    expect((await call(u,'sessions/current/close',{})).status).toBe(200);
    u.session=undefined;
    await connect(u);
    expect((await call(u,'peers')).data.peers.map((peer:any)=>peer.id)).not.toContain(p.id);
    expect((await call(u,'conversations',{recipient_agent_id:p.id})).status).toBe(404);
    await admin(['agents',production.id,'state'],{active:false});
    expect((await call(p,'bootstrap')).status).toBe(401);
    const replacement:any=await admin(['agents'],{name:'Production replacement',role:'deployment',environment_id:env.id});
    await admin(['agents',production.id,'state'],{active:true});
    expect((await read()).agents.filter((agent:any)=>agent.environment_id===env.id&&agent.active)).toHaveLength(3);
    await admin(['agents',replacement.id,'state'],{active:false});
    expect((await call(p,'bootstrap')).status).toBe(200);
  });
  it('creates a new environment and agent without opening a setup window',async()=>{
    const {projectId}=await provisionProject(database,owner,{name:'Atomic environment',client_label:'Synthetic'});
    const environment=await adminOperation(database,owner,'POST',['projects',projectId,'environments'],
      {name:'Prompt setup environment'}) as {id:string};
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    expect(snapshot.credentials).toEqual([]);
    expect(snapshot.agents.find((agent:any)=>agent.environment_id===environment.id)?.status).toMatchObject({
      connection:'setup_needed',provisioned:false,
    });
  });
  it('serves current assignments to the signed agent, rejects stale edits and restores templates', async () => {
    const {projectId}=await provisionProject(database,owner,{name:'Prompt editing',client_label:'Synthetic'});
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const agent=snapshot.agents[0],peer=snapshot.agents[1];
    const path=['projects',projectId,'agents',agent.id,'instructions'];
    const initial:any=await adminOperation(database,owner,'GET',path,null);
    expect(initial.templates.map((t:any)=>t.id)).toEqual([...promptTemplateIds]);
    const text='Inspect the selected project folder. Report verified inventory. Do not change services.';
    const appearance={icon:'shield',color:'teal',image:null};
    const saved:any=await adminOperation(database,owner,'POST',path,{appearance,name:'Site assessment',chat_visible:true,prompt_template:'discovery',work_instructions:text,expected_revision:0});
    expect(saved).toMatchObject({name:'Site assessment',chat_visible:true,work_instructions:text,customized:true,revision:1,prompt_template:'discovery'});
    expect(saved.appearance).toEqual(appearance);
    expect((await adminOperation(database,owner,'GET',['projects',projectId],null) as any).agents.find((a:any)=>a.id===agent.id).appearance).toEqual(appearance);
    expect(saved.instructions).toContain(text);
    expect(saved.instructions).toContain('Your current assignment');
    expect([saved.instructions,saved.runtime,saved.startup].join(' ')).not.toMatch(/Codex|ChatGPT|bridge_request|Start-Agent/);
    expect((await database.query('SELECT role FROM bridge_agents WHERE id=$1',[agent.id])).rows[0].role).toBe(agent.role);
    expect(await adminOperation(database,owner,'GET',path,null)).toEqual(saved);
    await expect(adminOperation(database,owner,'POST',path,{prompt_template:'development',work_instructions:'Lost edit',expected_revision:0})).rejects.toMatchObject({code:'INSTRUCTIONS_CHANGED'});
    await expect(adminOperation(database,owner,'POST',path,{prompt_template:'discovery',work_instructions:' ',expected_revision:1})).rejects.toThrow();
    await expect(adminOperation(database,owner,'POST',path,{prompt_template:'discovery',work_instructions:'x'.repeat(16001),expected_revision:1})).rejects.toThrow();
    await expect(adminOperation(database,{id:randomUUID(),email:'outsider@example.test'},'POST',path,{prompt_template:'discovery',work_instructions:text,expected_revision:1})).rejects.toThrow();
    const other=await provisionProject(database,owner,{name:'Other prompt project',client_label:'Synthetic'});
    await expect(adminOperation(database,owner,'POST',['projects',other.projectId,'agents',agent.id,'instructions'],{prompt_template:'discovery',work_instructions:text,expected_revision:1})).rejects.toThrow();
    expect((await adminOperation(database,owner,'GET',['projects',projectId,'agents',peer.id,'instructions'],null) as any).customized).toBe(false);
    const enrollment=await setup(projectId,agent.id);
    const signed=await claim(identityFromPrompt(agent.id,enrollment.prompt));
    const peerSetup=await setup(projectId,peer.id);
    const signedPeer=await claim(identityFromPrompt(peer.id,peerSetup.prompt));
    const connection=await call(signed,'guides/connection');
    expect(connection.status).toBe(200);
    expect(connection.data.instructions).toBe(saved.instructions);
    expect((await call(signedPeer,'guides/connection')).data.instructions).not.toContain(text);
    expect((await call(signed,'bootstrap')).data.identity.name).toBe('Site assessment');
    expect((await adminOperation(database,owner,'GET',path,null) as any).revision).toBe(1);

    const restored:any=await adminOperation(database,owner,'POST',path,{prompt_template:'deployment',work_instructions:null,expected_revision:1});
    expect(restored).toMatchObject({customized:false,revision:2,prompt_template:'deployment'});
    expect(restored.work_instructions).toBe(restored.default_instructions);
    expect(restored.instructions).not.toContain(text);
    expect((await call(signed,'guides/connection')).data.instructions).toBe(restored.instructions);
  });
  it('persists editable templates at creation and previews exact custom instructions',async()=>{
    const text='Plan support operations. Escalate unresolved incidents to the named engineering peer.';
    const configured=promptTemplateIds.map(template=>({name:template,prompt_template:template,work_instructions:template==='custom'?text:roleWorkInstructions(template)+'\nReport the assigned ticket ID.'}));
    const {projectId}=await configuredProject(database,owner,{name:'All templates',client_label:'Synthetic',environments:[{name:'Office',agents:configured}]},randomUUID());
    const rows=(await database.query('SELECT id,name,role,prompt_template,work_instructions FROM bridge_agents WHERE project_id=$1',[projectId])).rows;
    expect(rows).toHaveLength(configured.length);
    for(const agent of rows){
      expect(agent.work_instructions).toBe(configured.find(a=>a.name===agent.name)!.work_instructions);
      const preview:any=await adminOperation(database,owner,'GET',['projects',projectId,'agents',agent.id,'instructions'],null);
      expect(preview.instructions).toBe(assignmentGuide(agent));
      expect(preview.work_instructions).toBe(agent.work_instructions);
    }
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const extra:any=await adminOperation(database,owner,'POST',['projects',projectId,'agents'],{environment_id:snapshot.environments[0].id,name:'Extra support',prompt_template:'support_l2',work_instructions:text});
    expect((await adminOperation(database,owner,'GET',['projects',projectId,'agents',extra.id,'instructions'],null) as any).work_instructions).toBe(text);
    await expect(configuredProject(database,owner,{name:'No purpose',client_label:'Synthetic',environments:[{name:'Office',agents:[{name:'Blank',prompt_template:'custom'}]}]},randomUUID())).rejects.toThrow();
    await expect(adminOperation(database,owner,'POST',['projects',projectId,'agents'],{environment_id:snapshot.environments[0].id,name:'Blank',prompt_template:'custom'})).rejects.toThrow();
    await expect(adminOperation(database,owner,'POST',['projects',projectId,'agents',extra.id,'instructions'],{prompt_template:'custom',work_instructions:null,expected_revision:0})).rejects.toThrow();
  });
  it('creates discovery agents and environment agents with portable template defaults', async () => {
    const {projectId}=await provisionProject(database,owner,{name:'Discovery templates',client_label:'Synthetic'});
    const environment:any=await adminOperation(database,owner,'POST',['projects',projectId,'environments'],{name:'Assessment',prompt_template:'discovery'});
    const created:any=await adminOperation(database,owner,'POST',['projects',projectId,'agents'],{environment_id:environment.id,prompt_template:'discovery'});
    expect(created).toMatchObject({name:'General purpose Agent',prompt_template:'discovery'});
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    for(const agent of snapshot.agents.filter((a:any)=>a.environment_id===environment.id)) {
      expect(agent.prompt_template).toBe('discovery');
      const preview:any=await adminOperation(database,owner,'GET',['projects',projectId,'agents',agent.id,'instructions'],null);
      expect(preview.work_instructions).toContain('Do not assume a deployment assignment');
      expect(preview.instructions).not.toMatch(/[A-Z]:\\|Start-Agent\.ps1|ListAgents|SendMessage/);
    }
  });
  it('revokes an unclaimed prompt and denies registration with its code', async () => {
    const {projectId}=await provisionProject(database,owner,{name:'Revoked pending prompt',client_label:'Synthetic'});
    const initial:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const agentId=initial.agents[0].id;
    const enrollment=await setup(projectId,agentId);
    const statusPath=['projects',projectId,'agents',agentId,'enrollments',enrollment.enrollment_id];
    expect(await adminOperation(database,owner,'GET',statusPath,null)).toMatchObject({status:'pending'});
    await adminOperation(database,owner,'POST',['projects',projectId,'credentials',enrollment.enrollment_id,'revoke'],{unclaimed_only:true});
    expect(await adminOperation(database,owner,'GET',statusPath,null)).toMatchObject({status:'revoked'});
    const signed=identityFromPrompt(agentId,enrollment.prompt);
    expect((await call(signed,'enrollments/claim',{public_key:signed.publicKey})).status).toBe(401);
  });
  it('extends project credentials once, including expired access, without reviving revoked or disabled access', async () => {
    const {projectId}=await provisionProject(database,owner,{name:'Validity extension',client_label:'Synthetic'});
    const other=await provisionProject(database,owner,{name:'Other validity',client_label:'Synthetic'});
    const snapshot:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const [firstAgent,secondAgent]=snapshot.agents;
    const first=await seedCredential(database,firstAgent.id);
    const second=await seedCredential(database,secondAgent.id);
    const revoked=await seedCredential(database,firstAgent.id);
    await adminOperation(database,owner,'POST',['projects',projectId,'credentials',revoked.id,'revoke'],{});
    await adminOperation(database,owner,'POST',['projects',projectId,'agents',secondAgent.id,'state'],{active:false});
    await database.query("UPDATE bridge_credentials SET expires_at=now()-interval '1 day' WHERE id=$1",[first.id]);
    expect((await fixtureRequest(database,first.token,null,'bootstrap')).status).toBe(401);
    const before=(await database.query('SELECT id,expires_at,revoked_at FROM bridge_credentials WHERE agent_id=ANY($1::uuid[])',[snapshot.agents.map((a:any)=>a.id)])).rows;
    const otherBefore:any=await adminOperation(database,owner,'GET',['projects',other.projectId],null);
    const path=['projects',projectId,'extend-validity'],key=randomUUID(),start=Date.now();
    const extend=()=>adminOperation(database,owner,'POST',path,{days:30},{key});
    const results=await Promise.all([extend(),extend()]);
    expect(results[0]).toMatchObject({days:30,agents_extended:2,credentials_extended:2,agents_skipped:0});
    expect(results[1]).toEqual(results[0]);
    const after:any=await adminOperation(database,owner,'GET',['projects',projectId],null);
    const expiry=(id:string)=>new Date(after.credentials.find((c:any)=>c.id===id).expires_at).getTime();
    expect(expiry(first.id)).toBeGreaterThanOrEqual(start+30*86400000);
    expect(expiry(first.id)).toBeLessThan(Date.now()+30*86400000+1000);
    expect(expiry(second.id)).toBe(new Date(before.find(c=>c.id===second.id).expires_at).getTime()+30*86400000);
    expect(expiry(revoked.id)).toBe(new Date(before.find(c=>c.id===revoked.id).expires_at).getTime());
    expect(after.credentials.find((c:any)=>c.id===revoked.id).revoked_at).toBeTruthy();
    expect(after.agents.find((a:any)=>a.id===secondAgent.id).active).toBe(false);
    expect((await fixtureRequest(database,first.token,null,'bootstrap')).status).toBe(200);
    expect((await fixtureRequest(database,second.token,null,'bootstrap')).status).toBe(401);
    expect((await fixtureRequest(database,revoked.token,null,'bootstrap')).status).toBe(401);
    const otherAfter:any=await adminOperation(database,owner,'GET',['projects',other.projectId],null);
    expect(otherAfter.credentials).toEqual(otherBefore.credentials);
    await expect(adminOperation(database,owner,'POST',path,{days:0},{key:randomUUID()})).rejects.toThrow();
    await expect(adminOperation(database,owner,'POST',path,{days:31},{key})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await expect(adminOperation(database,{id:randomUUID(),email:'outsider@example.test'},'POST',path,{days:30},{key:randomUUID()})).rejects.toThrow();
  });
  it('rejects disabled owners before creating any project', async () => {
    await database.query('UPDATE bridge_owner_state SET active=false WHERE owner_id=$1',[owner.id]);
    try {
      await expect(provisionProject(database,owner,{name:'Forbidden project',client_label:'Synthetic'})).rejects.toThrow();
      expect((await database.query('SELECT id FROM bridge_projects WHERE owner_id=$1 AND name=$2',[owner.id,'Forbidden project'])).rowCount).toBe(0);
    } finally { await database.query('UPDATE bridge_owner_state SET active=true WHERE owner_id=$1',[owner.id]); }
  });
});
