import type {Pool} from 'pg';
import {z} from 'zod';
import {agentTransaction, type AgentAccess, type AgentIdentity} from './agent-auth';
import type {Transaction} from './db';
import {watchChanges} from './live-changes';
import {conversation, inbox, markRetrieved} from './messaging';
import {fail, inaccessible} from './protocol';
import {getTask} from './tasks';

const waits = new Map<string,number>();
const seconds = z.coerce.number().int().min(0).max(20);
const sequence = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pageSize = z.coerce.number().int().min(1).max(100);

// An unrelated inbox item must not complete a request for a specific reply.
// Check both sides and the conversation on every read, including after wake-up.
async function replies(client:Transaction, who:AgentIdentity, id:string, after:number, limit:number) {
  const parent=(await client.query(`SELECT conversation_id,recipient_agent_id FROM bridge_messages
    WHERE id=$1 AND project_id=$2 AND sender_id=$3 AND recipient_agent_id<>$3`,[id,who.project_id,who.id])).rows[0];
  if(!parent)inaccessible();
  await conversation(client,who,parent.conversation_id);
  const result=await client.query(`SELECT * FROM bridge_messages WHERE reply_to_message_id=$1
    AND conversation_id=$2 AND project_id=$3 AND recipient_agent_id=$4 AND sender_id=$5 AND sequence>$6
    ORDER BY sequence LIMIT $7`,[id,parent.conversation_id,who.project_id,who.id,parent.recipient_agent_id,after,limit+1]);
  const messages=result.rows.slice(0,limit);
  await markRetrieved(client,who,messages);
  return {messages,has_more:result.rows.length>limit,next_sequence:Number(messages.at(-1)?.sequence??after)};
}

// The regular listener owns the stream. These bounded, targeted reads can run
// alongside it without opening a second stream or acknowledging other messages.
export async function waitForChange(database:Pool, access:AgentAccess, request:Request,
  kind:'task'|'reply'|'pending', id:string|null, url:URL) {
  const wait=seconds.parse(url.searchParams.get('wait_seconds')??0);
  const after=sequence.parse(url.searchParams.get('after_sequence')??0);
  const limit=pageSize.parse(url.searchParams.get('limit')??20);
  const deadline=performance.now()+wait*1000;
  const read=()=>agentTransaction(database,access,async(client,who)=>{
    if(kind==='task'){
      const task=await getTask(client,who,id!);
      const ready=['completed','failed','cancelled','cancel_requested','awaiting_reply','needs_reconciliation'].includes(task.state);
      return {data:{task},ready};
    }
    const batch=kind==='reply' ? await replies(client,who,id!,after,limit) : await inbox(client,who,limit,[],id??undefined);
    return {data:batch,ready:batch.messages.length>0};
  });
  if(!wait)return (await read()).data;
  const identity=await agentTransaction(database,access,async(_client,who)=>who);
  const scope=identity.id+':'+identity.generation;
  const count=waits.get(scope)??0;
  if(count>=4||waits.size>=100)fail(429,'WAIT_CAPACITY','Finish an existing wait before starting another.');
  waits.set(scope,count+1);
  const changes=watchChanges(database,`agent:${identity.id}`,request.signal);
  try {
    while(!request.signal.aborted) {
      const {data,ready}=await read();
      const remaining=deadline-performance.now();
      if(ready||remaining<=0)return {...data,timed_out:!ready};
      await changes.wait(Math.min(remaining,10000));
    }
    fail(499,'REQUEST_CANCELLED','The client disconnected.');
  } finally {
    changes.close();
    const remaining=(waits.get(scope)??1)-1;
    if(remaining)waits.set(scope,remaining);
    else waits.delete(scope);
  }
}
