import {runtimeOperation,runtimeStatusColumns} from './agent-runtime';
import {advanceWorkflow,workflowOperation} from './workflows';
import {agentDecision} from './agent-decisions';
import {waitForChange} from './agent-waits';
import {mcpDistribution} from './mcp-distribution';
import {runtimeStatus,recentContactSeconds} from './agent-status';
import { signalProject, watchChanges } from './live-changes';
import {boardView,boardHistory,boardMetadata,latestUnreadPost,boardPost,publishBoardPost,markBoardRead} from './project-board';
import {beginContact,finishContact,recordShortPoll,reportContact} from './agent-contact';
import {promptTemplateNames,templateDescriptions,type PromptTemplate} from './agent-instructions';
import {purgePackages} from '../../scripts/package-retention';
import {packageOperation} from './hosted-packages';
import {reportActivity} from './workflow-reports';
import {agentDiscussion,discussionGuide} from './discussions';
import {claimEnrollment,connectionInstructions,notificationGuide} from './agent-enrollment';
import {proofFrom} from './request-proof';
import { hostMetricsSchema } from './host-metrics';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Pool } from 'pg';
import { accessFrom, agentTransaction, audit, digest, recordAttempt, type AgentAccess } from './agent-auth';
import { acknowledge, appendMessage, conversation, createConversation, history, idempotent, inbox, peer } from './messaging';
import { createTask, listTasks, taskMutation, validateTaskReplay } from './tasks';
import { transferOperation } from './transfers';
import { agentGuides, messagingGuideVersion, workflowGuideVersion } from './agent-guides';
import { errorResponse, fail, inaccessible, json, plainMessage, readSignedBody, taskAction, taskCreate, uuid } from './protocol';

const heartbeatSeconds=10;
const processState=globalThis as typeof globalThis & {__bridgeInboxWaits?:Set<string>};
const activePolls=processState.__bridgeInboxWaits??=new Set<string>();
const integerQuery = (url: URL, key: string, fallback: number, max: number) => z.coerce.number().int().min(key==='limit'?1:0).max(max).parse(url.searchParams.get(key) ?? fallback);
export async function handleAgentRequest(request: Request, database: Pool, transport?:'websocket'): Promise<Response> {
  try {
    await recordAttempt(database,request.headers.get('authorization')?.replace(/^Bearer /,'')??'');
    const access = accessFrom(request);
    const {raw,value} = request.method==='POST' ? await readSignedBody(request) : {raw:Buffer.alloc(0),value:null};
    access.proof=proofFrom(request,raw);
    access.enrollment=request.method==='POST'&&new URL(request.url).pathname==='/api/v1/enrollments/claim';
    return await dispatch(request,database,access,value,false,transport);
  } catch(error) {return errorResponse(error);}
}

// Only the in-process MCP tool router can supply this object. Reuse the proof
// accepted for this one signed envelope, never client-supplied override headers.
// Every nested operation checks the credential, device and session again.
export async function handleAuthorizedAgentRequest(request:Request, database:Pool, access:AgentAccess): Promise<Response> {
  try {
    if(access.enrollment || !access.session || !access.proof?.accepted || access.proof.target!=='/mcp' || access.proof.method!=='POST')
      fail(401,'UNAUTHORIZED','A signed MCP request is required.');
    const {pathname}=new URL(request.url);
    if(!pathname.startsWith('/api/v1/') || /^\/api\/v1\/(?:sessions|enrollments|events|inbox)(?:\/|$)/.test(pathname)) inaccessible();
    const body=request.method==='POST'?(await readSignedBody(request)).value:null;
    return await dispatch(request,database,access,body,true);
  } catch(error) {return errorResponse(error);}
}

