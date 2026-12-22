import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {Pool} from 'pg';
import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {adminOperation,ownerTransaction} from '../src/lib/admin-service';
import {issueEnrollment} from '../src/lib/agent-enrollment';
import {handleAgentRequest} from '../src/lib/agent-api';
import {signedHeaders} from '../scripts/bridge-client.mjs';
import {newCredential,recordAttempt} from '../src/lib/agent-auth';
import {seedCredential} from './support/seed-credential';

type SignedAgent={token:string;origin:string;device:{os:string;machine:string;installation:string};privateKey:string;publicKey:string;session?:string};

describe.skipIf(!process.env.TEST_DATABASE_URL)('unlimited access PostgreSQL regressions',()=>{
  let db:Pool,project:string,otherProject:string;
  const owner={id:randomUUID(),email:randomUUID()+'@example.test'};
  const admin=(path:string[],body:unknown={},key?:string)=>adminOperation(db,owner,'POST',path,body,{key});
  const snapshot=(id=project)=>adminOperation(db,owner,'GET',['projects',id],null) as Promise<any>;
  const transaction=<T,>(work:Parameters<typeof ownerTransaction<T>>[2])=>ownerTransaction(db,owner,work);
  async function agent(projectId=project){
    const env:any=await admin(['projects',projectId,'environments'],{name:'Host '+randomUUID(),create_agent:false});
    const a:any=await admin(['projects',projectId,'agents'],{name:'Synthetic agent',environment_id:env.id});return a.id as string;
  }
  async function call(config:SignedAgent,path:string,body?:unknown,overrides:Record<string,string>={}){
    const method=body===undefined?'GET':'POST',raw=body===undefined?'':JSON.stringify(body),key=randomUUID();
    const headers=signedHeaders(config,method,'/api/v1/'+path,raw,key);
    const response=await handleAgentRequest(new Request(config.origin+'/api/v1/'+path,{method,headers:{...headers,...overrides},body:body===undefined?undefined:raw}),db);
    return {status:response.status,data:await response.json()};
  }
  async function portable(expires_days:number|null=null,existingId?:string){
    const agentId=existingId??await agent();const setup=await transaction(c=>issueEnrollment(c,owner,project,agentId,{expires_days,replace:!!existingId}));
    const keys=generateKeyPairSync('ed25519');
    return {setup,agentId,session:undefined as string|undefined,origin:/^Bridge origin: (\S+)$/m.exec(setup.prompt)![1],
      token:/^Enrollment code: (\S+)$/m.exec(setup.prompt)![1],device:{os:'linux',machine:'a'.repeat(64),installation:randomUUID()},
      privateKey:keys.privateKey.export({format:'pem',type:'pkcs8'}).toString(),publicKey:keys.publicKey.export({format:'pem',type:'spki'}).toString()};
  }
  async function openSession(config:SignedAgent) {
    const challenge=await call(config,'sessions/challenge',{});
    expect(challenge.status).toBe(200);
    return call(config,'sessions',{challenge:challenge.data.challenge});
  }
  async function claim(config:SignedAgent) {
    expect((await call(config,'enrollments/claim',{public_key:config.publicKey})).status).toBe(200);
    const session=await openSession(config);
    expect(session.status).toBe(200);
    config.session=session.data.session_id;
  }
  beforeAll(async()=>{
    const url=new URL(process.env.TEST_DATABASE_URL!);if(url.hostname!=='127.0.0.1'||url.port!=='55442'||url.pathname!=='/oab_test')throw Error('Isolated test DB required');
    db=new Pool({connectionString:url.toString()});
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())',[owner.id,'Synthetic unlimited tests',owner.email]);
    await db.query('INSERT INTO bridge_owner_state(owner_id,active) VALUES($1,true)',[owner.id]);
    project=(await admin(['projects'],{name:'Unlimited tests',client_label:'Synthetic'}) as any).id;
    otherProject=(await admin(['projects'],{name:'Other duration tests',client_label:'Synthetic'}) as any).id;
  });
  afterAll(async()=>{
    if(db){for(const p of (await db.query('SELECT id,name FROM bridge_projects WHERE owner_id=$1',[owner.id])).rows)await admin(['projects',p.id,'delete'],{confirm_name:p.name});
      await db.query('DELETE FROM bridge_idempotency WHERE actor_id=$1',[owner.id]);await db.query('DELETE FROM bridge_audit WHERE owner_id=$1',[owner.id]);await db.query('DELETE FROM bridge_owner_state WHERE owner_id=$1',[owner.id]);await db.query('DELETE FROM "user" WHERE id=$1',[owner.id]);await db.end();}
  });
  it('preserves finite enrollment defaults and rejects raw issuance and invalid durations',async()=>{
    const id=await agent(),start=Date.now();
    const rawPath=['projects',project,'agents',id,'credentials'];
    const initial=(await snapshot()).credentials.length;
    await expect(admin(rawPath)).rejects.toMatchObject({code:'NOT_FOUND'});
    await expect(admin(rawPath,{expires_days:null})).rejects.toMatchObject({code:'NOT_FOUND'});
    expect((await snapshot()).credentials.length).toBe(initial);
    const setup=await transaction(c=>issueEnrollment(c,owner,project,id,{}));
    expect(Date.parse(setup.access_expires_at!)).toBeGreaterThanOrEqual(start+60*86400000);
    expect(Date.parse(setup.access_expires_at!)).toBeLessThanOrEqual(Date.now()+60*86400000);
    const before=(await snapshot()).credentials.length;
    for(const value of ['', 'unlimited',0,91,1.5]){
      await expect(transaction(c=>issueEnrollment(c,owner,project,id,{expires_days:value}))).rejects.toThrow();
      await expect(admin(['projects',project,'extend-validity'],{days:value},randomUUID())).rejects.toThrow();
    }
    expect((await snapshot()).credentials.length).toBe(before);
  });
  it('cannot turn a token without a setup grant into a signed installation',async()=>{
    const id=await agent(),credential=newCredential();
    await db.query("INSERT INTO bridge_credentials(id,agent_id,digest,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [credential.id,id,credential.digest]);
    const claimed={...await portable(),agentId:id,token:credential.token};
    try{
      for(const [path,body] of [['bootstrap',undefined],['enrollments/claim',{public_key:claimed.publicKey}],['sessions/challenge',{}]] as const){
        expect((await call(claimed,path,body)).status).toBe(401);
      }
      expect((await db.query('SELECT public_key,bound_at FROM bridge_credentials WHERE id=$1',[credential.id])).rows)
        .toEqual([{public_key:null,bound_at:null}]);
      expect((await snapshot()).agents.find((a:any)=>a.id===id).status).toMatchObject({provisioned:false,access_mode:'none'});
    }finally{
      await db.query('DELETE FROM bridge_credentials WHERE id=$1',[credential.id]);
    }
  });
  it('claims unlimited access with independent 30-minute setup deadline and preserves proofs and device binding',async()=>{
    const c=await portable(),now=Date.now();expect(c.setup.access_expires_at).toBeNull();expect(Date.parse(c.setup.expires_at)-now).toBeGreaterThan(29*60000);expect(Date.parse(c.setup.expires_at)-now).toBeLessThanOrEqual(30*60000);expect(c.setup.prompt.includes('Unlimited (until revoked)')).toBe(true);
    expect((await snapshot()).agents.find((a:any)=>a.id===c.agentId).status).toMatchObject({provisioned:false,access_mode:'pending'});
    expect((await call(c,'bootstrap')).status).toBe(401);await claim(c);expect((await call(c,'bootstrap')).status).toBe(200);
    const unsigned=await handleAgentRequest(new Request(c.origin+'/api/v1/bootstrap',{headers:{Authorization:'Bearer '+c.token}}),db);
    expect(unsigned.status).toBe(401);
    expect((await call(c,'bootstrap',undefined,{'X-Bridge-Proof':''})).status).toBe(401);
    expect((await call({...c,device:{...c.device,machine:'b'.repeat(64)}},'bootstrap')).status).toBe(403);
    expect((await call({...c,session:randomUUID()},'peers')).status).toBe(409);
    expect((await snapshot()).agents.find((a:any)=>a.id===c.agentId).status).toMatchObject({provisioned:true,access_mode:'signed'});
    await db.query("UPDATE bridge_credentials SET enrollment_expires_at=now()-interval '1 second' WHERE agent_id=$1",[c.agentId]);expect((await call(c,'bootstrap')).status).toBe(200);
    const expired=await portable();await db.query("UPDATE bridge_credentials SET enrollment_expires_at=now()-interval '1 second' WHERE agent_id=$1",[expired.agentId]);expect((await call(expired,'enrollments/claim',{public_key:expired.publicKey})).status).toBe(410);
  });
  it('keeps replacement-on-claim and session fencing for unlimited installations',async()=>{
    const old=await portable();await claim(old);
    await expect(transaction(c=>issueEnrollment(c,owner,project,old.agentId,{}))).rejects.toMatchObject({code:'ALREADY_ENROLLED'});
    const fresh=await portable(null,old.agentId);
    expect((await call(old,'peers')).status).toBe(200);await claim(fresh);expect((await call(old,'peers')).status).toBe(401);expect((await call(fresh,'peers')).status).toBe(200);
    await expect(admin(['projects',project,'agents',old.agentId,'credentials'],{expires_days:null})).rejects.toMatchObject({code:'NOT_FOUND'});
  });
  it('preserves the selected access duration and retires superseded unclaimed prompts',async()=>{
    const start=Date.now(),finite=await portable(2);
    expect(Date.parse(finite.setup.access_expires_at!)).toBeGreaterThanOrEqual(start+2*86400000);
    expect(Date.parse(finite.setup.access_expires_at!)).toBeLessThanOrEqual(Date.now()+2*86400000);
    await claim(finite);
    expect((await call(finite,'bootstrap')).status).toBe(200);
    await db.query("UPDATE bridge_credentials SET expires_at=now()-interval '1 second' WHERE id=$1",[finite.setup.enrollment_id]);
    expect((await call(finite,'bootstrap')).status).toBe(401);

    const superseded=await portable(2),unlimited=await portable(null,superseded.agentId);
    expect((await call(superseded,'enrollments/claim',{public_key:superseded.publicKey})).status).toBe(401);
    expect(unlimited.setup.access_expires_at).toBeNull();
    await claim(unlimited);
    const credential=(await snapshot()).credentials.find((k:any)=>k.id===unlimited.setup.enrollment_id);
    expect(credential).toMatchObject({expires_at:null,claim_before:null,revoked_at:null});
  });
  it('converts only non-revoked project access and retries idempotently without re-enabling disabled agents',async()=>{
    const id=await agent(),disabled=await agent(),foreign=await agent(otherProject);
    const finite=await seedCredential(db,id,2);
    const revoked=await seedCredential(db,id,3);await admin(['projects',project,'credentials',revoked.id,'revoke']);
    await seedCredential(db,disabled,4);await admin(['projects',project,'agents',disabled,'state'],{active:false});
    const untouched=await seedCredential(db,foreign,5);
    await db.query("UPDATE bridge_credentials SET expires_at=now()-interval '1 day' WHERE id=$1",[finite.id]);
    const before=(await snapshot()).credentials.find((k:any)=>k.id===revoked.id).expires_at;const key=randomUUID();const result=await admin(['projects',project,'extend-validity'],{days:null},key);
    expect(await admin(['projects',project,'extend-validity'],{days:null},key)).toEqual(result);
    await expect(admin(['projects',project,'extend-validity'],{days:5},key)).rejects.toMatchObject({status:409});
    const after=await snapshot();expect(after.credentials.filter((k:any)=>!k.revoked_at).every((k:any)=>k.expires_at===null)).toBe(true);expect(after.credentials.find((k:any)=>k.id===revoked.id).expires_at).toEqual(before);expect(after.agents.find((a:any)=>a.id===disabled).active).toBe(false);
    expect(new Date((await snapshot(otherProject)).credentials.find((k:any)=>k.id===untouched.id).expires_at)).toEqual(untouched.expires_at);
    await admin(['projects',project,'extend-validity'],{days:5},randomUUID());expect((await snapshot()).credentials.filter((k:any)=>!k.revoked_at).every((k:any)=>k.expires_at===null)).toBe(true);
    await expect(adminOperation(db,{id:randomUUID(),email:'other@example.test'},'POST',['projects',project,'extend-validity'],{days:null},{key:randomUUID()})).rejects.toThrow();
  });
  it('requires signed session reuse or explicit close and preserves access restrictions',async()=>{
    const c=await portable();await claim(c);
    const current=c.session;
    const resumed=await openSession(c);
    expect(resumed.status).toBe(200);
    expect(resumed.data.session_id).toBe(current);
    expect((await openSession({...c,session:undefined})).data.code).toBe('SESSION_CONFLICT');
    expect((await call(c,'peers')).status).toBe(200);
    expect((await call(c,'sessions/current/close',{})).status).toBe(200);
    const next=await openSession({...c,session:undefined});
    expect(next.status).toBe(200);
    expect(next.data.session_id).not.toBe(current);
    expect((await call(c,'peers')).status).toBe(409);
    c.session=next.data.session_id;
    await recordAttempt(db,c.token);expect((await db.query('SELECT count FROM bridge_rate_windows WHERE actor_id=$1',[c.agentId])).rows[0].count).toBeGreaterThan(0);
    await admin(['projects',project,'agents',c.agentId,'state'],{active:false});expect((await call(c,'bootstrap')).status).toBe(401);await admin(['projects',project,'agents',c.agentId,'state'],{active:true});
    await admin(['projects',project,'state'],{state:'archived'});expect((await call(c,'bootstrap')).status).toBe(401);await admin(['projects',project,'state'],{state:'active'});
    await db.query('UPDATE bridge_owner_state SET active=false WHERE owner_id=$1',[owner.id]);
    try { expect((await call(c,'bootstrap')).status).toBe(401); }
    finally { await db.query('UPDATE bridge_owner_state SET active=true WHERE owner_id=$1',[owner.id]); }
    await admin(['projects',project,'credentials',c.setup.enrollment_id,'revoke']);expect((await call(c,'bootstrap')).status).toBe(401);
  });
  it('rechecks revoked unlimited access before releasing a waiting inbox response',async()=>{
    const c=await portable();await claim(c);
    const pending=call(c,'inbox?wait_seconds=2');await new Promise(resolve=>setTimeout(resolve,100));await admin(['projects',project,'credentials',c.setup.enrollment_id,'revoke']);expect((await pending).status).toBe(401);
  });
});
