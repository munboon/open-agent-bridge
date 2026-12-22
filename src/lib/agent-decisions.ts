import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {activeInstallation, audit, type AgentIdentity} from './agent-auth';
import type {Transaction} from './db';
import {discussionInput,ownerDiscussion} from './discussions';
import {permittedAudience} from './discussion-access';
import {signalProject} from './live-changes';
import {idempotent,ownerConversation} from './messaging';
import {fail,inaccessible,uuid} from './protocol';

type OwnerActor = {id:string;owner_id:string;project_id:string};
export const decisionInput=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('approval'),question:z.string().trim().min(1).max(2000)}),
  z.strictObject({kind:z.literal('discussion'),proposal:discussionInput}),
]);
export const resolutionInput=z.strictObject({decision:z.enum(['approved','declined']),reason:z.string().trim().min(1).max(1000).optional()});

const validRequester=`a.active AND a.generation=d.generation AND a.session_id IS NOT NULL AND EXISTS(
  SELECT FROM bridge_credentials k WHERE k.agent_id=a.id AND ${activeInstallation})`;

export async function pendingDecisions(client:Transaction,projectId:string) {
  return (await client.query(`SELECT d.id,d.requester_id,d.kind,d.question,d.proposal,d.created_at,d.expires_at
    FROM bridge_decisions d JOIN bridge_agents a ON a.id=d.requester_id AND a.project_id=d.project_id
    WHERE d.project_id=$1 AND d.state='pending' AND d.expires_at>clock_timestamp() AND ${validRequester}
    ORDER BY d.created_at,d.id LIMIT 50`,[projectId])).rows;
}

async function decisionDetails(client:Transaction, who:AgentIdentity, id:string) {
  const row=(await client.query(`SELECT id,kind,question,proposal,reason,discussion_id,created_at,decided_at,expires_at,
    CASE WHEN state='pending' AND expires_at<=clock_timestamp() THEN 'expired' ELSE state END AS state
    FROM bridge_decisions WHERE id=$1 AND requester_id=$2 AND project_id=$3 AND generation=$4`,
    [id,who.id,who.project_id,who.generation])).rows[0];
  if(!row)inaccessible();
  return {decision:row};
}

export async function agentDecision(client:Transaction,who:AgentIdentity,method:string,path:string[],body:unknown,key:string|null) {
  if(method==='GET' && path.length===1)return decisionDetails(client,who,uuid.parse(path[0]));
  if(method!=='POST'||path.length)inaccessible();
  if(who.project_state!=='active')fail(409,'PROJECT_INACTIVE','Resume the project before requesting a decision.');
  const input=decisionInput.parse(body);
  const proposal=input.kind==='discussion'?input.proposal:null;
  if(proposal) {
    if(!proposal.participants.includes(who.id))inaccessible();
    const permitted=await client.query(`SELECT FROM (SELECT $1::uuid AS project_id,$2::uuid[] AS participants) d
      WHERE ${permittedAudience}`,[who.project_id,proposal.participants]);
    if(!permitted.rowCount)inaccessible();
  }
  const saved=await idempotent(client,who.id,`decisions/${who.generation}`,key,input,async()=>{
    const count=await client.query(`SELECT 1 FROM bridge_decisions WHERE project_id=$1 AND requester_id=$2
      AND generation=$3 AND state='pending' AND expires_at>clock_timestamp() LIMIT 5`,[who.project_id,who.id,who.generation]);
    if(count.rows.length>=5)fail(429,'DECISION_LIMIT','Wait for an owner response before requesting another decision.');
    const id=randomUUID();
    await client.query(`INSERT INTO bridge_decisions(id,project_id,requester_id,generation,kind,question,proposal)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,who.project_id,who.id,who.generation,input.kind,
        input.kind==='discussion'?input.proposal.objective:input.question,proposal]);
    await audit(client,who,'decision.request',id);
    await signalProject(client,who.project_id);
    return {id};
  });
  return decisionDetails(client,who,saved.id);
}

export async function ownerDecision(client:Transaction,actor:OwnerActor,projectState:string,method:string,path:string[],body:unknown,key:string|null) {
  if(method==='GET'&&!path.length)return {pending_decisions:await pendingDecisions(client,actor.project_id)};
  if(method!=='POST'||path.length!==1)inaccessible();
  const id=uuid.parse(path[0]),input=resolutionInput.parse(body);
  return idempotent(client,actor.id,`admin/${actor.project_id}/decisions/${id}`,key,input,async()=>{
    const row=(await client.query(`SELECT d.*,(${validRequester}) AND d.expires_at>clock_timestamp() AS active
      FROM bridge_decisions d JOIN bridge_agents a ON a.id=d.requester_id AND a.project_id=d.project_id
      WHERE d.id=$1 AND d.project_id=$2`,[id,actor.project_id])).rows[0];
    if(!row)inaccessible();
    if(!row.active||row.state!=='pending')fail(409,'DECISION_INACTIVE','This request has expired, changed session or was already answered.');
    if(input.decision==='approved' && projectState!=='active')fail(409,'PROJECT_INACTIVE','Resume the project before approving a request.');
    // A proposed discussion uses exactly the same access and overlap checks as
    // an owner-created room. The review, start, and notice commit together.
    let roomId:string|null=null;
    if(row.kind==='discussion'&&input.decision==='approved'){
      const room=await ownerDiscussion(client,actor,projectState,'POST',[],row.proposal,'decision-'+id);
      if(!('id' in room))return inaccessible();
      roomId=room.id;
    }
    const decision=(await client.query(`UPDATE bridge_decisions SET state=$2,reason=$3,discussion_id=$4,decided_at=clock_timestamp()
      WHERE id=$1 AND state='pending' AND expires_at>clock_timestamp() RETURNING id,state,discussion_id,decided_at`,
      [id,input.decision,input.reason??null,roomId])).rows[0];
    if(!decision)fail(409,'DECISION_INACTIVE','This request has expired.');
    const convo=await ownerConversation(client,actor.project_id,row.requester_id);
    const text='Owner '+input.decision+' the '+(row.kind==='discussion'?'discussion':'request')+'.'+
      (input.reason?' '+input.reason:'')+' This decision does not grant local execution or deployment authority.';
    await client.query(`WITH seq AS (UPDATE bridge_conversations SET next_sequence=next_sequence+1 WHERE id=$1 RETURNING next_sequence-1 AS n)
      INSERT INTO bridge_messages(id,project_id,environment_id,conversation_id,sequence,author_type,recipient_agent_id,
      type,body,resource_id,target_generation,expects_reply,created_at)
      SELECT $2,$3,$4,$1,n,'owner',$5,'owner_decision',$6,$7,$8,false,clock_timestamp() FROM seq`,
      [convo.id,randomUUID(),actor.project_id,convo.environment_id,row.requester_id,text,id,row.generation]);
    await audit(client,actor,'decision.'+input.decision,id);
    return {decision};
  });
}