async function dispatch(request:Request, database:Pool, access:AgentAccess, body:unknown, requireSession:boolean, transport?:'websocket') {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v1\/?/,'').split('/').filter(Boolean);
    if (request.method === 'GET' && path.join('/') === 'events') return await streamInbox(request,database,access,transport??'sse');
    if (request.method === 'GET' && path.join('/') === 'inbox') return await pollInbox(request,database,access,url);
    const method = request.method;
    if(method==='GET' && path.length===3 && path[0]==='messages' && path[2]==='replies')
      return json(await waitForChange(database,access,request,'reply',uuid.parse(path[1]),url));
    if(method==='GET' && path.length===2 && path[0]==='tasks')
      return json(await waitForChange(database,access,request,'task',uuid.parse(path[1]),url));
    if(method==='GET' && path.join('/')==='pending')
      return json(await waitForChange(database,access,request,'pending',url.searchParams.has('message_id')?uuid.parse(url.searchParams.get('message_id')):null,url));

    const result = await agentTransaction(database,access,async (client,who) => {
      if(path[0]==='runtime'||(path[0]==='messages'&&path.length===3&&path[2]==='delivery'))
        return runtimeOperation(client,who,method,path,body);
      if(path[0]==='workflows')return workflowOperation(client,who,method,path,body,request.headers.get('Idempotency-Key'));
      if(path[0]==='decisions')return agentDecision(client,who,method,path.slice(1),body,request.headers.get('Idempotency-Key'));
      if(path[0]==='discussions')return agentDiscussion(client,who,method,path.slice(1),body,request.headers.get('Idempotency-Key'));
      if(path[0]==='board'){
        const actor={id:who.id,owner_id:who.owner_id,project_id:who.project_id,agent_id:who.id};
        const view=await boardView(client,who.project_id,who.id);
        if(method==='GET'&&path.length===1)return boardMetadata(client,who.project_id,view);
        if(method==='GET'&&path.join('/')==='board/posts')return boardHistory(client,who.project_id,view,url.searchParams);
        if(method==='GET'&&path.length===3&&path[1]==='posts'){const post=await boardPost(client,who.project_id,uuid.parse(path[2]),view);const {sequence,required_agents,audience_agent_ids,owner_actor_id,...visiblePost}=post;return {...visiblePost,body:post.removed_at?'':post.body};}
        if(method==='POST'&&path.join('/')==='board/posts')return publishBoardPost(client,actor,body,request.headers.get('Idempotency-Key'));
        if(method==='POST'&&path.join('/')==='board/read')return markBoardRead(client,actor,body);
        inaccessible();
      }
      if(access.enrollment)return claimEnrollment(client,who,access,body);
      if(method==='POST'&&path.join('/')==='activity')return reportActivity(client,who,body,request.headers.get('Idempotency-Key'));
      if(path[0]==='packages')return packageOperation(client,who,method,path,body,request.headers.get('Idempotency-Key'));
      if(path[0]==='transfers')return transferOperation(client,who,method,path,body,request.headers.get('Idempotency-Key'));
      if (method === 'GET') {
        if (path.join('/')==='guides/mcp')return {version:'1.1.0',topic:'mcp',endpoint:'/mcp',instructions:agentGuides.mcp,...await mcpDistribution()};
        if (path.join('/')==='guides/connection')return {version:'1.4.0',topic:'connection',instructions:await connectionInstructions(client,who)};
        const guides={notifications:notificationGuide,discussions:discussionGuide};
        if (path.length===2 && path[0]==='guides' && Object.hasOwn(guides,path[1]))
          return {version:'1.4.0',topic:path[1],instructions:guides[path[1] as keyof typeof guides]};
        if (path.length === 2 && path[0] === 'guides' && Object.hasOwn(agentGuides,path[1])) {
          return {version:path[1]==='workflow'||path[1]==='packages'?workflowGuideVersion:path[1]==='messaging'?messagingGuideVersion:'1.2.0',topic:path[1],instructions:agentGuides[path[1] as keyof typeof agentGuides]};
        }
        switch(path.join('/')) {
          case 'bootstrap': return { protocol:{major:1,minor:3}, capabilities:{mcp:true,mcp_path:'/mcp',runtime_delivery:true,linked_reply_wait:true,workflow_chains:true,structured_results:true,owner_decisions:true,reply_references:true,chat_tests:true,discussions:true,workflow_guide_version:workflowGuideVersion,workflow_guide_path:'/api/v1/guides/workflow',communication_policy:'agent_choice_bridge_fallback',handoff_outcomes:true,activity_reporting:true,project_board:true,board_events:true,board_path:'/api/v1/board',contact_schedule:true,short_poll_interval_seconds:5,message_transports:[...(process.env.BRIDGE_WEBSOCKET_ENABLED==='1'?['websocket']:[]),'sse','long_poll','short_poll'],websocket_path:process.env.BRIDGE_WEBSOCKET_ENABLED==='1'?'/api/v1/socket':null,events_path:'/api/v1/events',stream_lifetime_seconds:20,heartbeat_seconds:heartbeatSeconds,receipt_semantics:'retrieved_is_not_accepted'}, identity:{id:who.id,name:who.name,role:who.role,project_id:who.project_id,environment_id:who.environment_id},
            limits:{wait_seconds:20,page_size:100,message_bytes:65536,idle_seconds:null,empty_polls:null},
            session_policy:{idle_timeout:false,rediscover_after_empty_poll:true,close_on:'operator_stop_or_harness_shutdown'},server_time:new Date().toISOString() };
          case 'peers': {
            const limit = integerQuery(url,'limit',50,100);
            const after = url.searchParams.get('after'); if (after) uuid.parse(after);
            const peers = await client.query(`SELECT ${runtimeStatusColumns},a.id,a.name,a.role,COALESCE(a.prompt_template,a.role) AS prompt_template,a.description,a.environment_id,e.name AS environment_name,a.last_seen_at,
              (a.session_id IS NOT NULL AND a.last_seen_at>=now()-$4*interval '1 second') AS connected,
              CASE WHEN k.agent_id IS NULL THEN NULL ELSE jsonb_build_object('scheme',k.scheme,'public_key',k.public_key,'fingerprint',k.fingerprint) END AS recipient_key
              FROM bridge_agents a JOIN bridge_pairings p
              ON (p.agent_a=a.id AND p.agent_b=$1) OR (p.agent_b=a.id AND p.agent_a=$1)
              JOIN bridge_environments e ON e.id=a.environment_id
              LEFT JOIN bridge_recipient_keys k ON k.agent_id=a.id
              WHERE a.active AND ($2::uuid IS NULL OR a.id>$2) ORDER BY a.id LIMIT $3`,[who.id,after,limit+1,recentContactSeconds]);
            return {peers:peers.rows.slice(0,limit).map(({runtime_state,delivery_policy,generation,has_session,...agent})=>({...agent,
              ...runtimeStatus({runtime_state,delivery_policy,generation,has_session,available:who.project_state==='active'},new Date()),role_name:promptTemplateNames[agent.prompt_template as PromptTemplate],description:agent.description??templateDescriptions[agent.prompt_template as PromptTemplate]})),has_more:peers.rows.length>limit};
          }
          case 'tasks': { const after=url.searchParams.get('after'); if(after) uuid.parse(after); return listTasks(client,who,after,integerQuery(url,'limit',50,100)); }
        }
        if(path.length===3&&path[0]==='conversations'&&path[2]==='recipient-key') {
          const convo=await conversation(client,who,uuid.parse(path[1]));
          const recipient=convo.agent_a===who.id?convo.agent_b:convo.agent_a;
          const key=(await client.query('SELECT scheme,public_key,fingerprint FROM bridge_recipient_keys WHERE agent_id=$1',[recipient])).rows[0];
          if(!key)fail(409,'RECIPIENT_KEY_MISSING','The receiving agent must complete file encryption setup first.');
          return {agent_id:recipient,...key};
        }
        if (path.length === 3 && path[0] === 'conversations' && path[2] === 'messages') return history(client,who,uuid.parse(path[1]),integerQuery(url,'after_sequence',0,Number.MAX_SAFE_INTEGER),integerQuery(url,'limit',50,100));
        inaccessible();
      }
      if (method !== 'POST') fail(405,'METHOD_NOT_ALLOWED','Use a supported API method.');
      if(path.join('/')==='recipient-key') {
        const input=z.strictObject({scheme:z.literal('age'),public_key:z.string().regex(/^age1[0-9a-z]{58}$/)}).parse(body);
        const fingerprint=digest(input.public_key);
        const existing=(await client.query('SELECT public_key FROM bridge_recipient_keys WHERE agent_id=$1',[who.id])).rows[0];
        if(existing&&existing.public_key!==input.public_key)fail(409,'RECIPIENT_KEY_CHANGED','A different file encryption key is already registered. Preserve your keys and ask an administrator to authorize recovery.');
        if(!existing){
          await client.query('INSERT INTO bridge_recipient_keys(agent_id,scheme,public_key,fingerprint) VALUES($1,$2,$3,$4)',[who.id,input.scheme,input.public_key,fingerprint]);
          await audit(client,who,'recipient-key.register',who.id);
        }
        return {scheme:input.scheme,public_key:input.public_key,fingerprint};
      }
      if (path.join('/') === 'telemetry') {
        const input=hostMetricsSchema.parse(body);
        if(input.memory_available_bytes>input.memory_total_bytes)fail(422,'INVALID_METRICS','Available memory exceeds total memory.');
        await client.query('UPDATE bridge_agents SET host_metrics=$2::jsonb,host_metrics_at=clock_timestamp() WHERE id=$1',[who.id,JSON.stringify(input)]);
        return {recorded:true};
      }
      if(path.join('/')==='sessions/challenge'){
        const challenge=randomUUID();
        await client.query("UPDATE bridge_credentials SET connection_challenge=$2,challenge_expires_at=now()+interval '1 minute' WHERE id=$1",[who.credential_id,digest(challenge)]);
        return {challenge,expires_in_seconds:60};
      }
      if(path.join('/')==='connection-mode')return reportContact(client,who,body);
      if (path.join('/') === 'sessions') {
        const input=z.strictObject({challenge:uuid.optional(),start_id:uuid.optional()}).parse(body);
        if(access.session&&input.start_id)fail(422,'SESSION_INPUT','Use the saved session without a start ID.');
        if (access.session && access.session!==who.session_id) fail(409,'SESSION_CONFLICT','This session was replaced. Stop this adapter.');
        if (!input.challenge) fail(401,'CONNECTION_CHALLENGE_REQUIRED','Request and sign a fresh connection challenge.');
        const consumed = await client.query(`UPDATE bridge_credentials SET connection_challenge=NULL,challenge_expires_at=NULL
          WHERE id=$1 AND connection_challenge=$2 AND challenge_expires_at>clock_timestamp()`,[who.credential_id,digest(input.challenge)]);
        if (!consumed.rowCount) fail(401,'CONNECTION_CHALLENGE_REQUIRED','Request and sign a fresh connection challenge.');
        // A transport can drop the first successful response before the installation saves it.
        // A fresh challenge and proof are still required. Never cache or log the actual session ID.
        if (input.start_id) {
          await idempotent(client,who.id,'session.start',input.start_id,{credential_id:who.credential_id},async()=>{
            if(who.session_id)fail(409,'SESSION_CONFLICT','Use the saved session on this installation.');
            return {generation:who.generation+1};
          },async saved=>{
            if(!who.session_id||saved.generation!==who.generation)
              fail(409,'SESSION_CONFLICT','This connection attempt has ended. Use the current saved session.');
          });
          if(who.session_id)return {session_id:who.session_id,generation:who.generation};
        }
        if (who.session_id) {
          if (access.session===who.session_id) return {session_id:who.session_id,generation:who.generation};
          fail(409,'SESSION_CONFLICT','Use the saved session on this installation. Close it or ask the owner to replace access.');
        }
        const session = randomUUID();
        await client.query("UPDATE bridge_tasks SET state='needs_reconciliation',updated_at=now() WHERE assignee_id=$1 AND state IN ('claimed','cancel_requested')",[who.id]);
        await client.query('UPDATE bridge_agents SET host_metrics=NULL,host_metrics_at=NULL,contact_state=NULL,session_id=$2,generation=generation+1 WHERE id=$1',[who.id,session]);
        // Enabled project identities pair across and within environments.
        // Explicit owner blocks survive sign-ins.
        // One set operation avoids a database round trip for every possible
        // pair on every launch. Only newly inserted pairs create audit rows.
        await client.query(`WITH added AS (
          INSERT INTO bridge_pairings(project_id,environment_id,agent_a,agent_b)
          SELECT a.project_id,a.environment_id,a.id,b.id
          FROM bridge_agents a JOIN bridge_agents b ON b.project_id=a.project_id AND a.id<b.id
          WHERE a.project_id=$1 AND a.active AND b.active
            AND NOT EXISTS (SELECT FROM bridge_pairing_blocks x WHERE x.agent_a=a.id AND x.agent_b=b.id)
          ON CONFLICT DO NOTHING RETURNING agent_b
        ) INSERT INTO bridge_audit(owner_id,project_id,actor_id,action,resource_id)
          SELECT $2,$1,$3,'pairing.automatic',agent_b::text FROM added`,[who.project_id,who.owner_id,who.id]);
        await signalProject(client,who.project_id);
        await audit(client,who,'session.start',session);
        return {session_id:session,generation:who.generation+1};
      }
      if (path.join('/') === 'sessions/current/close') {
        z.strictObject({}).parse(body);
        await client.query("UPDATE bridge_agents SET session_id=NULL,contact_state=contact_state || jsonb_build_object('next_at',NULL,'listening_until',NULL) WHERE id=$1",[who.id]);
        await client.query("UPDATE bridge_tasks SET state='needs_reconciliation',updated_at=now() WHERE assignee_id=$1 AND state IN ('claimed','cancel_requested')",[who.id]);
        await signalProject(client,who.project_id);
        await audit(client,who,'session.close'); return {closed:true};
      }
      if (path.join('/') === 'acknowledgements') {
        const input=z.strictObject({message_ids:z.array(uuid).min(1).max(100)}).parse(body);
        return acknowledge(client,who,input.message_ids);
      }
      const key=request.headers.get('Idempotency-Key');
      if (path.join('/') === 'conversations') {
        const input=z.strictObject({recipient_agent_id:uuid}).parse(body);
        await peer(client,who,input.recipient_agent_id);
        return idempotent(client,who.id,'conversations',key,input,()=>createConversation(client,who,input.recipient_agent_id));
      }
      if (path.join('/') === 'messages') {
        const input=plainMessage.parse(body);
        await conversation(client,who,input.conversation_id,true);
        return idempotent(client,who.id,'messages',key,input,()=>appendMessage(client,who,input));
      }
      if (path.join('/') === 'tasks') {
        const input=taskCreate.parse(body);
        await conversation(client,who,input.conversation_id);
        return idempotent(client,who.id,'tasks',key,input,()=>createTask(client,who,input));
      }
      if (path.length === 3 && path[0] === 'tasks') {
        const id=uuid.parse(path[1]); const input=taskAction.parse(body);
        return idempotent(client,who.id,`tasks/${id}/${path[2]}`,key,input,async()=>{
          const result=await taskMutation(client,who,id,path[2],input);
          await advanceWorkflow(client,who,result.task);
          return result;
        },response=>validateTaskReplay(client,who,id,path[2],response));
      }
      inaccessible();
    }, requireSession || !(path.join('/') === 'bootstrap' || path.join('/') === 'sessions' || path.join('/') === 'sessions/challenge' || access.enrollment));
    if(path[0]==='packages'&&path.length===3&&['receipt','cancel'].includes(path[2])){try{await purgePackages(database,path[1]);}catch{/* Access is closed; scheduled retention retries file removal. */}}
    return json(result);
}
// A board hint only means "recheck". Determine visibility and unread state
// under the same authorization lock as the inbox, even after a reconnect.
async function readBatch(database:Pool,access:AgentAccess,limit:number,options:{
  sent?:string[];checkBoard?:boolean;previousPost?:string|null;shortPoll?:boolean;
}){
  return agentTransaction(database,access,async(client,who)=>{
    const batch=await inbox(client,who,limit,options.sent);
    if(options.shortPoll)await recordShortPoll(client,who);
    const latest=options.checkBoard
      ? await latestUnreadPost(client,who.project_id,await boardView(client,who.project_id,who.id))
      : null;
    return {...batch,board_post_id:latest&&latest!==options.previousPost?latest:undefined};
  });
}

async function pollInbox(request: Request, database: Pool, access: AgentAccess, url: URL): Promise<Response> {
  const wait=integerQuery(url,'wait_seconds',0,20); const limit=integerQuery(url,'limit',50,100);
  const boardSince=z.union([uuid,z.literal('none')]).nullable().parse(url.searchParams.get('board_since'));
  const identity = await agentTransaction(database,access,async (_client,who)=>who);
  const pollKey=`${identity.id}:${identity.generation}`;
  if (activePolls.has(pollKey)) fail(429,'POLL_ALREADY_ACTIVE','Only one outstanding inbox wait is allowed per session.');
  if (activePolls.size>=100) fail(503,'POLL_CAPACITY','Inbox wait capacity reached. Retry shortly.');
  activePolls.add(pollKey);
  const deadline=Date.now()+wait*1000;
  const changes = wait ? watchChanges(database, `agent:${identity.id}`, request.signal, boardSince?identity.project_id:undefined) : null;
  let lease:string|null=null;
  try {
    lease=await agentTransaction(database,access,(client,who)=>beginContact(client,who,wait>0?'long_poll':null,wait));
    while(true) {
      if(request.signal.aborted) fail(499,'REQUEST_CANCELLED','The client disconnected.');
      // Recheck credential, owner, generation and pairings on every response
      // candidate. No message is retained across a wait outside this transaction.
      const batch=await readBatch(database,access,limit,{
        shortPoll:wait===0,checkBoard:changes?.takeBoardChange()??!!boardSince,previousPost:boardSince,
      });
      if(batch.messages.length || batch.board_post_id || Date.now()>=deadline)
        return json({...batch,server_time:new Date().toISOString()});
      await changes?.wait(Math.min(heartbeatSeconds*1000, deadline-Date.now()));
    }
  } finally {changes?.close();try{await finishContact(database,identity,lease);}finally{activePolls.delete(pollKey);}}
}

// Short-lived SSE connections reauthenticate on reconnect and fence every batch.
async function streamInbox(request:Request,database:Pool,access:AgentAccess,mode:'sse'|'websocket'):Promise<Response> {
  const identity=await agentTransaction(database,access,async(_client,who)=>who);
  const key=`${identity.id}:${identity.generation}`;
  if(activePolls.has(key))fail(429,'POLL_ALREADY_ACTIVE','Only one inbox listener is allowed per session.');
  if(activePolls.size>=100)fail(503,'POLL_CAPACITY','Inbox wait capacity reached. Retry shortly.');
  activePolls.add(key);
  const changes = watchChanges(database, `agent:${identity.id}`, request.signal, identity.project_id);
  let cancelled=false;
  const encoder=new TextEncoder();
  const stream=new ReadableStream<Uint8Array>({
    async start(controller){
      const end=Date.now()+20000;
      const sent=new Set<string>();
      let previousPost:string|undefined;
      let heartbeat=0;
      let lease:string|null=null;
      try {
        lease=await agentTransaction(database,access,(client,who)=>beginContact(client,who,mode,20));
        controller.enqueue(encoder.encode(': connected\n\n'));
        while(!cancelled&&!request.signal.aborted&&Date.now()<end){
          // Stop reading the inbox when the consumer stops draining events.
          // Unacknowledged messages remain available on the next connection.
          if((controller.desiredSize??0)<=0)break;
          const batch=await readBatch(database,access,100,{
            sent:[...sent],checkBoard:changes.takeBoardChange(),previousPost,
          });
          if(cancelled||request.signal.aborted)break;
          const fresh=batch.messages;
          if(fresh.length||batch.board_post_id){
            previousPost=batch.board_post_id??previousPost;
            fresh.forEach(message=>sent.add(message.id));
            controller.enqueue(encoder.encode('event: messages\ndata: '+JSON.stringify({messages:fresh,board_post_id:batch.board_post_id})+'\n\n'));
          }else if(Date.now()>=heartbeat){
            controller.enqueue(encoder.encode(': heartbeat\n\n'));
          }
          if(Date.now()>=heartbeat)heartbeat=Date.now()+heartbeatSeconds*1000;
          if(sent.size>=1000||(controller.desiredSize??0)<=0)break;
          if(!batch.has_more)await changes.wait(Math.min(heartbeat,end)-Date.now());
        }
      }catch{if(!cancelled)controller.enqueue(encoder.encode('event: reconnect\ndata: {}\n\n'));}
      finally{changes.close();try{await finishContact(database,identity,lease);}finally{activePolls.delete(key);if(!cancelled)controller.close();}}
    },
    cancel(){cancelled=true;changes.close();}
  },{highWaterMark:2});
  return new Response(stream,{headers:{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'}});
}
